"""Faith and Bible tightening invariants. Legacy Nursery and Atlas stay as read."""
import json
import unittest
from pathlib import Path

LIVE = Path(__file__).resolve().parents[1] / "github-deploy-access" / "live"
ACCOUNT = "664759038511"
BIBLE = "arn:aws:cloudformation:us-east-1:664759038511:stack/bible-verse-stack/fa26c080-376d-11ed-b814-122748dfbf1b"
FAITH = "arn:aws:cloudformation:us-east-1:664759038511:stack/faith-home-app-stack/eaf99790-c276-11ef-89db-0affd5b25ccf"
NAMES = [
    "bible-isolated-update-java-*",
    "arn:aws:cloudformation:us-east-1:664759038511:changeSet/bible-isolated-update-java-*/*",
]


def load(name):
    return json.loads((LIVE / name).read_text())


def actions(statement):
    value = statement.get("Action", [])
    return [value] if isinstance(value, str) else list(value)


class TighteningTests(unittest.TestCase):
    def test_execution_trusts_name_the_account_and_stack(self):
        for name, stack in (
            ("FaithHomeCfnExecution.json", FAITH),
            ("BibleVerseCfnExecution.json", BIBLE),
        ):
            statement = load(name)["AssumeRolePolicyDocument"]["Statement"][0]
            self.assertEqual(statement["Principal"], {"Service": "cloudformation.amazonaws.com"})
            self.assertEqual(statement["Condition"]["StringEquals"]["aws:SourceAccount"], ACCOUNT)
            self.assertEqual(statement["Condition"]["ArnEquals"]["aws:SourceArn"], stack)

    def test_bible_change_set_name_does_not_cover_describe(self):
        statements = load("BibleVerseCdkDeploy.json")["InlinePolicies"]["FoundationStagedPolicy"]["Statement"]
        deny = next(item for item in statements if item["Sid"] == "DenyWrongOrMissingBibleChangeSetName")
        self.assertEqual(actions(deny), ["cloudformation:CreateChangeSet", "cloudformation:ExecuteChangeSet"])
        self.assertEqual(deny["Condition"]["Null"], {"cloudformation:ChangeSetName": "false"})
        self.assertEqual(deny["Condition"]["StringNotLike"]["cloudformation:ChangeSetName"], NAMES)
        self.assertNotIn("StringNotLikeIfExists", deny["Condition"])
        for sid in ("CreateExactExecutor", "ExecuteAppChangeSets"):
            statement = next(item for item in statements if item["Sid"] == sid)
            self.assertEqual(statement["Condition"]["StringLike"]["cloudformation:ChangeSetName"], NAMES)
            self.assertNotIn("cloudformation:DescribeChangeSet", actions(statement))

    def test_bible_events_are_not_account_wide(self):
        statements = load("BibleVerseCdkDeploy.json")["InlinePolicies"]["FoundationStagedPolicy"]["Statement"]
        events = [
            item for item in statements
            if "cloudformation:DescribeEvents" in actions(item) or "cloudformation:DescribeStackEvents" in actions(item)
        ]
        self.assertEqual([item["Sid"] for item in events], ["ReadBibleStackEvents"])
        self.assertNotIn("*", events[0]["Resource"])
        self.assertIn(BIBLE, events[0]["Resource"])

    def test_executor_has_no_star_not_resource_deny(self):
        statements = load("BibleVerseCfnExecution.json")["InlinePolicies"]["FoundationStagedPolicy"]["Statement"]
        for statement in statements:
            if statement["Effect"] == "Deny":
                self.assertNotEqual(statement.get("NotResource"), "*")
        scoped = next(item for item in statements if item.get("Sid") == "DenyDescribeIndexPoliciesOutsideBibleFunctions")
        self.assertEqual(actions(scoped), ["logs:DescribeIndexPolicies"])

    def test_legacy_and_atlas_are_not_tightened_here(self):
        legacy = load("GitHubActionsLegacyNurseryDeploy.json")
        policy = legacy["InlinePolicies"]["GithubDeployRoleDefaultPolicyE8F540D1"]["Statement"][0]
        self.assertEqual(policy["Resource"], "arn:aws:iam::664759038511:role/cdk-hnb659fds-*")
        atlas = load("GitHubActionsAtlasBedrockInvoke.json")["AssumeRolePolicyDocument"]["Statement"][0]
        subjects = atlas["Condition"]["StringEquals"]["token.actions.githubusercontent.com:sub"]
        self.assertIn("repo:SnapPetal@6395602/atlas-agents@1449351807:ref:refs/heads/feature/agent-foundation", subjects)
        self.assertIn("repo:SnapPetal@6395602/atlas-agents@1449351807:ref:refs/heads/main", subjects)
        self.assertNotIn("PermissionsBoundary", load("FaithHomeCfnExecution.json"))


if __name__ == "__main__":
    unittest.main()
