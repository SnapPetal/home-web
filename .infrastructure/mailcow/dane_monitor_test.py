import subprocess
import unittest
from unittest.mock import patch

import dane_monitor as monitor
from dane_verify import VerificationError


class MonitorTests(unittest.TestCase):
    def test_pkix_checks_both_identity_and_expiry(self):
        response = subprocess.CompletedProcess(
            [], 0, "Verification: OK\n-----BEGIN CERTIFICATE-----\ncert\n"
            "-----END CERTIFICATE-----\n", "",
        )
        expiry = subprocess.CompletedProcess([], 0, "", "")
        for servername in (True, False):
            with self.subTest(servername=servername), patch.object(
                monitor.subprocess, "run", side_effect=[response, expiry]
            ) as run:
                monitor.check_pkix("192.0.2.1", servername)
                command = run.call_args_list[0].args[0]
                self.assertIn("-verify_hostname", command)
                self.assertIn("-verify_return_error", command)
                self.assertIn("-servername" if servername else "-noservername", command)
                check = run.call_args_list[1].args[0]
                self.assertEqual(check[check.index("-checkend") + 1], str(21 * 24 * 60 * 60))

    def test_pkix_failures_are_not_success(self):
        success = subprocess.CompletedProcess(
            [], 0, "Verification: OK\n-----BEGIN CERTIFICATE-----\nx\n"
            "-----END CERTIFICATE-----", "",
        )
        for results in (
            [subprocess.CompletedProcess([], 1, "Verification: OK", "")],
            [subprocess.CompletedProcess([], 0, "", "")],
            [subprocess.CompletedProcess([], 0, "Verification: OK", "")],
            [success, subprocess.CompletedProcess([], 1, "", "")],
        ):
            with self.subTest(results=results), patch.object(
                monitor.subprocess, "run", side_effect=results
            ), self.assertRaises(VerificationError):
                monitor.check_pkix("192.0.2.1", False)

    def test_monitor_checks_every_address_and_tlsa(self):
        answers = [
            [["10", "mail.thonbecker.biz."]], [["192.0.2.1"]], [["2001:db8::1"]],
            [["3", "1", "1", "ab" * 32]],
        ]
        with patch.object(monitor, "validated_answer", side_effect=answers), \
                patch.object(monitor, "check_pkix") as pkix, \
                patch.object(monitor, "verify_smtp") as dane, \
                patch.object(monitor, "verify_smtp_default") as default:
            monitor.monitor("1.1.1.1", True)
        self.assertEqual(pkix.call_count, 4)
        self.assertEqual(dane.call_count, 2)
        self.assertEqual(default.call_count, 2)

    def test_unexpected_or_missing_tlsa_and_dns_failure_rejected(self):
        prefix = [[["10", "mail.thonbecker.biz."]], [["192.0.2.1"]], []]
        for expected, tlsa in (
            (False, [["3", "1", "1", "ab" * 32]]),
            (True, VerificationError("missing TLSA")),
            (False, VerificationError("DNSSEC failed")),
        ):
            with self.subTest(expected=expected), patch.object(
                monitor, "validated_answer", side_effect=[*prefix, tlsa]
            ), patch.object(monitor, "check_pkix") as pkix, \
                    self.assertRaises(VerificationError):
                monitor.monitor("1.1.1.1", expected)
            pkix.assert_not_called()

    def test_absent_tlsa_does_not_run_dane_checks(self):
        answers = [[["10", "mail.thonbecker.biz."]], [["192.0.2.1"]], [], []]
        with patch.object(monitor, "validated_answer", side_effect=answers), \
                patch.object(monitor, "check_pkix") as pkix, \
                patch.object(monitor, "verify_smtp") as dane:
            monitor.monitor("1.1.1.1", False)
        self.assertEqual(pkix.call_count, 2)
        dane.assert_not_called()

    def test_pkix_retries_transient_timeout(self):
        timeout = subprocess.TimeoutExpired(["openssl"], 30)
        ok = subprocess.CompletedProcess(
            [], 0, "Verification: OK\n-----BEGIN CERTIFICATE-----\ncert\n"
            "-----END CERTIFICATE-----\n", "",
        )
        expiry = subprocess.CompletedProcess([], 0, "", "")
        with patch.object(
            monitor.subprocess, "run", side_effect=[timeout, ok, expiry]
        ) as run, patch.object(monitor.time, "sleep") as sleep:
            monitor.check_pkix("192.0.2.1", True)
        self.assertEqual(run.call_count, 3)
        sleep.assert_called_once_with(monitor.SMTP_TIMEOUT_RETRY_DELAY)


if __name__ == "__main__":
    unittest.main()
