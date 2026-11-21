import json
from pathlib import Path
import unittest


class RetiredAccessTests(unittest.TestCase):
    def test_retirement_template(self):
        template = json.loads(
            (Path(__file__).resolve().parents[1] / "cdk.out/iam-stack.template.json").read_text()
        )
        serialized = json.dumps(template)
        for name in ("grok-mcp-readonly", "grok-ops-admin", "muse-ops-admin"):
            with self.subTest(name=name):
                self.assertNotIn(name, serialized)

        resources = template["Resources"]
        users = [
            (key, resource) for key, resource in resources.items()
            if resource["Type"] == "AWS::IAM::User"
            and resource["Properties"].get("UserName") == "muse-readonly"
        ]
        self.assertEqual(len(users), 1)
        user_id, user = users[0]
        self.assertEqual(user.get("DeletionPolicy"), "Delete")
        self.assertEqual(user.get("UpdateReplacePolicy"), "Delete")
        self.assertNotIn("ManagedPolicyArns", user["Properties"])
        self.assertNotIn("Policies", user["Properties"])
        for resource in resources.values():
            if resource["Type"] == "AWS::IAM::Policy":
                self.assertNotIn({"Ref": user_id}, resource["Properties"].get("Users", []))
            if resource["Type"] == "AWS::IAM::AccessKey":
                self.assertNotEqual(resource["Properties"].get("UserName"), {"Ref": user_id})


if __name__ == "__main__":
    unittest.main()
