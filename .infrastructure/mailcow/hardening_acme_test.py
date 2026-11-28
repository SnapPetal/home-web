import ast
from pathlib import Path
import re
import tempfile
import unittest
from unittest.mock import Mock


SOURCE = Path(__file__).with_name("install-hardening.sh").read_text()
PYTHON = SOURCE.split("python3 - <<'PY' 2>&1 | tee -a \"$log\"\n", 1)[1].split("\nPY\n", 1)[0]
TREE = ast.parse(PYTHON)
FUNCTION = next(node for node in TREE.body if isinstance(node, ast.FunctionDef)
                and node.name == "internal_acme_enabled")
CODE = compile(ast.Module(body=[FUNCTION], type_ignores=[]), "hardening-acme", "exec")
POLICY = next(node for node in TREE.body if isinstance(node, ast.If)
              and "ipv4(policy_name)" in ast.unparse(node.test))
POLICY_CODE = compile(ast.Module(body=[POLICY], type_ignores=[]), "hardening-policy", "exec")


class HardeningAcmeTests(unittest.TestCase):
    def test_acme_mode(self):
        def fail(message):
            raise ValueError(message)

        namespace = {"re": re, "fail": fail}
        exec(CODE, namespace)
        check = namespace["internal_acme_enabled"]
        with tempfile.TemporaryDirectory() as directory:
            config = Path(directory) / "mailcow.conf"
            for content, expected in (
                ("SKIP_LETS_ENCRYPT=n\n", True),
                ("SKIP_LETS_ENCRYPT=y\n", False),
                ("# SKIP_LETS_ENCRYPT=y\n", True),
                ("OTHER=value\n", True),
            ):
                with self.subTest(content=content):
                    config.write_text(content)
                    self.assertEqual(check(config), expected)
            for content in (
                "SKIP_LETS_ENCRYPT=n\nSKIP_LETS_ENCRYPT=y\n",
                "SKIP_LETS_ENCRYPT=unexpected\n",
            ):
                with self.subTest(content=content):
                    config.write_text(content)
                    with self.assertRaises(ValueError):
                        check(config)

    def test_external_mode_does_not_restart_or_stamp(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "mailcow.conf").write_text("SKIP_LETS_ENCRYPT=y\n")
            stamp = root / "stamp"
            compose = Mock()
            namespace = {
                "re": re, "fail": Mock(side_effect=ValueError),
                "root": root, "acme_stamp": stamp, "policy_id": "new",
                "policy_name": "mta-sts.example", "mail_hostname": "mail.example",
                "ipv4": lambda _: {"192.0.2.1"}, "compose": compose,
                "sys": __import__("sys"),
            }
            exec(CODE, namespace)
            exec(POLICY_CODE, namespace)
            compose.assert_not_called()
            self.assertFalse(stamp.exists())
            (root / "mailcow.conf").write_text("SKIP_LETS_ENCRYPT=n\n")
            compose.return_value.returncode = 0
            exec(POLICY_CODE, namespace)
            compose.assert_called_once_with("restart", "acme-mailcow")
            self.assertEqual(stamp.read_text(), "new\n")


if __name__ == "__main__":
    unittest.main()
