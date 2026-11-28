import os
import subprocess
import tempfile
import unittest
from pathlib import Path


class ApplyGuardTests(unittest.TestCase):
    def test_external_mode_refuses_missing_or_unsafe_configuration(self):
        source = (Path(__file__).parent / "user-data.sh").read_text(encoding="utf-8")
        start = source.index('if [ -e /var/lib/mailcow-dane/external-acme-enabled ]; then')
        end = source.index('\nif [ ! -s "$key_id_file" ]', start)
        guard = source[start:end]
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            marker = root / "external-acme-enabled"
            conf = root / "mailcow.conf"
            script = guard.replace("/var/lib/mailcow-dane/external-acme-enabled", str(marker))

            def execute():
                return subprocess.run(
                    ["bash", "-eu", "-c", script],
                    env={**os.environ, "root": str(root)}, capture_output=True, text=True,
                )

            self.assertEqual(execute().returncode, 0)
            marker.touch()
            self.assertNotEqual(execute().returncode, 0)
            for content in (
                "SKIP_LETS_ENCRYPT=n\nAPI_KEY=test\n",
                "SKIP_LETS_ENCRYPT=y\n",
                "SKIP_LETS_ENCRYPT=y\nSKIP_LETS_ENCRYPT=n\nAPI_KEY=test\n",
                "API_KEY=test\n",
            ):
                with self.subTest(content=content):
                    conf.write_text(content, encoding="utf-8")
                    result = execute()
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn("External ACME is enabled", result.stderr)
            conf.write_text("SKIP_LETS_ENCRYPT=y\nAPI_KEY=test\n", encoding="utf-8")
            self.assertEqual(execute().returncode, 0)


if __name__ == "__main__":
    unittest.main()
