import copy
import json
import unittest
from pathlib import Path
from unittest.mock import patch

import manage_github_access as manage


class ManageGithubAccessTests(unittest.TestCase):
    def setUp(self):
        self.stack = "home-web-entry-stack"
        self.stack_id = "stack-id"
        self.physical = "GitHubActionsHomeWebProdDeploy"
        self.change = {
            "StackId": self.stack_id,
            "StackName": self.stack,
            "Status": "CREATE_COMPLETE",
            "ExecutionStatus": "AVAILABLE",
            "Changes": [
                {"Type": "Resource", "ResourceChange": {
                    "LogicalResourceId": "Role",
                    "ResourceType": "AWS::IAM::Role",
                    "PhysicalResourceId": self.physical,
                    "Action": "Modify",
                    "Replacement": "False",
                }},
                {"Type": "Resource", "ResourceChange": {
                    "LogicalResourceId": "CDKMetadata",
                    "ResourceType": "AWS::CDK::Metadata",
                    "Action": "Add",
                }},
            ],
        }
        self.template = {
            "Resources": {
                "Role": {
                    "Type": "AWS::IAM::Role",
                    "DeletionPolicy": "Retain",
                    "UpdateReplacePolicy": "Retain",
                    "Properties": {"RoleName": self.physical, "Path": "/"},
                },
            },
        }

    def test_allowed_change_and_template(self):
        manage.validate_change_set(self.change, self.stack, self.stack_id)
        manage.template_resource(self.template, self.stack)

    def test_rejects_replacement_removal_and_unknown_changes(self):
        for action, replacement in (("Modify", "True"), ("Modify", "Conditional"), ("Remove", "False"), ("Add", "False")):
            with self.subTest(action=action, replacement=replacement):
                change = copy.deepcopy(self.change)
                change["Changes"][0]["ResourceChange"].update(Action=action, Replacement=replacement)
                with self.assertRaises(ValueError):
                    manage.validate_change_set(change, self.stack, self.stack_id)
        change = copy.deepcopy(self.change)
        change["Changes"].append({"Type": "Resource", "ResourceChange": {
            "LogicalResourceId": "Other", "ResourceType": "AWS::IAM::Role", "Action": "Add",
        }})
        with self.assertRaises(ValueError):
            manage.validate_change_set(change, self.stack, self.stack_id)

    def test_rejects_wrong_stack_and_unavailable_change_sets(self):
        for key, value in (("StackId", "other"), ("StackName", "other"),
                           ("Status", "FAILED"), ("ExecutionStatus", "OBSOLETE")):
            with self.subTest(key=key):
                change = copy.deepcopy(self.change)
                change[key] = value
                with self.assertRaises(ValueError):
                    manage.validate_change_set(change, self.stack, self.stack_id)

    def test_rejects_identity_retention_and_resource_changes(self):
        for field, value in (("DeletionPolicy", "Delete"), ("UpdateReplacePolicy", "Delete"), ("Type", "AWS::S3::Bucket")):
            with self.subTest(field=field):
                template = copy.deepcopy(self.template)
                template["Resources"]["Role"][field] = value
                with self.assertRaises(ValueError):
                    manage.template_resource(template, self.stack)
        template = copy.deepcopy(self.template)
        template["Resources"]["Role"]["Properties"]["RoleName"] = "other"
        with self.assertRaises(ValueError):
            manage.template_resource(template, self.stack)
        template = copy.deepcopy(self.template)
        template["Resources"]["Unexpected"] = {"Type": "AWS::IAM::Role"}
        with self.assertRaises(ValueError):
            manage.template_resource(template, self.stack)

    def test_provider_identity_is_fixed(self):
        template = {"Resources": {"GithubOidcProvider": {
            "Type": "AWS::IAM::OIDCProvider",
            "DeletionPolicy": "Retain",
            "UpdateReplacePolicy": "Retain",
            "Properties": {"Url": "https://token.actions.githubusercontent.com"},
        }}}
        manage.template_resource(template, "github-oidc-provider-stack")
        template["Resources"]["GithubOidcProvider"]["Properties"]["Url"] = "https://other.example"
        with self.assertRaises(ValueError):
            manage.template_resource(template, "github-oidc-provider-stack")

    def test_all_catalog_stacks_have_explicit_protected_resources(self):
        catalog = Path(__file__).resolve().parents[1] / "github-deploy-access/live/stacks.json"
        self.assertEqual(set(manage.STACKS), {item["stackName"] for item in json.loads(catalog.read_text())})

    def test_managed_policy_requires_retention_and_no_replacement(self):
        stack = "bible-verse-cfn-execution-stack"
        role = manage.STACKS[stack]
        policy = manage.MANAGED[stack]
        template = {"Resources": {
            role[0]: {"Type": role[1], "DeletionPolicy": "Retain", "UpdateReplacePolicy": "Retain",
                      "Properties": {"RoleName": role[2]}},
            policy[0]: {"Type": policy[1], "DeletionPolicy": "Retain", "UpdateReplacePolicy": "Retain",
                        "Properties": {"ManagedPolicyName": policy[0]}},
        }}
        manage.template_resource(template, stack)
        change = {"StackId": "id", "StackName": stack, "Status": "CREATE_COMPLETE",
                  "ExecutionStatus": "AVAILABLE", "Changes": [{"Type": "Resource", "ResourceChange": {
                      "LogicalResourceId": policy[0], "ResourceType": policy[1],
                      "PhysicalResourceId": policy[2], "Action": "Modify", "Replacement": "False"}}]}
        manage.validate_change_set(change, stack, "id")
        change["Changes"][0]["ResourceChange"]["Replacement"] = "Conditional"
        with self.assertRaises(ValueError):
            manage.validate_change_set(change, stack, "id")
        del template["Resources"][policy[0]]
        with self.assertRaises(ValueError):
            manage.template_resource(template, stack)

    def test_stack_checks_fail_closed(self):
        stack_info = {"StackStatus": "UPDATE_COMPLETE", "EnableTerminationProtection": True,
                      "StackId": self.stack_id}
        resources = [{"LogicalResourceId": "Role", "ResourceType": "AWS::IAM::Role",
                      "PhysicalResourceId": self.physical}]

        def fake_aws(*args):
            operation = tuple(args[:2])
            if operation == ("sts", "get-caller-identity"):
                return {"Account": manage.ACCOUNT}
            if operation == ("cloudformation", "describe-stacks"):
                return {"Stacks": [stack_info]}
            if operation == ("cloudformation", "list-stack-resources"):
                return {"StackResourceSummaries": resources}
            if operation == ("cloudformation", "detect-stack-drift"):
                return {"StackDriftDetectionId": "drift"}
            if operation == ("cloudformation", "describe-stack-drift-detection-status"):
                return {"DetectionStatus": "DETECTION_COMPLETE", "StackDriftStatus": "IN_SYNC"}
            self.fail(f"unexpected AWS call: {operation}")

        with patch.object(manage, "aws", side_effect=fake_aws):
            self.assertEqual(manage.check_stack(self.stack), stack_info)
            stack_info["EnableTerminationProtection"] = False
            with self.assertRaises(ValueError):
                manage.check_stack(self.stack)
            stack_info["EnableTerminationProtection"] = True
            stack_info["RoleARN"] = "arn:aws:iam::123456789012:role/unreviewed"
            with self.assertRaises(ValueError):
                manage.check_stack(self.stack)
            del stack_info["RoleARN"]
            resources[0]["PhysicalResourceId"] = "wrong-role"
            with self.assertRaises(ValueError):
                manage.check_stack(self.stack)

    def test_stack_drift_blocks_update(self):
        responses = [
            {"Account": manage.ACCOUNT},
            {"Stacks": [{"StackStatus": "UPDATE_COMPLETE", "EnableTerminationProtection": True}]},
            {"StackResourceSummaries": [{"LogicalResourceId": "Role", "ResourceType": "AWS::IAM::Role",
                                          "PhysicalResourceId": self.physical}]},
            {"StackDriftDetectionId": "drift"},
            {"DetectionStatus": "DETECTION_COMPLETE", "StackDriftStatus": "DRIFTED"},
        ]
        with patch.object(manage, "aws", side_effect=responses):
            with self.assertRaisesRegex(ValueError, "DRIFTED"):
                manage.check_stack(self.stack)

    def test_change_set_noop_and_errors_are_distinguished(self):
        response = {"Status": "FAILED", "StatusReason": "The submitted information didn't contain changes."}
        with patch.object(manage, "aws", return_value=response):
            with self.assertRaises(manage.NoChanges):
                manage.wait_change_set(self.stack, "id")
        response["StatusReason"] = "Access denied"
        with patch.object(manage, "aws", return_value=response):
            with self.assertRaisesRegex(RuntimeError, "Access denied"):
                manage.wait_change_set(self.stack, "id")


if __name__ == "__main__":
    unittest.main()
