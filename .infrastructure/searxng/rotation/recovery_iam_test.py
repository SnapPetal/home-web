"""Keep owner-approved recovery reads within their exact reviewed scope."""
import copy
import json
import pathlib
import unittest

EXPECTED = {
    "Version": "2012-10-17",
    "Statement": [
        {
            "Sid": "ReadLightsailContainerDeploymentHistory",
            "Effect": "Allow",
            "Action": "lightsail:GetContainerServiceDeployments",
            "Resource": "*",
            "Condition": {"StringEquals": {"aws:RequestedRegion": "us-east-1"}},
        },
        {
            "Sid": "ReadOnlySearxngImages",
            "Effect": "Allow",
            "Action": ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"],
            "Resource": "arn:aws:ecr:us-east-1:664759038511:repository/searxng",
        },
    ],
}


def check(snapshot):
    if snapshot.get("RoleName") != "GitHubActionsHomeWebProdDeploy":
        raise ValueError("Unexpected deployment role")
    if snapshot.get("InlinePolicies", {}).get("SearxngRecoveryReadCdk") != EXPECTED:
        raise ValueError("Recovery read policy exceeds the reviewed contract")


class RecoveryIamTests(unittest.TestCase):
    def test_actual_snapshot(self):
        root = pathlib.Path(__file__).resolve().parents[2]
        check(json.loads((root / "github-deploy-access/live/GitHubActionsHomeWebProdDeploy.json").read_text()))

    def test_rejects_broader_action_region_repository_and_wrong_role(self):
        for index, field, value in [
            (0, "Action", "lightsail:*"),
            (0, "Condition", {"StringEquals": {"aws:RequestedRegion": "us-west-2"}}),
            (1, "Resource", "*"),
            (1, "Action", ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:PutImage"]),
        ]:
            policy = copy.deepcopy(EXPECTED)
            policy["Statement"][index][field] = value
            with self.subTest(field=field), self.assertRaises(ValueError):
                check({"RoleName": "GitHubActionsHomeWebProdDeploy", "InlinePolicies": {"SearxngRecoveryReadCdk": policy}})
        with self.assertRaises(ValueError):
            check({"RoleName": "other", "InlinePolicies": {"SearxngRecoveryReadCdk": EXPECTED}})

    def test_rejects_duplicate_or_extra_statement(self):
        policy = copy.deepcopy(EXPECTED)
        policy["Statement"].append(copy.deepcopy(policy["Statement"][0]))
        with self.assertRaises(ValueError):
            check({"RoleName": "GitHubActionsHomeWebProdDeploy", "InlinePolicies": {"SearxngRecoveryReadCdk": policy}})


if __name__ == "__main__":
    unittest.main()
