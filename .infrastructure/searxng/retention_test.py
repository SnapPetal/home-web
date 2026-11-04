"""Synthetic fixtures only: no AWS calls, credentials or real image inventory."""
import copy
import json
import unittest

from validate_retention import validate_retention


def policy():
    return {"rules": [{"rulePriority": 1, "description": "Preserve tagged images",
        "selection": {"tagStatus": "untagged", "countType": "imageCountMoreThan", "countNumber": 10},
        "action": {"type": "expire"}}]}


def template(value=None):
    return {"Resources": {"Repository": {"Type": "AWS::ECR::Repository", "Properties": {
        "RepositoryName": "searxng", "LifecyclePolicy": {
            "LifecyclePolicyText": json.dumps(policy() if value is None else value)}}}}}


def expiration_candidates(images):
    # Single-rule model, not an emulator for manifest-list/reference-artifact rules.
    return sorted((i for i in images if not i["tags"]), key=lambda i: i["pushed"], reverse=True)[10:]


class RetentionTests(unittest.TestCase):
    def test_accepts_synthesized_policy(self):
        validate_retention(template())

    def test_rejects_tagged_or_any_policy(self):
        for status in ("any", "tagged"):
            with self.subTest(status=status):
                p = policy()
                p["rules"][0]["selection"]["tagStatus"] = status
                with self.assertRaises(ValueError):
                    validate_retention(template(p))

    def test_rejects_changed_count_age_or_prefix(self):
        for change in ({"countNumber": 11}, {"countNumber": True},
                       {"countType": "sinceImagePushed", "countUnit": "days"},
                       {"tagPrefixList": ["runtime-"]}):
            with self.subTest(change=change):
                p = policy()
                p["rules"][0]["selection"].update(change)
                with self.assertRaises(ValueError):
                    validate_retention(template(p))

    def test_rejects_extra_rules_or_changed_action(self):
        p = policy()
        p["rules"].append(copy.deepcopy(p["rules"][0]))
        with self.assertRaises(ValueError):
            validate_retention(template(p))
        p = policy()
        p["rules"][0]["action"] = {"type": "transition"}
        with self.assertRaises(ValueError):
            validate_retention(template(p))

    def test_rejects_missing_or_duplicate_repository(self):
        with self.assertRaises(ValueError):
            validate_retention({"Resources": {}})
        t = template()
        t["Resources"]["Duplicate"] = copy.deepcopy(t["Resources"]["Repository"])
        with self.assertRaises(ValueError):
            validate_retention(t)

    def test_rejects_missing_or_unresolved_policy(self):
        for value in (None, {"Fn::Join": ["", []]}, "{}"):
            t = template()
            t["Resources"]["Repository"]["Properties"]["LifecyclePolicy"]["LifecyclePolicyText"] = value
            with self.assertRaises(ValueError):
                validate_retention(t)

    def test_failed_build_churn_preserves_tagged_active_and_rollback(self):
        protected = [{"tags": [f"{component}-{role}"], "pushed": 0}
                     for component in ("searxng", "cloudflared", "valkey")
                     for role in ("active", "pending", "rollback")]
        builds = [{"tags": [f"failed-{i}"], "pushed": i + 1} for i in range(1000)]
        self.assertEqual(expiration_candidates(protected + builds), [])

    def test_only_untagged_overflow_expires(self):
        images = [{"tags": [], "pushed": i} for i in range(12)]
        protected = {"tags": ["rollback"], "pushed": -1}
        self.assertEqual(expiration_candidates(images + [protected]), images[1::-1])
        images[0]["tags"] = ["preserved-runtime"]
        self.assertEqual(expiration_candidates(images + [protected]), [images[1]])


if __name__ == "__main__":
    unittest.main()
