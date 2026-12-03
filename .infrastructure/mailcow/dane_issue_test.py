import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import dane_issue
from dane_verify import VerificationError


class IssueTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.ca = self.root / "staging-ca.pem"
        self.ca.write_text("test root")
        self.candidate = self.root / "candidate"
        self.calls = []
        self.error = None

    def command(self, args, timeout=30):
        self.calls.append(args)
        if args[0] == "aws":
            return json.dumps({"token": "test-token"})
        if args[:2] == ["docker", "create"]:
            self.assertEqual((self.candidate / "credentials.ini").stat().st_mode & 0o777, 0o600)
            return "container-id\n"
        if args[:2] == ["docker", "start"]:
            if self.error:
                raise self.error
            return ""
        if args[:2] == ["docker", "rm"]:
            return ""
        self.fail(f"unexpected command: {args}")

    def create(self, directory):
        directory.mkdir(mode=0o700)

    def test_issue_is_staging_only_and_cleans_credentials_and_container(self):
        with patch.object(dane_issue, "command", side_effect=self.command), \
                patch.object(dane_issue, "create_candidate", side_effect=self.create), \
                patch.object(dane_issue, "validate_candidate", return_value="digest") as validate:
            self.assertEqual(dane_issue.issue(self.candidate, self.ca), "digest")
        self.assertFalse((self.candidate / "credentials.ini").exists())
        create = self.calls[1]
        self.assertIn("--staging", create)
        self.assertIn("--csr", create)
        self.assertNotIn("test-token", " ".join(create))
        self.assertEqual(self.calls[-1], ["docker", "rm", "-f", "container-id"])
        validate.assert_called_once_with(
            self.candidate / "cert.pem", self.candidate / "key.pem",
            self.candidate / "chain.pem", self.ca,
        )

    def test_issue_can_reuse_a_key(self):
        key = self.root / "previous.key"
        def create(directory, reuse_key):
            self.assertEqual(reuse_key, key)
            directory.mkdir(mode=0o700)

        with patch.object(dane_issue, "command", side_effect=self.command), \
                patch.object(dane_issue, "create_candidate", side_effect=create), \
                patch.object(dane_issue, "validate_candidate", return_value="digest"):
            self.assertEqual(dane_issue.issue(self.candidate, self.ca, key), "digest")
        self.assertFalse((self.candidate / "credentials.ini").exists())

    def test_production_uses_system_trust_and_no_staging_flag(self):
        with patch.object(dane_issue, "command", side_effect=self.command), \
                patch.object(dane_issue, "create_candidate", side_effect=self.create), \
                patch.object(dane_issue, "validate_candidate", return_value="digest") as validate:
            self.assertEqual(dane_issue.issue(self.candidate, None, production=True), "digest")
        self.assertNotIn("--staging", self.calls[1])
        self.assertIsNone(validate.call_args.args[3])
        self.assertFalse((self.candidate / "credentials.ini").exists())

    def test_renewal_container_receives_cleanup_label(self):
        with patch.object(dane_issue, "command", side_effect=self.command), \
                patch.object(dane_issue, "create_candidate", side_effect=self.create), \
                patch.object(dane_issue, "validate_candidate", return_value="digest"):
            dane_issue.issue(self.candidate, None, production=True, container_label="test=label")
        create = self.calls[1]
        self.assertEqual(create[create.index("--label") + 1], "test=label")

    def test_production_rejects_custom_trust_root_before_reading_secrets(self):
        with patch.object(dane_issue, "command") as command, \
                self.assertRaises(VerificationError):
            dane_issue.issue(self.candidate, self.ca, production=True)
        command.assert_not_called()

    def test_failed_or_timed_out_certbot_is_removed(self):
        for error in (subprocess.CalledProcessError(1, ["docker"]),
                      subprocess.TimeoutExpired(["docker"], 600)):
            with self.subTest(error=type(error).__name__):
                self.error = error
                with patch.object(dane_issue, "command", side_effect=self.command), \
                        patch.object(dane_issue, "create_candidate", side_effect=self.create), \
                        self.assertRaises(type(error)):
                    dane_issue.issue(self.candidate, self.ca)
                self.assertFalse((self.candidate / "credentials.ini").exists())
                self.assertEqual(self.calls[-1], ["docker", "rm", "-f", "container-id"])
                self.candidate.rmdir()
                self.calls.clear()

    def test_failed_issuance_preserves_private_redacted_log(self):
        self.error = subprocess.CalledProcessError(
            1, ["docker"], output="rate limited test-token", stderr="retry later"
        )
        log = self.root / "last-issuance-error.log"
        with patch.object(dane_issue, "command", side_effect=self.command), \
                patch.object(dane_issue, "create_candidate", side_effect=self.create), \
                self.assertRaisesRegex(VerificationError, "inspect private log"):
            dane_issue.issue(self.candidate, self.ca, failure_log=log)
        self.assertEqual(log.stat().st_mode & 0o777, 0o600)
        self.assertIn("rate limited [redacted]", log.read_text())
        self.assertIn("retry later", log.read_text())
        self.assertNotIn("test-token", log.read_text())
        self.assertFalse((self.candidate / "credentials.ini").exists())
        self.assertEqual(self.calls[-1], ["docker", "rm", "-f", "container-id"])

    def test_failure_log_rejects_nonprivate_directory(self):
        self.root.chmod(0o755)
        error = subprocess.TimeoutExpired(["docker"], 600, output=b"timeout")
        with self.assertRaisesRegex(VerificationError, "private owned directory"):
            dane_issue.save_failure_log(self.root / "error.log", error, "test-token")

    def test_invalid_secret_does_not_create_candidate(self):
        for secret in ("not json", "{}", '{"token":"REPLACE_ME"}', '{"token":"a\\nb"}'):
            with self.subTest(secret=secret), patch.object(dane_issue, "command", return_value=secret), \
                    patch.object(dane_issue, "create_candidate") as create, \
                    self.assertRaises(VerificationError):
                dane_issue.issue(self.candidate, self.ca)
            create.assert_not_called()

    def test_private_token_file_avoids_aws_and_rejects_unsafe_files(self):
        token_file = self.root / "token.json"
        token_file.write_text('{"token":"test-token"}')
        token_file.chmod(0o600)
        with patch.object(dane_issue, "command") as command:
            self.assertEqual(dane_issue.read_token(token_file), "test-token")
            command.assert_not_called()
        token_file.chmod(0o644)
        with self.assertRaises(VerificationError):
            dane_issue.read_token(token_file)
        token_file.chmod(0o600)
        link = self.root / "link"
        link.symlink_to(token_file)
        with self.assertRaises(OSError):
            dane_issue.read_token(link)
        token_file.write_text("x" * 65537)
        with self.assertRaises(VerificationError):
            dane_issue.read_token(token_file)
        token_file.write_bytes(b"\xff")
        with self.assertRaises(VerificationError):
            dane_issue.read_token(token_file)

    def test_issue_uses_token_file_without_calling_aws(self):
        token_file = self.root / "token.json"
        token_file.write_text('{"token":"test-token"}')
        token_file.chmod(0o600)
        with patch.object(dane_issue, "command", side_effect=self.command), \
                patch.object(dane_issue, "create_candidate", side_effect=self.create), \
                patch.object(dane_issue, "validate_candidate", return_value="digest"):
            dane_issue.issue(self.candidate, None, production=True, token_file=token_file)
        self.assertTrue(all(call[0] != "aws" for call in self.calls))
        self.assertFalse((self.candidate / "credentials.ini").exists())
    def test_invalid_certificate_still_removes_container_and_credentials(self):
        with patch.object(dane_issue, "command", side_effect=self.command), \
                patch.object(dane_issue, "create_candidate", side_effect=self.create), \
                patch.object(dane_issue, "validate_candidate",
                             side_effect=VerificationError("invalid candidate")), \
                self.assertRaises(VerificationError):
            dane_issue.issue(self.candidate, self.ca)
        self.assertEqual(self.calls[-1], ["docker", "rm", "-f", "container-id"])
        self.assertFalse((self.candidate / "credentials.ini").exists())

    def test_cleanup_error_is_reported_but_credentials_are_removed(self):
        def fail_cleanup(args, timeout=30):
            if args[:2] == ["docker", "rm"]:
                raise subprocess.CalledProcessError(1, args)
            return self.command(args, timeout)

        with patch.object(dane_issue, "command", side_effect=fail_cleanup), \
                patch.object(dane_issue, "create_candidate", side_effect=self.create), \
                patch.object(dane_issue, "validate_candidate", return_value="digest"), \
                self.assertRaises(subprocess.CalledProcessError):
            dane_issue.issue(self.candidate, self.ca)
        self.assertFalse((self.candidate / "credentials.ini").exists())

    def test_missing_ca_and_relative_path_fail_before_reading_secret(self):
        with patch.object(dane_issue, "command") as command:
            with self.assertRaises(VerificationError):
                dane_issue.issue(Path("relative"), self.ca)
            with self.assertRaises(VerificationError):
                dane_issue.issue(self.candidate, self.root / "missing")
            command.assert_not_called()

    def test_read_token_loads_mailcow_reader_credentials_and_restores_env(self):
        key_file = self.root / "reader-access-key-id"
        secret_file = self.root / "reader-secret-access-key"
        key_file.write_text("AKIAEXAMPLE\n")
        secret_file.write_text("secret-example\n")
        key_file.chmod(0o600)
        secret_file.chmod(0o600)
        seen = {}

        def fake_aws(args, timeout=30):
            seen["key"] = dane_issue.os.environ.get("AWS_ACCESS_KEY_ID")
            seen["secret"] = dane_issue.os.environ.get("AWS_SECRET_ACCESS_KEY")
            seen["region"] = dane_issue.os.environ.get("AWS_DEFAULT_REGION")
            return json.dumps({"token": "live-token"})

        clean_env = {
            k: v for k, v in dane_issue.os.environ.items()
            if k not in ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_DEFAULT_REGION")
        }
        with patch.dict(dane_issue.os.environ, clean_env, clear=True), \
                patch.object(dane_issue, "READER_KEY_ID_PATH", key_file), \
                patch.object(dane_issue, "READER_SECRET_KEY_PATH", secret_file), \
                patch.object(dane_issue, "command", side_effect=fake_aws):
            self.assertEqual(dane_issue.read_token(None), "live-token")
            self.assertEqual(seen, {"key": "AKIAEXAMPLE", "secret": "secret-example", "region": "us-east-1"})
            self.assertNotIn("AWS_ACCESS_KEY_ID", dane_issue.os.environ)
            self.assertNotIn("AWS_SECRET_ACCESS_KEY", dane_issue.os.environ)
            self.assertNotIn("AWS_DEFAULT_REGION", dane_issue.os.environ)

    def test_read_token_preserves_explicit_aws_env_and_rejects_unsafe_reader_files(self):
        key_file = self.root / "reader-access-key-id"
        secret_file = self.root / "reader-secret-access-key"
        key_file.write_text("AKIAFILE\n")
        secret_file.write_text("file-secret\n")
        key_file.chmod(0o644)
        secret_file.chmod(0o600)

        with patch.dict(
            dane_issue.os.environ,
            {"AWS_ACCESS_KEY_ID": "AKIAENV", "AWS_SECRET_ACCESS_KEY": "env-secret"},
            clear=False,
        ), patch.object(dane_issue, "READER_KEY_ID_PATH", key_file), \
                patch.object(dane_issue, "READER_SECRET_KEY_PATH", secret_file), \
                patch.object(dane_issue, "command", return_value=json.dumps({"token": "env-token"})):
            self.assertEqual(dane_issue.read_token(None), "env-token")
            self.assertEqual(dane_issue.os.environ["AWS_ACCESS_KEY_ID"], "AKIAENV")

        clean_env = {
            k: v for k, v in dane_issue.os.environ.items()
            if k not in ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY")
        }
        with patch.dict(dane_issue.os.environ, clean_env, clear=True), \
                patch.object(dane_issue, "READER_KEY_ID_PATH", key_file), \
                patch.object(dane_issue, "READER_SECRET_KEY_PATH", secret_file), \
                patch.object(dane_issue, "command") as command:
            with self.assertRaises(VerificationError):
                dane_issue.read_token(None)
            command.assert_not_called()

        key_file.chmod(0o600)
        secret_file.unlink()
        with patch.dict(dane_issue.os.environ, clean_env, clear=True), \
                patch.object(dane_issue, "READER_KEY_ID_PATH", key_file), \
                patch.object(dane_issue, "READER_SECRET_KEY_PATH", secret_file), \
                patch.object(dane_issue, "command") as command:
            with self.assertRaises(VerificationError):
                dane_issue.read_token(None)
            command.assert_not_called()


if __name__ == "__main__":
    unittest.main()
