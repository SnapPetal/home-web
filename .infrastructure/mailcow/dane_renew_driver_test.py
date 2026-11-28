import subprocess
import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import dane_renew_driver as driver
from dane_verify import VerificationError


class DriverTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name) / "mailcow"
        self.root.mkdir()
        self.work = Path(self.temp.name) / "work"
        self.work.mkdir(mode=0o700)
        self.config = self.root / "mailcow.conf"
        self.config.write_text("SKIP_LETS_ENCRYPT=y\n")
        self.guard = patch.object(driver, "no_certificate_writers")
        self.guard.start()
        self.addCleanup(self.guard.stop)
        self.compose_guard = patch.object(driver, "no_compose_certificate_writers")
        self.compose_guard.start()
        self.addCleanup(self.compose_guard.stop)
        self.cleanup = patch.object(driver, "cleanup_abandoned")
        self.cleanup.start()
        self.addCleanup(self.cleanup.stop)
        self.remove_containers = patch.object(driver, "remove_renewal_containers")
        self.remove_containers.start()
        self.addCleanup(self.remove_containers.stop)
        sync_sni = patch.object(driver, "synchronize_sni_certificate")
        self.sync_sni = sync_sni.start()
        self.addCleanup(sync_sni.stop)
        key_guard = patch.object(driver, "check_current_key")
        self.key_guard = key_guard.start()
        self.addCleanup(key_guard.stop)
        self.key_guard_patcher = key_guard

    def test_refuses_enabled_missing_duplicate_and_invalid_acme_settings(self):
        for value in ("SKIP_LETS_ENCRYPT=n\n", "", "SKIP_LETS_ENCRYPT=y\nSKIP_LETS_ENCRYPT=n\n",
                      "SKIP_LETS_ENCRYPT=invalid\n"):
            self.config.write_text(value)
            with self.subTest(value=value), patch.object(driver, "issue") as issue, \
                    self.assertRaises(VerificationError):
                driver.run(self.root, self.work, True)
            issue.assert_not_called()

    def test_not_due_never_issues_or_restarts(self):
        response = subprocess.CompletedProcess([], 0, b"Certificate will not expire\n")
        with patch.object(driver.subprocess, "run", return_value=response) as run, \
                patch.object(driver, "reload_and_verify") as reload, patch.object(driver, "issue") as issue:
            self.assertFalse(driver.run(self.root, self.work))
        issue.assert_not_called()
        reload.assert_not_called()
        self.assertEqual(run.call_count, 1)

    def test_bad_certificate_is_not_treated_as_due(self):
        response = subprocess.CompletedProcess([], 1, b"", b"unable to load certificate")
        with patch.object(driver.subprocess, "run", return_value=response), \
                patch.object(driver, "issue") as issue, self.assertRaises(VerificationError):
            driver.run(self.root, self.work)
        issue.assert_not_called()

    def test_renewal_uses_existing_key_then_restarts_services(self):
        token_file = self.root / "token.json"
        with patch.object(driver.subprocess, "run", return_value=subprocess.CompletedProcess([], 1, b"Certificate will expire\n")), \
                patch.object(driver, "reload_and_verify") as reload, \
                patch.object(driver, "issue", return_value="digest") as issue, \
                patch.object(driver, "install_same_key", return_value="digest") as install:
            self.assertTrue(driver.run(self.root, self.work, token_file=token_file))
        self.assertEqual(issue.call_args.args[2], self.root / "data/assets/ssl/key.pem")
        self.assertTrue(issue.call_args.kwargs["production"])
        self.assertEqual(issue.call_args.kwargs["container_label"], driver.renewal_label(self.work))
        self.assertEqual(issue.call_args.kwargs["token_file"], token_file)
        self.assertEqual(issue.call_args.kwargs["failure_log"], self.work / "last-issuance-error.log")
        self.assertEqual(install.call_args.args[0], self.root / "data/assets/ssl")
        self.assertEqual(self.key_guard.call_count, 2)
        reload.assert_called_once()
        self.sync_sni.assert_called_once_with(self.root / "data/assets/ssl")

    def test_key_guard_checks_dnssec_and_all_served_keys(self):
        self.key_guard_patcher.stop()
        ssl = self.root / "data/assets/ssl"
        digest = "ab" * 32
        matching = [["3", "1", "1", digest]]
        for responses, succeeds in (
                (([], []), True),
                ((matching, matching), True),
                ((matching, []), False),
                ((matching, [["3", "1", "1", "cd" * 32]]), False),
                ((matching, VerificationError("DNSSEC failure")), False)):
            with self.subTest(responses=responses), \
                    patch.object(driver, "public_key_digest", return_value=digest) as key_check, \
                    patch.object(driver, "validated_answer", side_effect=responses):
                if succeeds:
                    driver.check_current_key(ssl)
                    self.assertEqual(key_check.call_count, 4)
                else:
                    with self.assertRaises(VerificationError):
                        driver.check_current_key(ssl)

    def test_key_guard_refuses_mismatched_key_or_certificate(self):
        self.key_guard_patcher.stop()
        ssl = self.root / "data/assets/ssl"
        for mismatch in range(1, 4):
            digests = ["ab" * 32] * 4
            digests[mismatch] = "cd" * 32
            with self.subTest(mismatch=mismatch), \
                    patch.object(driver, "public_key_digest", side_effect=digests), \
                    patch.object(driver, "validated_answer") as dns, \
                    self.assertRaisesRegex(VerificationError, "do not match"):
                driver.check_current_key(ssl)
            dns.assert_not_called()

    def test_tlsa_required_fails_on_validated_absence_and_bad_marker(self):
        self.key_guard_patcher.stop()
        marker = self.work / "tlsa-required"
        self.assertFalse(driver.tlsa_required(self.work))
        marker.touch(mode=0o600)
        self.assertTrue(driver.tlsa_required(self.work))
        ssl = self.root / "data/assets/ssl"
        with patch.object(driver, "public_key_digest", return_value="ab" * 32), \
                patch.object(driver, "validated_answer", return_value=[]), \
                self.assertRaisesRegex(VerificationError, "required TLSA RRset is absent"):
            driver.check_current_key(ssl, True)
        marker.chmod(0o644)
        with self.assertRaisesRegex(VerificationError, "marker must be"):
            driver.tlsa_required(self.work)
        marker.unlink()
        marker.symlink_to(self.config)
        with self.assertRaisesRegex(VerificationError, "marker must be"):
            driver.tlsa_required(self.work)

    def test_tlsa_marker_is_checked_before_reload(self):
        marker = self.work / "tlsa-required"
        marker.touch(mode=0o600)
        (self.work / "reload-pending").touch()
        with patch.object(driver.subprocess, "run", return_value=subprocess.CompletedProcess(
                [], 0, b"Certificate will not expire\n")), \
                patch.object(driver, "reload_and_verify"):
            self.assertFalse(driver.run(self.root, self.work))
        self.key_guard.assert_called_once_with(self.root / "data/assets/ssl", True)

    def test_guard_failure_prevents_reload_and_install(self):
        pending = self.work / "reload-pending"
        pending.touch()
        with patch.object(driver, "check_current_key", side_effect=VerificationError("unsafe")), \
                patch.object(driver, "reload_and_verify") as reload, \
                patch.object(driver, "issue") as issue, self.assertRaises(VerificationError):
            driver.run(self.root, self.work, True)
        reload.assert_not_called()
        issue.assert_not_called()
        self.assertTrue(pending.exists())

    def test_guard_failure_after_issuance_prevents_install(self):
        self.key_guard.side_effect = [None, VerificationError("unsafe")]
        with patch.object(driver.subprocess, "run", return_value=subprocess.CompletedProcess(
                [], 1, b"Certificate will expire\n")), \
                patch.object(driver, "issue", return_value="digest"), \
                patch.object(driver, "install_same_key") as install, \
                self.assertRaises(VerificationError):
            driver.run(self.root, self.work)
        install.assert_not_called()
        self.assertFalse((self.work / "reload-pending").exists())

    def test_acme_reenabled_during_issuance_prevents_install(self):
        def issue(*args, **kwargs):
            self.config.write_text("SKIP_LETS_ENCRYPT=n\n")
            return "digest"

        with patch.object(driver.subprocess, "run", return_value=subprocess.CompletedProcess([], 1, b"Certificate will expire\n")), \
                patch.object(driver, "reload_and_verify"), \
                patch.object(driver, "issue", side_effect=issue), \
                patch.object(driver, "install_same_key") as install, \
                self.assertRaises(VerificationError):
            driver.run(self.root, self.work)
        install.assert_not_called()

    def test_candidate_key_removed_after_success_or_issuance_failure(self):
        for failure in ("none", "issuance", "reload"):
            def issue(candidate, *args, **kwargs):
                candidate.mkdir(mode=0o700)
                (candidate / "key.pem").write_text("private key")
                if failure == "issuance":
                    raise VerificationError("issuance failed")
                return "digest"

            with self.subTest(failure=failure), \
                    patch.object(driver.subprocess, "run", return_value=subprocess.CompletedProcess(
                        [], 1, b"Certificate will expire\n")), \
                    patch.object(driver, "reload_and_verify", side_effect=(
                        VerificationError("reload failed") if failure == "reload" else None)), \
                    patch.object(driver, "issue", side_effect=issue), \
                    patch.object(driver, "install_same_key", return_value="digest"):
                if failure != "none":
                    with self.assertRaises(VerificationError):
                        driver.run(self.root, self.work)
                else:
                    self.assertTrue(driver.run(self.root, self.work))
            self.assertEqual(list(self.work.glob("candidate-*")), [])
            if failure == "reload":
                self.assertTrue((self.work / "reload-pending").exists())

    def test_abandoned_cleanup_removes_only_marked_scratch_after_containers(self):
        self.cleanup.stop()
        self.remove_containers.stop()
        scratch = self.work / "candidate-abandoned"
        scratch.mkdir(mode=0o700)
        (scratch / ".mailcow-dane-scratch").write_text(driver.SCRATCH_MARKER)
        (scratch / "credentials.ini").write_text("secret")
        container_id = "a" * 64
        def docker(args, **kwargs):
            if args[1] == "ps":
                self.assertIn(f"label={driver.renewal_label(self.work)}", args)
                return subprocess.CompletedProcess(args, 0, container_id + "\n", "")
            self.assertEqual(args, ["docker", "rm", "-f", container_id])
            self.assertTrue(scratch.exists())
            return subprocess.CompletedProcess(args, 0, "", "")
        with patch.object(driver.subprocess, "run", side_effect=docker):
            driver.cleanup_abandoned(self.work)
        self.assertFalse(scratch.exists())

    def test_abandoned_cleanup_refuses_unmarked_scratch_and_failed_container_removal(self):
        self.cleanup.stop()
        self.remove_containers.stop()
        scratch = self.work / "candidate-unmarked"
        scratch.mkdir(mode=0o700)
        with patch.object(driver.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "", "")), \
                self.assertRaisesRegex(VerificationError, "unmarked"):
            driver.cleanup_abandoned(self.work)
        self.assertTrue(scratch.exists())
        (scratch / ".mailcow-dane-scratch").write_text(driver.SCRATCH_MARKER)
        with patch.object(driver.subprocess, "run", side_effect=[
            subprocess.CompletedProcess([], 0, "a" * 64, ""),
            subprocess.CalledProcessError(1, ["docker", "rm"]),
        ]), self.assertRaises(subprocess.CalledProcessError):
            driver.cleanup_abandoned(self.work)
        self.assertTrue(scratch.exists())

    @unittest.skipUnless(os.environ.get("MAILCOW_DOCKER_TESTS") == "1",
                         "requires the pulled Mailcow ACME image and Docker")
    def test_abandoned_cleanup_stops_real_container_before_removing_mount(self):
        self.cleanup.stop()
        self.remove_containers.stop()
        scratch = self.work / "candidate-realtest"
        scratch.mkdir(mode=0o700)
        driver.mark_scratch(scratch)
        issued = scratch / "issued"
        issued.mkdir()
        (issued / "credentials.ini").write_text("test-only")
        image = ("ghcr.io/mailcow/acme@sha256:"
                 "ebbd0e6a7d5313189f847d0d6219507a693f6d77d257c1671ebab9656680a5ba")
        created = subprocess.run(
            ["docker", "create", "--network", "none", "--label", driver.renewal_label(self.work),
             "--mount", f"type=bind,src={issued},dst=/work",
             "--entrypoint", "/bin/sh", image, "-c", "exec sleep 300"],
            capture_output=True, text=True, timeout=30, check=True,
        ).stdout.strip()
        try:
            subprocess.run(["docker", "start", created], capture_output=True, timeout=30, check=True)
            driver.cleanup_abandoned(self.work)
            self.assertFalse(scratch.exists())
            result = subprocess.run(["docker", "inspect", created], capture_output=True, timeout=30)
            self.assertNotEqual(result.returncode, 0)
        finally:
            subprocess.run(["docker", "rm", "-f", created], capture_output=True, timeout=30)

    def test_failed_container_cleanup_preserves_scratch_for_retry(self):
        def issue(candidate, *args, **kwargs):
            candidate.mkdir(mode=0o700)
            (candidate / "credentials.ini").write_text("private")
            raise subprocess.CalledProcessError(1, ["docker", "rm"])

        with patch.object(driver.subprocess, "run", return_value=subprocess.CompletedProcess(
                [], 1, b"Certificate will expire\n")), \
                patch.object(driver, "issue", side_effect=issue), \
                patch.object(driver, "remove_renewal_containers",
                             side_effect=subprocess.CalledProcessError(1, ["docker", "rm"])), \
                self.assertRaises(subprocess.CalledProcessError):
            driver.run(self.root, self.work)
        candidates = list(self.work.glob("candidate-*"))
        self.assertEqual(len(candidates), 1)
        self.assertEqual((candidates[0] / ".mailcow-dane-scratch").read_text(), driver.SCRATCH_MARKER)
        self.assertTrue((candidates[0] / "issued" / "credentials.ini").exists())

    def test_interrupted_reload_is_retried_before_expiry_check(self):
        pending = self.work / "reload-pending"
        pending.touch()
        with patch.object(driver.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, b"Certificate will not expire\n")), \
                patch.object(driver, "reload_and_verify") as reload, \
                patch.object(driver, "issue") as issue:
            self.assertFalse(driver.run(self.root, self.work))
        reload.assert_called_once()
        self.sync_sni.assert_called_once_with(self.root / "data/assets/ssl")
        issue.assert_not_called()
        self.assertFalse(pending.exists())

    def test_sni_sync_failure_preserves_pending_marker(self):
        (self.work / "reload-pending").touch()
        with patch.object(driver, "synchronize_sni_certificate", side_effect=VerificationError("SNI mismatch")), \
                patch.object(driver, "reload_and_verify") as reload, \
                self.assertRaises(VerificationError):
            driver.run(self.root, self.work)
        reload.assert_not_called()
        self.assertTrue((self.work / "reload-pending").exists())

    def test_issuance_and_restart_failures_are_reported(self):
        with patch.object(driver.subprocess, "run", return_value=subprocess.CompletedProcess([], 1, b"Certificate will expire\n")), \
                patch.object(driver, "reload_and_verify"), \
                patch.object(driver, "issue", side_effect=VerificationError("issuance failed")), \
                patch.object(driver, "install_same_key") as install, \
                self.assertRaises(VerificationError):
            driver.run(self.root, self.work)
        install.assert_not_called()
        with patch.object(driver.subprocess, "run", return_value=subprocess.CompletedProcess([], 1, b"Certificate will expire\n")), \
                patch.object(driver, "reload_and_verify", side_effect=subprocess.CalledProcessError(1, ["docker"])), \
                patch.object(driver, "issue", return_value="digest"), \
                patch.object(driver, "install_same_key", return_value="digest"), \
                self.assertRaises(subprocess.CalledProcessError):
            driver.run(self.root, self.work)
        self.assertTrue((self.work / "reload-pending").exists())

    def test_reload_checks_all_container_mounts_and_rejects_mismatch(self):
        ssl = self.root / "data/assets/ssl"
        ssl.mkdir(parents=True)
        cert = ssl / "cert.pem"
        cert.write_text("test")
        import hashlib
        digest = hashlib.sha256(b"test").hexdigest()
        def command(args, **kwargs):
            return subprocess.CompletedProcess(args, 0, f"{digest}  /etc/ssl/mail/cert.pem\n", "")
        with patch.object(driver.subprocess, "run", side_effect=command) as run, \
                patch.object(driver, "verify_served_certificate") as verify:
            driver.reload_and_verify(self.root, cert)
        self.assertEqual(run.call_count, 6)
        verify.assert_called_once_with(cert)
        with patch.object(driver.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "wrong", "")), \
                self.assertRaises(VerificationError):
            driver.reload_and_verify(self.root, cert)

    def test_served_certificate_checks_all_protocols_and_sni_modes(self):
        calls = []

        def command(args, **kwargs):
            calls.append(args)
            if args[1] == "s_client":
                return subprocess.CompletedProcess(args, 0, b"PEM", b"")
            return subprocess.CompletedProcess(args, 0, b"DER", b"")

        with patch.object(driver.subprocess, "run", side_effect=command):
            driver.verify_served_certificate(self.root / "cert.pem")
        clients = [args for args in calls if args[1] == "s_client"]
        self.assertEqual(len(clients), 10)
        for port in (25, 587, 465, 993, 443):
            pair = [args for args in clients if f"127.0.0.1:{port}" in args]
            self.assertEqual(len(pair), 2)
            self.assertEqual(sum("-servername" in args for args in pair), 1)
            self.assertEqual(sum("-noservername" in args for args in pair), 1)
            self.assertEqual(all("-starttls" in args for args in pair), port in (25, 587))

        calls.clear()
        def mismatch(args, **kwargs):
            result = command(args, **kwargs)
            if args[1] == "x509" and "input" in kwargs:
                result.stdout = b"different DER"
            return result
        with patch.object(driver.subprocess, "run", side_effect=mismatch), \
                self.assertRaisesRegex(VerificationError, "port 25 with SNI"):
            driver.verify_served_certificate(self.root / "cert.pem")

    def test_writer_guard_rejects_stopped_and_running_writable_mounts(self):
        self.guard.stop()
        ssl = self.root / "data/assets/ssl"
        ssl.mkdir(parents=True)
        for source in (ssl, ssl.parent, ssl / "nested"):
            listing = subprocess.CompletedProcess([], 0, "container-id\n", "")
            data = [{"Mounts": [{"Type": "bind", "RW": True, "Source": str(source)}]}]
            inspected = subprocess.CompletedProcess([], 0, json.dumps(data), "")
            with self.subTest(source=source), patch.object(
                driver.subprocess, "run", side_effect=[listing, inspected]
            ), self.assertRaises(VerificationError):
                driver.no_certificate_writers(ssl)
        data = [{"Mounts": [{"Type": "bind", "RW": False, "Source": str(ssl)}]}]
        with patch.object(driver.subprocess, "run", side_effect=[
            subprocess.CompletedProcess([], 0, "container-id\n", ""),
            subprocess.CompletedProcess([], 0, json.dumps(data), ""),
        ]):
            driver.no_certificate_writers(ssl)
        data[0]["Mounts"][0].update(Type="volume", RW=True)
        with patch.object(driver.subprocess, "run", side_effect=[
            subprocess.CompletedProcess([], 0, "container-id\n", ""),
            subprocess.CompletedProcess([], 0, json.dumps(data), ""),
        ]), self.assertRaises(VerificationError):
            driver.no_certificate_writers(ssl)

    def test_compose_guard_requires_disabled_acme_and_readonly_mounts(self):
        self.compose_guard.stop()
        ssl = self.root / "data/assets/ssl"
        ssl.mkdir(parents=True)
        config = {"services": {"acme-mailcow": {
            "environment": {"SKIP_LETS_ENCRYPT": "y"},
            "volumes": [{"type": "bind", "source": str(ssl),
                         "target": "/var/lib/acme", "read_only": True}],
        }}, "volumes": {}}
        def verify():
            response = subprocess.CompletedProcess([], 0, json.dumps(config), "")
            with patch.object(driver.subprocess, "run", return_value=response):
                driver.no_compose_certificate_writers(self.root, ssl)
        verify()
        config["services"]["acme-mailcow"]["volumes"][0]["read_only"] = False
        with self.assertRaises(VerificationError):
            verify()
        config["services"]["acme-mailcow"]["volumes"][0]["read_only"] = True
        config["services"]["acme-mailcow"]["environment"]["SKIP_LETS_ENCRYPT"] = "n"
        with self.assertRaises(VerificationError):
            verify()
        config["services"]["acme-mailcow"]["environment"]["SKIP_LETS_ENCRYPT"] = "y"
        config["volumes"]["danger"] = {"driver_opts": {"device": str(ssl.parent)}}
        config["services"]["acme-mailcow"]["volumes"].append(
            {"type": "volume", "source": "danger", "target": "/other"})
        with self.assertRaises(VerificationError):
            verify()

    @unittest.skipUnless(shutil.which("docker"), "Docker Compose is unavailable")
    def test_compose_override_replaces_acme_mount(self):
        self.compose_guard.stop()
        (self.root / "compose.yaml").write_text(
            "services:\n"
            "  acme-mailcow:\n"
            "    image: example\n"
            "    environment:\n"
            "      SKIP_LETS_ENCRYPT: 'y'\n"
            "    volumes:\n"
            "      - ./data/assets/ssl:/var/lib/acme:rw\n"
        )
        shutil.copyfile(Path(__file__).with_name("dane-compose-override.yml"),
                        self.root / "compose.override.yaml")
        ssl = self.root / "data/assets/ssl"
        ssl.mkdir(parents=True)
        driver.no_compose_certificate_writers(self.root, ssl)
        (self.root / "compose.override.yaml").unlink()
        with self.assertRaises(VerificationError):
            driver.no_compose_certificate_writers(self.root, ssl)


if __name__ == "__main__":
    unittest.main()
