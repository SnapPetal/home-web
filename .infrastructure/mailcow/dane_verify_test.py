import hashlib
import subprocess
import sys
import unittest
from unittest.mock import patch

import dane_verify as dane


class DaneVerificationTests(unittest.TestCase):
    def test_validated_answer_requires_dnssec_and_answer(self):
        response = subprocess.CompletedProcess(
            [], 0, "; fully validated\nexample.com. 300 IN MX 10 mail.example.com.\n", ""
        )
        with patch.object(dane.subprocess, "run", return_value=response):
            self.assertEqual(
                dane.validated_answer("example.com", "MX", "1.1.1.1"),
                [["10", "mail.example.com."]],
            )
        for output in (
            "example.com. 300 IN MX 10 mail.example.com.\n",
            "; negative response, fully validated\n",
            "; fully validated\n",
        ):
            response = subprocess.CompletedProcess([], 0, output, "")
            with self.subTest(output=output), patch.object(
                dane.subprocess, "run", return_value=response
            ):
                with self.assertRaises(dane.VerificationError):
                    dane.validated_answer("example.com", "MX", "1.1.1.1")

    def test_invalid_mx_rejected(self):
        dane.check_mx([["10", "mail.thonbecker.biz."]], "mail.thonbecker.biz")
        for answers in (
            [],
            [["10", "other.example."]],
            [["10", "mail.thonbecker.biz."], ["20", "other."]],
        ):
            with self.subTest(answers=answers), self.assertRaises(dane.VerificationError):
                dane.check_mx(answers, "mail.thonbecker.biz")

    def test_validates_all_tlsa_records(self):
        digest = "ab" * 32
        self.assertEqual(
            dane.tlsa_records([["3", "1", "1", digest[:32], digest[32:]]]),
            ["3 1 1 " + digest],
        )
        for fields in (
            ["2", "1", "1", digest],
            ["3", "1", "1", "zz" * 32],
            ["3", "1", "1", "abcd"],
            ["3", "1"],
        ):
            with self.subTest(fields=fields), self.assertRaises(dane.VerificationError):
                dane.tlsa_records([fields])

    def test_address_validation(self):
        self.assertEqual(dane.addresses([["192.0.2.1"]], 4), ["192.0.2.1"])
        self.assertEqual(dane.addresses([["2001:db8::1"]], 6), ["2001:db8::1"])
        for fields, version in (
            (["not-an-ip"], 4),
            (["192.0.2.1"], 6),
            (["192.0.2.1", "extra"], 4),
        ):
            with self.subTest(fields=fields), self.assertRaises(dane.VerificationError):
                dane.addresses([fields], version)

    def test_dnssec_negative_answer_only_allowed_for_optional_address(self):
        response = subprocess.CompletedProcess(
            [], 0, "; negative response, fully validated\n", ""
        )
        with patch.object(dane.subprocess, "run", return_value=response):
            self.assertEqual(
                dane.validated_answer("mail.example.com", "AAAA", "1.1.1.1", True),
                [],
            )
            with self.assertRaises(dane.VerificationError):
                dane.validated_answer("mail.example.com", "TLSA", "1.1.1.1")

    def test_resolver_error_is_never_treated_as_absence(self):
        response = subprocess.CompletedProcess(
            [], 1, "; negative response, fully validated\n", "resolution failed"
        )
        with patch.object(dane.subprocess, "run", return_value=response) as run, patch.object(
            dane.time, "sleep"
        ) as sleep:
            with self.assertRaises(dane.VerificationError) as ctx:
                dane.validated_answer("mail.example.com", "AAAA", "1.1.1.1", True)
        self.assertIn("1.1.1.1", str(ctx.exception))
        self.assertIn("resolution failed", str(ctx.exception))
        self.assertEqual(run.call_count, 3)
        self.assertEqual([call.args[0] for call in sleep.call_args_list], [2, 5])

    def test_transient_resolver_failure_retries_with_tcp(self):
        timeout = subprocess.TimeoutExpired(["delv"], 30)
        transient = subprocess.CompletedProcess([], 1, "", ";; resolution failed: timed out\n")
        ok = subprocess.CompletedProcess(
            [], 0, "; fully validated\n_25._tcp.mail.example.com. 300 IN TLSA 3 1 1 " + "ab" * 32 + "\n", ""
        )
        with patch.object(dane.subprocess, "run", side_effect=[timeout, transient, ok]) as run, patch.object(
            dane.time, "sleep"
        ) as sleep:
            answers = dane.validated_answer("_25._tcp.mail.example.com", "TLSA", "8.8.8.8")
        self.assertEqual(answers, [["3", "1", "1", "ab" * 32]])
        self.assertEqual(run.call_args_list[0].args[0], ["delv", "@8.8.8.8", "_25._tcp.mail.example.com", "TLSA"])
        self.assertEqual(
            run.call_args_list[1].args[0], ["delv", "@8.8.8.8", "+tcp", "_25._tcp.mail.example.com", "TLSA"]
        )
        self.assertEqual(
            run.call_args_list[2].args[0], ["delv", "@8.8.8.8", "+tcp", "_25._tcp.mail.example.com", "TLSA"]
        )
        self.assertEqual([call.args[0] for call in sleep.call_args_list], [2, 5])

    def test_persistent_timeout_reports_resolver_and_reason(self):
        timeout = subprocess.TimeoutExpired(["delv"], 30)
        with patch.object(dane.subprocess, "run", side_effect=[timeout, timeout, timeout]), patch.object(
            dane.time, "sleep"
        ):
            with self.assertRaises(dane.VerificationError) as ctx:
                dane.validated_answer("_25._tcp.mail.example.com", "TLSA", "1.1.1.1")
        self.assertIn("1.1.1.1", str(ctx.exception))
        self.assertIn("timed out", str(ctx.exception))

    def test_unsigned_answer_fails_immediately_without_retry(self):
        unsigned = subprocess.CompletedProcess(
            [], 0, "; unsigned answer\nexample.com. 300 IN MX 10 mail.example.com.\n", ""
        )
        with patch.object(dane.subprocess, "run", return_value=unsigned) as run, patch.object(
            dane.time, "sleep"
        ) as sleep:
            with self.assertRaises(dane.VerificationError) as ctx:
                dane.validated_answer("example.com", "MX", "1.1.1.1")
        self.assertEqual(run.call_count, 1)
        sleep.assert_not_called()
        self.assertIn("1.1.1.1", str(ctx.exception))
        self.assertIn("; unsigned answer", str(ctx.exception))

    def test_smtp_failure_is_not_accepted(self):
        for code, output in ((1, "Verification: OK"), (0, "Verify return code: 0 (ok)")):
            response = subprocess.CompletedProcess([], code, output, "")
            with self.subTest(code=code, output=output), patch.object(
                dane.subprocess, "run", return_value=response
            ):
                with self.assertRaises(dane.VerificationError):
                    dane.verify_smtp("mail.thonbecker.biz", "192.0.2.1", ["3 1 1 " + "ab" * 32])
        response = subprocess.CompletedProcess([], 0, "Verification: OK\n", "")
        with patch.object(dane.subprocess, "run", return_value=response) as run:
            dane.verify_smtp("mail.thonbecker.biz", "192.0.2.1", ["3 1 1 " + "ab" * 32])
            self.assertIn("-dane_tlsa_rrdata", run.call_args.args[0])

    def test_default_certificate_must_match_tlsa(self):
        digest = hashlib.sha256(b"public-key").hexdigest()
        smtp = subprocess.CompletedProcess(
            [], 0, "-----BEGIN CERTIFICATE-----\ncertificate\n-----END CERTIFICATE-----", ""
        )
        cert = subprocess.CompletedProcess([], 0, "public-key-pem", "")
        key = subprocess.CompletedProcess([], 0, b"public-key", b"")
        for expected, succeeds in ((digest, True), ("00" * 32, False)):
            with self.subTest(succeeds=succeeds), patch.object(
                dane.subprocess, "run", side_effect=[smtp, cert, key]
            ) as run:
                if succeeds:
                    dane.verify_smtp_default("192.0.2.1", ["3 1 1 " + expected])
                else:
                    with self.assertRaises(dane.VerificationError):
                        dane.verify_smtp_default("192.0.2.1", ["3 1 1 " + expected])
                self.assertIn("-noservername", run.call_args_list[0].args[0])

    def test_default_certificate_missing_is_rejected(self):
        response = subprocess.CompletedProcess([], 0, "", "")
        with patch.object(dane.subprocess, "run", return_value=response):
            with self.assertRaises(dane.VerificationError):
                dane.verify_smtp_default("192.0.2.1", ["3 1 1 " + "ab" * 32])

    def test_main_checks_every_validated_address(self):
        answers = [
            [["10", "mail.thonbecker.biz."]],
            [["192.0.2.1"], ["192.0.2.2"]],
            [["2001:db8::1"]],
            [["3", "1", "1", "ab" * 32]],
        ]
        with patch.object(sys, "argv", ["dane_verify.py"]), patch.object(
            dane, "validated_answer", side_effect=answers
        ), patch.object(dane, "verify_smtp") as verify, patch.object(
            dane, "verify_smtp_default"
        ) as verify_default:
            self.assertEqual(dane.main(), 0)
        self.assertEqual(
            [call.args[1] for call in verify.call_args_list],
            ["192.0.2.1", "192.0.2.2", "2001:db8::1"],
        )
        self.assertEqual([call.args[0] for call in verify_default.call_args_list],
                         ["192.0.2.1", "192.0.2.2", "2001:db8::1"])

    def test_main_does_not_connect_without_validated_tlsa(self):
        answers = [
            [["10", "mail.thonbecker.biz."]],
            [["192.0.2.1"]],
            [],
            dane.VerificationError("TLSA unavailable"),
        ]
        with patch.object(sys, "argv", ["dane_verify.py"]), patch.object(
            dane, "validated_answer", side_effect=answers
        ), patch.object(dane, "verify_smtp") as verify:
            self.assertEqual(dane.main(), 1)
        verify.assert_not_called()

    def test_transient_resolver_failure_falls_back_to_next_resolver(self):
        timeout = subprocess.TimeoutExpired(["delv"], 30)
        ok = subprocess.CompletedProcess(
            [], 0, "; fully validated\nexample.com. 300 IN MX 10 mail.example.com.\n", ""
        )
        with patch.object(
            dane.subprocess, "run", side_effect=[timeout, timeout, timeout, ok]
        ) as run, patch.object(dane.time, "sleep"):
            answers = dane.validated_answer("example.com", "MX", "1.1.1.1,8.8.8.8")
        self.assertEqual(answers, [["10", "mail.example.com."]])
        self.assertEqual(run.call_args_list[0].args[0][1], "@1.1.1.1")
        self.assertEqual(run.call_args_list[3].args[0][1], "@8.8.8.8")

    def test_unsigned_answer_does_not_fall_back_to_next_resolver(self):
        unsigned = subprocess.CompletedProcess(
            [], 0, "; unsigned answer\nexample.com. 300 IN MX 10 mail.example.com.\n", ""
        )
        with patch.object(dane.subprocess, "run", return_value=unsigned) as run, patch.object(
            dane.time, "sleep"
        ) as sleep:
            with self.assertRaises(dane.VerificationError):
                dane.validated_answer("example.com", "MX", "1.1.1.1,8.8.8.8")
        self.assertEqual(run.call_count, 1)
        sleep.assert_not_called()

    def test_verify_smtp_retries_transient_timeout(self):
        timeout = subprocess.TimeoutExpired(["openssl"], 30)
        ok = subprocess.CompletedProcess([], 0, "Verification: OK\n", "")
        with patch.object(dane.subprocess, "run", side_effect=[timeout, ok]) as run, patch.object(
            dane.time, "sleep"
        ) as sleep:
            dane.verify_smtp("mail.thonbecker.biz", "192.0.2.1", ["3 1 1 " + "ab" * 32])
        self.assertEqual(run.call_count, 2)
        sleep.assert_called_once_with(dane.SMTP_TIMEOUT_RETRY_DELAY)


if __name__ == "__main__":
    unittest.main()
