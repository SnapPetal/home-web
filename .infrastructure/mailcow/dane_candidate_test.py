import subprocess
import tempfile
import unittest
from pathlib import Path

import dane_candidate as candidate


class CandidateTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.root = Path(cls.temp.name)
        cls.ca_key = cls.root / "ca.key"
        cls.ca_cert = cls.root / "ca.pem"
        cls.key = cls.root / "key.pem"
        cls.csr = cls.root / "request.pem"
        cls.cert = cls.root / "cert.pem"
        cls.chain = cls.root / "chain.pem"
        cls.ext = cls.root / "extensions.cnf"
        cls.run_openssl(
            "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "30",
            "-keyout", str(cls.ca_key), "-out", str(cls.ca_cert),
            "-subj", "/CN=Test CA",
        )
        cls.run_openssl(
            "req", "-new", "-newkey", "rsa:2048", "-nodes",
            "-keyout", str(cls.key), "-out", str(cls.csr),
            "-subj", "/CN=mail.thonbecker.biz",
        )
        cls.ext.write_text(
            "subjectAltName=" + ",".join("DNS:" + name for name in candidate.HOSTNAMES)
            + "\nextendedKeyUsage=serverAuth\n"
        )
        cls.issue(cls.cert, cls.ext, 30)
        cls.chain.write_bytes(cls.ca_cert.read_bytes())

    @classmethod
    def tearDownClass(cls):
        cls.temp.cleanup()

    @classmethod
    def run_openssl(cls, *args):
        subprocess.run(["openssl", *args], capture_output=True, check=True)

    @classmethod
    def issue(cls, output, ext, days):
        cls.run_openssl(
            "x509", "-req", "-in", str(cls.csr), "-CA", str(cls.ca_cert),
            "-CAkey", str(cls.ca_key), "-CAcreateserial", "-out", str(output),
            "-days", str(days), "-extfile", str(ext),
        )

    def test_valid_trusted_candidate(self):
        self.assertEqual(len(candidate.validate_candidate(
            self.cert, self.key, self.chain, self.ca_cert
        )), 64)

    def test_wrong_key_and_untrusted_ca_rejected(self):
        with self.assertRaises(candidate.VerificationError):
            candidate.validate_candidate(self.cert, self.ca_key, self.chain, self.ca_cert)
        with self.assertRaises(candidate.VerificationError):
            candidate.validate_candidate(self.cert, self.key, self.chain)

    def test_missing_name_rejected(self):
        ext = self.root / "missing-name.cnf"
        cert = self.root / "missing-name.pem"
        ext.write_text("subjectAltName=DNS:mail.thonbecker.biz\nextendedKeyUsage=serverAuth\n")
        self.issue(cert, ext, 30)
        with self.assertRaises(candidate.VerificationError):
            candidate.validate_candidate(cert, self.key, self.chain, self.ca_cert)

    def test_expiring_certificate_and_missing_chain_rejected(self):
        cert = self.root / "expiring.pem"
        self.issue(cert, self.ext, 1)
        with self.assertRaises(candidate.VerificationError):
            candidate.validate_candidate(cert, self.key, self.chain, self.ca_cert)
        with self.assertRaises(candidate.VerificationError):
            candidate.validate_candidate(self.cert, self.key, self.root / "missing")


if __name__ == "__main__":
    unittest.main()
