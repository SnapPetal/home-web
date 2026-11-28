import os
import subprocess
import tempfile
import unittest
from pathlib import Path


class RenewalAlertTests(unittest.TestCase):
    def test_publishes_to_existing_topic_and_surfaces_failures(self):
        source = (Path(__file__).parent / "mailcow-dane-renew-alert.sh").read_text()
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            key = root / "access-key-id"
            secret = root / "secret-key"
            fake_aws = root / "aws"
            args = root / "args"
            fake_aws.write_text(
                '#!/bin/bash\n'
                'test "$AWS_ACCESS_KEY_ID" = test-key\n'
                'test "$AWS_SECRET_ACCESS_KEY" = test-secret\n'
                'test "$AWS_DEFAULT_REGION" = us-east-1\n'
                'printf "%s\\n" "$@" > "$ARGS_FILE"\n'
                'exit "${AWS_EXIT:-0}"\n'
            )
            fake_aws.chmod(0o700)
            script = (source.replace("/etc/mailcow/reader-access-key-id", str(key))
                      .replace("/etc/mailcow/reader-secret-access-key", str(secret))
                      .replace("/usr/local/bin/aws", str(fake_aws)))
            env = {**os.environ, "ARGS_FILE": str(args)}
            failed = subprocess.run(["bash", "-c", script], env=env, capture_output=True, text=True)
            self.assertNotEqual(failed.returncode, 0)
            self.assertIn("credentials are missing", failed.stderr)
            key.write_text("test-key")
            secret.write_text("test-secret")
            result = subprocess.run(["bash", "-c", script], env=env, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            arguments = args.read_text().splitlines()
            self.assertEqual(arguments[:2], ["sns", "publish"])
            self.assertIn("arn:aws:sns:us-east-1:664759038511:personal-server-alerts", arguments)
            self.assertTrue(any("mailcow-dane-verify-renewal.service" in arg for arg in arguments))
            result = subprocess.run(
                ["bash", "-c", script], env={**env, "AWS_EXIT": "1"}, capture_output=True, text=True
            )
            self.assertNotEqual(result.returncode, 0)


if __name__ == "__main__":
    unittest.main()
