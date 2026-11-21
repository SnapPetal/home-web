import copy
import json
from pathlib import Path
import unittest

import check_muse_access


class MuseAccessTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.template = json.loads(
            (Path(__file__).resolve().parents[1] / "cdk.out/iam-stack.template.json").read_text()
        )
        cls.user_id = next(
            key for key, resource in cls.template["Resources"].items()
            if resource["Type"] == "AWS::IAM::User"
            and resource["Properties"].get("UserName") == "muse-readonly"
        )
        cls.role_id = next(
            key for key, resource in cls.template["Resources"].items()
            if resource["Type"] == "AWS::IAM::Role"
            and resource["Properties"].get("RoleName") == "muse-ops-admin"
        )

    def test_synthesized_access(self):
        check_muse_access.check(self.template)

    def test_unsafe_access_rejected(self):
        for field in ("principal", "duration", "access_key", "grok_role", "grok_policy"):
            template = copy.deepcopy(self.template)
            resources = template["Resources"]
            if field == "principal":
                resources[self.role_id]["Properties"]["AssumeRolePolicyDocument"]["Statement"][0]["Principal"] = {"AWS": "*"}
            elif field == "duration":
                resources[self.role_id]["Properties"]["MaxSessionDuration"] = 43200
            elif field == "access_key":
                resources["ExtraAccessKey"] = {
                    "Type": "AWS::IAM::AccessKey",
                    "Properties": {"UserName": {"Ref": self.user_id}},
                }
            elif field == "grok_role":
                resources["RetiredRole"] = {
                    "Type": "AWS::IAM::Role",
                    "Properties": {"RoleName": "grok-ops-admin"},
                }
            else:
                resources["RetiredPolicy"] = {
                    "Type": "AWS::IAM::Policy",
                    "Properties": {"Users": ["grok-mcp-readonly"]},
                }
            with self.subTest(field=field), self.assertRaises(ValueError):
                check_muse_access.check(template)


if __name__ == "__main__":
    unittest.main()
