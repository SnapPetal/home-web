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


DESCRIBE_EVENTS = "cloudformation:DescribeEvents"
BIBLE_ROLE = "arn:aws:iam::664759038511:role/BibleVerseCdkDeploy"
FAITH_ROLE = "arn:aws:iam::664759038511:role/FaithHomeCdkDeploy"


def load(name):
    return json.loads((LIVE / name).read_text())


def actions(statement):
    value = statement.get("Action", [])
    return [value] if isinstance(value, str) else list(value)


def _as_list(value):
    if value is None:
        return []
    return [value] if isinstance(value, str) else list(value)


def _action_covers(statement, action):
    if "NotAction" in statement:
        listed = _as_list(statement["NotAction"])
        return action not in listed and "*" not in listed
    listed = actions(statement)
    return action in listed or "*" in listed or action.split(":", 1)[0] + ":*" in listed


def _resource_covers_star(statement):
    # NotResource denies every resource except the listed ones, including *.
    if "NotResource" in statement:
        return "*" not in _as_list(statement["NotResource"])
    return "*" in _as_list(statement.get("Resource"))


def _operator_matches(operator, actual, expected):
    values = expected if isinstance(expected, list) else [expected]
    if operator in ("StringEquals", "ArnEquals"):
        return actual in values
    if operator in ("StringNotEquals", "ArnNotEquals"):
        return actual not in values
    # An operator this check does not model is treated as a match so a new
    # deny fails the test instead of slipping through.
    return True


def _condition_matches_resourceless_caller(condition, role_arn):
    """A DescribeEvents call with no request parameters, in us-east-1, by role_arn."""
    if not condition:
        return True
    present = {
        "aws:PrincipalArn": role_arn,
        "aws:RequestedRegion": "us-east-1",
    }
    for operator, tests in condition.items():
        bare = operator[:-8] if operator.endswith("IfExists") else operator
        for key, expected in tests.items():
            if operator == "Null":
                missing = key not in present
                if missing != (str(expected).lower() == "true"):
                    return False
                continue
            if key not in present:
                if operator.endswith("IfExists"):
                    continue
                return False
            if not _operator_matches(bare, present[key], expected):
                return False
    return True


def denies_describe_events_on_star(statement, role_arn):
    if statement.get("Effect") != "Deny":
        return False
    if not _action_covers(statement, DESCRIBE_EVENTS):
        return False
    if not _resource_covers_star(statement):
        return False
    return _condition_matches_resourceless_caller(statement.get("Condition"), role_arn)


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

    def test_bible_stack_events_stay_scoped(self):
        statements = load("BibleVerseCdkDeploy.json")["InlinePolicies"]["FoundationStagedPolicy"]["Statement"]
        events = [
            item for item in statements
            if item["Effect"] == "Allow" and "cloudformation:DescribeStackEvents" in actions(item)
        ]
        self.assertEqual([item["Sid"] for item in events], ["ReadBibleStackEvents"])
        self.assertEqual(actions(events[0]), ["cloudformation:DescribeStackEvents"])
        self.assertNotIn("*", events[0]["Resource"])
        self.assertIn(BIBLE, events[0]["Resource"])
        deny_all = next(item for item in statements if item["Sid"] == "DenyEveryOtherAction")
        self.assertIn("cloudformation:DescribeStackEvents", deny_all["NotAction"])

    def test_describe_events_is_allowed_on_star_and_not_denied(self):
        # DescribeEvents is called with no resource. IAM evaluates it only
        # against *, so a stack or change-set ARN can never match.
        document = load("BibleVerseCdkDeploy.json")["InlinePolicies"]["FoundationStagedPolicy"]
        statements = document["Statement"]
        allows = [
            item for item in statements
            if item["Effect"] == "Allow" and DESCRIBE_EVENTS in actions(item)
        ]
        self.assertEqual([item["Sid"] for item in allows], ["ReadCloudFormationValidationEvents"])
        self.assertEqual(allows[0]["Action"], DESCRIBE_EVENTS)
        self.assertEqual(allows[0]["Resource"], "*")
        self.assertNotIn("Condition", allows[0])
        deny_all = next(item for item in statements if item["Sid"] == "DenyEveryOtherAction")
        self.assertIn(DESCRIBE_EVENTS, deny_all["NotAction"])
        for item in statements:
            self.assertFalse(denies_describe_events_on_star(item, BIBLE_ROLE), item.get("Sid"))
        self.assertLess(len(json.dumps(document, separators=(",", ":"))), 10240)

        # Faith has no DescribeEvents statement. A stack-scoped allow would be
        # the same miss; if one is added it has to be Resource * and not denied.
        faith = load("FaithHomeCdkDeploy.json")["InlinePolicies"]["FaithHomeCdkDeployPolicy"]["Statement"]
        faith_allows = [
            item for item in faith
            if item["Effect"] == "Allow" and DESCRIBE_EVENTS in actions(item)
        ]
        for item in faith_allows:
            self.assertEqual(item["Resource"], "*")
        if faith_allows:
            for item in faith:
                self.assertFalse(denies_describe_events_on_star(item, FAITH_ROLE), item.get("Sid"))
        else:
            for item in faith:
                self.assertNotIn(DESCRIBE_EVENTS, actions(item))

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
