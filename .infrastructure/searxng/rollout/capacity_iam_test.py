"""Exact owner-approved automatic capacity read permission contract."""
import copy
import json
import pathlib
import unittest

EXPECTED = {
    "Version": "2012-10-17",
    "Statement": [{
        "Sid": "ReadLightsailContainerMetrics",
        "Effect": "Allow",
        "Action": "lightsail:GetContainerServiceMetricData",
        "Resource": "*",
        "Condition": {"StringEquals": {"aws:RequestedRegion": "us-east-1"}},
    }],
}


def check(snapshot):
    if snapshot.get("RoleName") != "GitHubActionsHomeWebProdDeploy":
        raise ValueError("Unexpected deployment role")
    if snapshot.get("InlinePolicies", {}).get("SearxngCapacityReadCdk") != EXPECTED:
        raise ValueError("Unexpected capacity permission scope")


class CapacityIamTests(unittest.TestCase):
    def test_actual_snapshot(self):
        root = pathlib.Path(__file__).resolve().parents[2]
        check(json.loads((root / "github-deploy-access/live/GitHubActionsHomeWebProdDeploy.json").read_text()))

    def test_rejects_broader_action_region_and_wrong_role(self):
        for field, value in [("Action", "lightsail:*"), ("Resource", "arn:aws:lightsail:*")]:
            policy = copy.deepcopy(EXPECTED)
            policy["Statement"][0][field] = value
            with self.subTest(field=field), self.assertRaises(ValueError):
                check({"RoleName": "GitHubActionsHomeWebProdDeploy", "InlinePolicies": {"SearxngCapacityReadCdk": policy}})
        policy = copy.deepcopy(EXPECTED)
        policy["Statement"][0]["Condition"]["StringEquals"]["aws:RequestedRegion"] = "us-west-2"
        with self.assertRaises(ValueError):
            check({"RoleName": "GitHubActionsHomeWebProdDeploy", "InlinePolicies": {"SearxngCapacityReadCdk": policy}})
        with self.assertRaises(ValueError):
            check({"RoleName": "other", "InlinePolicies": {"SearxngCapacityReadCdk": EXPECTED}})

    def test_rejects_duplicate_or_extra_statement(self):
        policy = copy.deepcopy(EXPECTED)
        policy["Statement"].append(copy.deepcopy(policy["Statement"][0]))
        with self.assertRaises(ValueError):
            check({"RoleName": "GitHubActionsHomeWebProdDeploy", "InlinePolicies": {"SearxngCapacityReadCdk": policy}})


if __name__ == "__main__":
    unittest.main()
