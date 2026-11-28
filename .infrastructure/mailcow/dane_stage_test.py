import hashlib
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import dane_candidate
import dane_stage
from dane_verify import VerificationError


class StageTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.root = Path(cls.temp.name)
        cls.candidate = cls.root / "candidate"
        cls.digest = dane_stage.create_candidate(cls.candidate)

    @classmethod
    def tearDownClass(cls):
        cls.temp.cleanup()

    def test_creates_private_key_and_correct_csr(self):
        self.assertEqual(self.candidate.stat().st_mode & 0o777, 0o700)
        self.assertEqual((self.candidate / "key.pem").stat().st_mode & 0o777, 0o600)
        self.assertEqual(len(self.digest), 64)
        result = subprocess.run(
            ["openssl", "req", "-in", str(self.candidate / "request.pem"),
             "-noout", "-verify", "-text"],
            capture_output=True, text=True, check=True,
        )
        for name in dane_candidate.HOSTNAMES:
            self.assertIn("DNS:" + name, result.stdout)
        self.assertIn(
            "Certificate request self-signature verify OK",
            result.stdout + result.stderr,
        )
        public = subprocess.run(
            ["openssl", "req", "-in", str(self.candidate / "request.pem"),
             "-pubkey", "-noout"],
            capture_output=True, check=True,
        )
        der = subprocess.run(
            ["openssl", "pkey", "-pubin", "-outform", "DER"],
            input=public.stdout, capture_output=True, check=True,
        )
        self.assertEqual(hashlib.sha256(der.stdout).hexdigest(), self.digest)

    def test_existing_directory_is_never_overwritten(self):
        before = (self.candidate / "key.pem").read_bytes()
        with self.assertRaises(FileExistsError):
            dane_stage.create_candidate(self.candidate)
        self.assertEqual((self.candidate / "key.pem").read_bytes(), before)

    def test_rejects_relative_directory(self):
        with self.assertRaises(VerificationError):
            dane_stage.create_candidate(Path("relative-candidate"))

    def test_reuses_key_in_new_private_directory(self):
        source = self.candidate / "key.pem"
        destination = self.root / "renewal"
        self.assertEqual(dane_stage.create_candidate(destination, source), self.digest)
        self.assertEqual((destination / "key.pem").read_bytes(), source.read_bytes())
        self.assertEqual((destination / "key.pem").stat().st_mode & 0o777, 0o600)
        result = subprocess.run(
            ["openssl", "req", "-in", str(destination / "request.pem"), "-noout", "-verify"],
            capture_output=True, check=True,
        )
        self.assertIn(b"Certificate request self-signature verify OK", result.stdout + result.stderr)

    def test_rejects_public_or_symlinked_key(self):
        insecure = self.root / "insecure.key"
        insecure.write_bytes((self.candidate / "key.pem").read_bytes())
        insecure.chmod(0o644)
        with self.assertRaises(VerificationError):
            dane_stage.create_candidate(self.root / "insecure-renewal", insecure)
        link = self.root / "key-link"
        link.symlink_to(self.candidate / "key.pem")
        with self.assertRaises(OSError):
            dane_stage.create_candidate(self.root / "linked-renewal", link)
        self.assertFalse((self.root / "insecure-renewal").exists())
        self.assertFalse((self.root / "linked-renewal").exists())

    def test_generation_failure_fails_and_restores_umask(self):
        directory = self.root / "failed"
        original = os.umask(0o027)
        try:
            with patch.object(dane_stage.subprocess, "run",
                              side_effect=subprocess.TimeoutExpired("openssl", 120)):
                with self.assertRaises(VerificationError):
                    dane_stage.create_candidate(directory)
            current = os.umask(0o027)
            self.assertEqual(current, 0o027)
            self.assertEqual(directory.stat().st_mode & 0o777, 0o700)
        finally:
            os.umask(original)


if __name__ == "__main__":
    unittest.main()
