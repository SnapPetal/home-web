"""Faith and Bible tightening invariants. Legacy Nursery and Atlas stay as read."""
import json
import unittest
from pathlib import Path

LIVE = Path(__file__).resolve().parents[1] / "github-deploy-access" / "live"
ACCOUNT = "664759038511"
BIBLE = "arn:aws:cloudformation:us-east-1:664759038511:stack/bible-verse-stack/fa26c080-376d-11ed-b814-122748dfbf1b"
NAMES = [
    "bible-isolated-update-java-*",
    "arn:aws:cloudformation:us-east-1:664759038511:changeSet/bible-isolated-update-java-*/*",
]
FAITH_FUNCTIONS = [
    "arn:aws:lambda:us-east-1:664759038511:function:faith-home-app-stack-AplosToKlaviyoFunction86B1F94-2x8neNVkK4iQ",
    "arn:aws:lambda:us-east-1:664759038511:function:faith-home-app-stack-CustomCDKBucketDeployment8693-YnwLH9lcfehb",
    "arn:aws:lambda:us-east-1:664759038511:function:faith-home-app-stack-CustomS3AutoDeleteObjectsCust-rXSTCaWIl8bL",
    "arn:aws:lambda:us-east-1:664759038511:function:faith-home-app-stack-FormSubmitFunctionF95FB5A4-8d0BHzClO6xt",
    "arn:aws:lambda:us-east-1:664759038511:function:faith-home-app-stack-NewsletterSubscribeFunction9A-McB2scNLdXYH",
    "arn:aws:lambda:us-east-1:664759038511:function:faith-home-app-stack-RedirectRedirectCertificateCe-0jj0NqWDirzT",
]


def load(name):
    return json.loads((LIVE / name).read_text())


def actions(statement):
    value = statement.get("Action", [])
    return [value] if isinstance(value, str) else list(value)


class TighteningTests(unittest.TestCase):
    def test_execution_trusts_name_the_account_only(self):
        # SourceAccount stays and SourceArn does not. CloudTrail shows both
        # cloudformation.amazonaws.com and hooks.cloudformation.amazonaws.com
        # assume these roles, and the hook call's SourceArn is unknown, so an
        # exact stack ARN can fail every change set. The committed trusts name
        # only cloudformation.amazonaws.com, so the hooks principal is not added.
        for name in ("FaithHomeCfnExecution.json", "BibleVerseCfnExecution.json"):
            statement = load(name)["AssumeRolePolicyDocument"]["Statement"][0]
            self.assertEqual(statement["Principal"], {"Service": "cloudformation.amazonaws.com"})
            self.assertEqual(statement["Condition"], {"StringEquals": {"aws:SourceAccount": ACCOUNT}})
            self.assertNotIn("hooks.cloudformation.amazonaws.com", json.dumps(statement["Principal"]))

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
        # DescribeIndexPolicies has no resource types, so IAM evaluates it only
        # against *. A NotResource deny always matches and would block Bible
        # log group updates. The old NotResource "*" deny stays removed.
        document = load("BibleVerseCfnExecution.json")["InlinePolicies"]["FoundationStagedPolicy"]
        statements = document["Statement"]
        self.assertFalse(any(item.get("Sid") == "DenyDescribeIndexPoliciesOutsideBibleFunctions" for item in statements))
        for statement in statements:
            if statement["Effect"] == "Deny":
                self.assertNotEqual(statement.get("NotResource"), "*")
                self.assertNotIn("logs:DescribeIndexPolicies", actions(statement))
        allows = [
            item for item in statements
            if item["Effect"] == "Allow" and "logs:DescribeIndexPolicies" in actions(item)
        ]
        self.assertEqual(len(allows), 1)
        self.assertEqual(allows[0]["Resource"], "*")
        self.assertLess(len(json.dumps(document, separators=(",", ":"))), 10240)

    def test_faith_maintain_functions_include_latest_qualifier(self):
        # CloudFormation calls lambda:UpdateFunctionCode on the :$LATEST ARN.
        # The bare function ARN does not cover that qualifier.
        document = load("FaithHomeCfnExecution.json")["InlinePolicies"]["FaithHomeCfnExecutionPolicy"]
        statements = document["Statement"]
        expected = FAITH_FUNCTIONS + [arn + ":$LATEST" for arn in FAITH_FUNCTIONS]
        maintain = next(item for item in statements if item["Sid"] == "MaintainSixExistingFunctions")
        deny = next(item for item in statements if item["Sid"] == "DenyForeignMaintainSixExistingFunctions")
        self.assertEqual(maintain["Resource"], expected)
        self.assertEqual(deny["NotResource"], expected)
        self.assertEqual(len(expected), 12)
        self.assertTrue(all(arn.endswith(":$LATEST") for arn in expected[6:]))
        self.assertLess(len(json.dumps(document, separators=(",", ":"))), 10240)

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
