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

    def test_bootstrap_refuses_when_tlsa_exists_or_dnssec_unverified(self):
        import io
        import json
        import urllib.request
        from unittest.mock import patch

        source = (Path(__file__).parent / "user-data.sh").read_text(encoding="utf-8")
        marker = "python3 - <<'PY_TLSA'\n"
        start = source.index(marker) + len(marker)
        end = source.index("\nPY_TLSA\n", start)
        code = compile(source[start:end], "bootstrap-tlsa-guard", "exec")

        def run_guard(responses):
            remaining = list(responses)

            def fake_urlopen(req, timeout=10):
                item = remaining.pop(0)
                if isinstance(item, Exception):
                    raise item
                return io.BytesIO(json.dumps(item).encode("utf-8"))

            with patch.dict(os.environ, {"MAIL_HOSTNAME": "mail.thonbecker.biz"}), \
                    patch.object(urllib.request, "urlopen", side_effect=fake_urlopen):
                exec(code, {})

        # Validated absence on both resolvers allows bootstrap
        run_guard([{"Status": 3, "AD": True}, {"Status": 0, "AD": True, "Answer": []}])

        # Published TLSA on either resolver refuses bootstrap
        for responses in (
            [{"Status": 0, "AD": True, "Answer": [{"type": 52, "data": "3 1 1 abc"}]}],
            [{"Status": 3, "AD": True}, {"Status": 0, "AD": True, "Answer": [{"type": 52, "data": "3 1 1 abc"}]}],
        ):
            with self.assertRaises(SystemExit) as error:
                run_guard(responses)
            self.assertIn("TLSA records exist", str(error.exception))

        # Unverified DNSSEC (AD=False), SERVFAIL, or network error fails closed
        for responses in (
            [{"Status": 3, "AD": False}],
            [{"Status": 2, "AD": True}],
            [OSError("network unreachable")],
        ):
            with self.assertRaises(SystemExit):
                run_guard(responses)


if __name__ == "__main__":
    unittest.main()
