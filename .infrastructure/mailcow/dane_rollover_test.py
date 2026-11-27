"""Exercise DANE key overlap against a local SMTP STARTTLS server."""

import socket
import ssl
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path

from dane_key_guard import public_key_digest


class RolloverTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.root = Path(cls.temp.name)
        cls.keys = []
        for name in ("old", "new", "unpublished"):
            key = cls.root / (name + ".key")
            cert = cls.root / (name + ".pem")
            subprocess.run(
                ["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                 "-keyout", str(key), "-out", str(cert), "-days", "30",
                 "-subj", "/CN=mail.thonbecker.biz",
                 "-addext", "subjectAltName=DNS:mail.thonbecker.biz"],
                check=True, capture_output=True, timeout=30,
            )
            cls.keys.append((key, cert, public_key_digest(key)))

    @classmethod
    def tearDownClass(cls):
        cls.temp.cleanup()

    def connect(self, key_index, allowed):
        key, cert, _ = self.keys[key_index]
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(cert, key)
        listener = socket.socket()
        listener.bind(("127.0.0.1", 0))
        listener.listen(1)
        listener.settimeout(15)
        port = listener.getsockname()[1]
        errors = []

        def serve():
            try:
                conn, _ = listener.accept()
                with conn:
                    conn.settimeout(15)
                    conn.sendall(b"220 localhost ESMTP\r\n")
                    line = conn.makefile("rb").readline()
                    if not line.upper().startswith(b"EHLO"):
                        raise RuntimeError("expected EHLO")
                    conn.sendall(b"250-localhost\r\n250 STARTTLS\r\n")
                    line = conn.makefile("rb").readline()
                    if line.upper().strip() != b"STARTTLS":
                        raise RuntimeError("expected STARTTLS")
                    conn.sendall(b"220 Ready to start TLS\r\n")
                    try:
                        with context.wrap_socket(conn, server_side=True) as tls:
                            tls.recv(1)
                    except (ssl.SSLError, ConnectionResetError, BrokenPipeError):
                        pass
            except Exception as error:
                errors.append(error)
            finally:
                listener.close()

        thread = threading.Thread(target=serve)
        thread.start()
        command = [
            "openssl", "s_client", "-connect", f"127.0.0.1:{port}",
            "-starttls", "smtp", "-servername", "mail.thonbecker.biz",
            "-dane_tlsa_domain", "mail.thonbecker.biz", "-verify_return_error",
        ]
        for index in allowed:
            command.extend(["-dane_tlsa_rrdata", "3 1 1 " + self.keys[index][2]])
        try:
            result = subprocess.run(
                command, input="", text=True, capture_output=True, timeout=20,
            )
        finally:
            thread.join(20)
        self.assertFalse(thread.is_alive(), "SMTP test server did not stop")
        self.assertEqual(errors, [])
        return result.returncode == 0 and "Verification: OK" in result.stdout

    def test_overlap_accepts_old_and_new_but_rejects_unpublished(self):
        self.assertTrue(self.connect(0, [0]))
        self.assertFalse(self.connect(1, [0]))
        self.assertTrue(self.connect(0, [0, 1]))
        self.assertTrue(self.connect(1, [0, 1]))
        self.assertFalse(self.connect(2, [0, 1]))
        self.assertTrue(self.connect(1, [1]))
        self.assertFalse(self.connect(0, [1]))


if __name__ == "__main__":
    unittest.main()
