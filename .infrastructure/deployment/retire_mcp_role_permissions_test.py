import copy
import unittest

import retire_mcp_role_permissions as cleanup


class RetirementTests(unittest.TestCase):
    def setUp(self):
        self.document = {
            "Version": "2012-10-17",
            "Statement": [
                {"Sid": "Keep", "Effect": "Allow", "Action": "s3:GetObject", "Resource": "*"},
                *[
                    {"Sid": sid, "Effect": "Allow", **copy.deepcopy(expected)}
                    for sid, expected in cleanup.EXPECTED.items()
                ],
            ],
        }

    def test_only_retired_statements_are_removed(self):
        result = cleanup.strip_retired(self.document)
        self.assertEqual(result["Statement"], [self.document["Statement"][0]])
        self.assertEqual(result["Version"], self.document["Version"])
        self.assertEqual(len(self.document["Statement"]), 3)

    def test_changed_duplicate_and_missing_statements_are_rejected(self):
        for mutation in ("resource", "condition", "duplicate", "missing"):
            document = copy.deepcopy(self.document)
            if mutation == "resource":
                document["Statement"][1]["Resource"].append("*")
            elif mutation == "condition":
                document["Statement"][1]["Condition"] = {"Bool": {"aws:SecureTransport": "true"}}
            elif mutation == "duplicate":
                document["Statement"].append(copy.deepcopy(document["Statement"][1]))
            else:
                document["Statement"].pop()
            with self.subTest(mutation=mutation), self.assertRaises(ValueError):
                cleanup.strip_retired(document)


if __name__ == "__main__":
    unittest.main()
