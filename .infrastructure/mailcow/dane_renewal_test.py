import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from dane_candidate import HOSTNAMES
from dane_renewal import install_same_key
from dane_verify import VerificationError


class RenewalTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.active = self.root / "active"
        self.active.mkdir()
        self.ca = self.root / "ca.pem"
        self.ca_key = self.root / "ca.key"
        self.key = self.active / "key.pem"
        self.csr = self.root / "request.pem"
        self.old = self.active / "cert.pem"
        self.new = self.root / "new.pem"
        self.ext = self.root / "ext"
        self.run_openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "30",
                         "-keyout", str(self.ca_key), "-out", str(self.ca), "-subj", "/CN=Test CA")
        self.run_openssl("req", "-new", "-newkey", "rsa:2048", "-nodes", "-keyout", str(self.key),
                         "-out", str(self.csr), "-subj", "/CN=" + HOSTNAMES[0])
        self.ext.write_text("subjectAltName=" + ",".join("DNS:" + n for n in HOSTNAMES)
                            + "\nextendedKeyUsage=serverAuth\n")
        for cert in (self.old, self.new):
            self.run_openssl("x509", "-req", "-in", str(self.csr), "-CA", str(self.ca),
                             "-CAkey", str(self.ca_key), "-CAcreateserial", "-out", str(cert),
                             "-days", "30", "-extfile", str(self.ext))

    def run_openssl(self, *args):
        subprocess.run(["openssl", *args], check=True, capture_output=True, timeout=30)

    def test_same_key_certificate_replaces_atomically_and_saves_backup(self):
        before = self.old.read_bytes()
        key_before = self.key.read_bytes()
        digest = install_same_key(self.active, self.new, self.ca, self.key, self.ca)
        self.assertEqual(len(digest), 64)
        self.assertEqual((self.active / "cert.pem.previous").read_bytes(), before)
        self.assertEqual(self.old.read_bytes(), self.new.read_bytes().rstrip() + b"\n" + self.ca.read_bytes())
        self.assertEqual(self.key.read_bytes(), key_before)

    def test_wrong_active_key_or_untrusted_candidate_does_not_replace(self):
        original = self.old.read_bytes()
        with self.assertRaises(VerificationError):
            install_same_key(self.active, self.new, self.ca, self.ca_key, self.ca)
        with self.assertRaises(VerificationError):
            install_same_key(self.active, self.new, self.ca, self.key)
        self.assertEqual(self.old.read_bytes(), original)
        self.assertFalse((self.active / "cert.pem.previous").exists())

    def test_symlinked_active_certificate_is_rejected(self):
        self.old.unlink()
        self.old.symlink_to(self.new)
        with self.assertRaises(VerificationError):
            install_same_key(self.active, self.new, self.ca, self.key, self.ca)
        self.assertTrue(self.old.is_symlink())

    def test_backup_failure_keeps_active_certificate(self):
        original = self.old.read_bytes()
        with patch("dane_renewal.os.replace", side_effect=OSError("disk failure")):
            with self.assertRaises(OSError):
                install_same_key(self.active, self.new, self.ca, self.key, self.ca)
        self.assertEqual(self.old.read_bytes(), original)
        self.assertEqual(list(self.active.glob(".dane-cert-*")), [])
        self.assertEqual(list(self.active.glob(".dane-backup-*")), [])


if __name__ == "__main__":
    unittest.main()
