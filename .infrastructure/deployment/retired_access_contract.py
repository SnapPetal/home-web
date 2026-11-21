import json
from pathlib import Path
import unittest


class RetiredAccessTests(unittest.TestCase):
    def test_retirement_template(self):
        template = json.loads(
            (Path(__file__).resolve().parents[1] / "cdk.out/iam-stack.template.json").read_text()
        )
        serialized = json.dumps(template)
        for name in ("grok-mcp-readonly", "grok-ops-admin", "muse-readonly", "muse-ops-admin"):
            with self.subTest(name=name):
                self.assertNotIn(name, serialized)


if __name__ == "__main__":
    unittest.main()
