import os
import subprocess
import tempfile
import unittest
from pathlib import Path


class RenewalVerificationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        credentials = root / "mailcow"
        credentials.mkdir()
        self.key_id = credentials / "reader-access-key-id"
        self.secret = credentials / "reader-secret-access-key"
        self.key_id.write_text("test-access-key")
        self.secret.write_text("test-secret-key")
        fake_aws = root / "aws"
        fake_aws.write_text(
            "#!/bin/bash\n"
            "test \"$AWS_ACCESS_KEY_ID\" = test-access-key\n"
            "test \"$AWS_SECRET_ACCESS_KEY\" = test-secret-key\n"
            "test \"$AWS_DEFAULT_REGION\" = us-east-1\n"
            "printf '%s\\n' \"$@\"\n"
            "exit \"${SNS_RESULT:-0}\"\n"
        )
        fake_aws.chmod(0o700)
        source = Path(__file__).with_name("mailcow-dane-renew-verification-success.sh")
        self.script = root / "success.sh"
        self.script.write_text(
            source.read_text().replace("/etc/mailcow", str(credentials))
            .replace("/usr/local/bin/aws", str(fake_aws))
        )

    def run_script(self, **environment):
        return subprocess.run(
            ["bash", str(self.script)], capture_output=True, text=True,
            env={**os.environ, **environment}, timeout=10, check=False,
        )

    def test_sends_success_notification(self):
        result = self.run_script()
        self.assertEqual(result.returncode, 0)
        self.assertIn("Mailcow DANE renewal verification succeeded", result.stdout)
        self.assertNotIn("test-secret-key", result.stdout)

    def test_missing_credentials_and_sns_errors_fail(self):
        self.secret.unlink()
        result = self.run_script()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("credentials are missing", result.stderr)
        self.secret.write_text("test-secret-key")
        self.assertNotEqual(self.run_script(SNS_RESULT="1").returncode, 0)


if __name__ == "__main__":
    unittest.main()
