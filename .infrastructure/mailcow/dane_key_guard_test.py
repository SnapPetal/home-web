import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import dane_key_guard as guard


class KeyGuardTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.domain = self.root / guard.HOSTNAME
        self.shared = self.root / "acme"
        self.domain.mkdir()
        self.shared.mkdir()
        self.key = self.root / "key.pem"
        self.cert = self.root / "cert.pem"
        subprocess.run(
            ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
             "-keyout", str(self.key), "-out", str(self.cert), "-days", "30",
             "-subj", "/CN=mail.thonbecker.biz"],
            capture_output=True, check=True,
        )
        (self.domain / "key.pem").write_bytes(self.key.read_bytes())
        (self.domain / "cert.pem").write_bytes(self.cert.read_bytes())
        (self.shared / "key.pem").write_bytes(self.key.read_bytes())
        self.digest = guard.public_key_digest(self.key)

    def test_same_validated_key_is_accepted(self):
        self.assertEqual(guard.guard_files(self.root, {self.digest}), self.digest)

    def test_missing_and_invalid_files_fail(self):
        (self.domain / "key.pem").unlink()
        with self.assertRaises(guard.VerificationError):
            guard.guard_files(self.root, {self.digest})
        (self.domain / "key.pem").write_text("invalid")
        with self.assertRaises(guard.VerificationError):
            guard.guard_files(self.root, {self.digest})

    def test_unpublished_key_fails(self):
        with self.assertRaises(guard.VerificationError):
            guard.guard_files(self.root, {"00" * 32})

    def test_expiring_certificate_fails(self):
        subprocess.run(
            ["openssl", "req", "-x509", "-new", "-key", str(self.key),
             "-out", str(self.cert), "-days", "1",
             "-subj", "/CN=mail.thonbecker.biz"],
            capture_output=True, check=True,
        )
        with self.assertRaisesRegex(guard.VerificationError, "expires within seven days"):
            guard.guard_files(self.root, {self.digest})

    def test_wrong_hostname_fails(self):
        subprocess.run(
            ["openssl", "req", "-x509", "-new", "-key", str(self.key),
             "-out", str(self.cert), "-days", "30",
             "-subj", "/CN=wrong.example"],
            capture_output=True, check=True,
        )
        with self.assertRaisesRegex(guard.VerificationError, "does not match"):
            guard.guard_files(self.root, {self.digest})

    def test_different_published_shared_key_fails(self):
        other = self.shared / "key.pem"
        subprocess.run(
            ["openssl", "genpkey", "-algorithm", "RSA", "-pkeyopt",
             "rsa_keygen_bits:2048", "-out", str(other)],
            capture_output=True, check=True,
        )
        with self.assertRaises(guard.VerificationError):
            guard.guard_files(self.root, {self.digest, guard.public_key_digest(other)})

    def test_dns_failure_prevents_filesystem_approval(self):
        with patch.object(guard.sys, "argv", ["dane_key_guard.py"]), patch.object(
            guard, "validated_answer", side_effect=guard.VerificationError("DNS failed")
        ), patch.object(guard, "guard_files") as files:
            self.assertEqual(guard.main(), 1)
            files.assert_not_called()


if __name__ == "__main__":
    unittest.main()
