#!/usr/bin/env python3
"""Fail CI if the synthesized SearXNG ECR policy can expire tagged images."""
import json
from pathlib import Path
import sys


def validate_retention(template):
    repositories = [
        resource for resource in template.get("Resources", {}).values()
        if resource.get("Type") == "AWS::ECR::Repository"
        and resource.get("Properties", {}).get("RepositoryName") == "searxng"
    ]
    if len(repositories) != 1:
        raise ValueError("Expected exactly one synthesized searxng ECR repository")
    text = repositories[0]["Properties"].get("LifecyclePolicy", {}).get("LifecyclePolicyText")
    if not isinstance(text, str):
        raise ValueError("Expected a literal synthesized lifecycle policy")
    policy = json.loads(text)
    if not isinstance(policy, dict):
        raise ValueError("Expected a lifecycle policy object")
    rules = policy.get("rules")
    if set(policy) != {"rules"} or not isinstance(rules, list) or len(rules) != 1:
        raise ValueError("Expected exactly one lifecycle rule")
    rule = rules[0]
    if not isinstance(rule, dict) or set(rule) - {"rulePriority", "description", "selection", "action"}:
        raise ValueError("Unexpected lifecycle rule fields")
    if type(rule.get("rulePriority")) is not int or rule["rulePriority"] != 1:
        raise ValueError("Expected lifecycle rule priority 1")
    selection = rule.get("selection")
    expected = {"tagStatus": "untagged", "countType": "imageCountMoreThan", "countNumber": 10}
    if selection != expected or type(selection.get("countNumber")) is not int:
        raise ValueError("Expected untagged-only imageCountMoreThan 10 selection")
    if rule.get("action") != {"type": "expire"}:
        raise ValueError("Expected expire action")


def main():
    if len(sys.argv) != 2:
        raise SystemExit("Usage: validate_retention.py <synthesized-stack.template.json>")
    try:
        validate_retention(json.loads(Path(sys.argv[1]).read_text()))
    except (OSError, ValueError, TypeError, KeyError, AttributeError) as error:
        raise SystemExit(f"SearXNG retention validation failed: {error}") from error
    print("SearXNG synthesized ECR policy preserves tagged runtime images")


if __name__ == "__main__":
    main()
