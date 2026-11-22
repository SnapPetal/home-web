#!/usr/bin/env python3
"""Remove only the retired MCP statements from the live HomeWeb deploy role."""
import argparse
import hashlib
import json
import os
import subprocess
import time
from pathlib import Path

ACCOUNT = "664759038511"
ROLE = "GitHubActionsHomeWebProdDeploy"
POLICY = "GithubDeployRoleDefaultPolicyE8F540D1"
EXPECTED = {
    "PushMailcowMcpImage": {
        "Action": [
            "ecr:BatchCheckLayerAvailability", "ecr:CompleteLayerUpload",
            "ecr:InitiateLayerUpload", "ecr:UploadLayerPart", "ecr:PutImage",
            "ecr:DescribeRepositories", "ecr:DescribeImages",
            "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer",
        ],
        "Resource": [
            f"arn:aws:ecr:us-east-1:{ACCOUNT}:repository/mailcow-mcp",
            f"arn:aws:ecr:us-east-1:{ACCOUNT}:repository/opencloud-mcp",
        ],
    },
    "PublishMailcowMcpImageSecret": {
        "Action": ["secretsmanager:DescribeSecret", "secretsmanager:PutSecretValue"],
        "Resource": [
            f"arn:aws:secretsmanager:us-east-1:{ACCOUNT}:secret:mailcow/mcp-image-*",
            f"arn:aws:secretsmanager:us-east-1:{ACCOUNT}:secret:opencloud/mcp-image-*",
        ],
    },
}


def aws(*args):
    result = subprocess.run(
        ["aws", *args, "--output", "json"], check=True, text=True, capture_output=True
    )
    return json.loads(result.stdout) if result.stdout.strip() else None


def digest(document):
    return hashlib.sha256(
        json.dumps(document, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()


def strip_retired(document):
    statements = document["Statement"]
    if not isinstance(statements, list):
        raise ValueError("Expected a list of IAM statements")
    found = {}
    kept = []
    for statement in statements:
        sid = statement.get("Sid")
        if sid not in EXPECTED:
            kept.append(statement)
            continue
        if sid in found:
            raise ValueError(f"Duplicate retired statement: {sid}")
        expected = EXPECTED[sid]
        if (set(statement) != {"Sid", "Effect", "Action", "Resource"}
                or statement["Effect"] != "Allow"
                or sorted(statement["Action"]) != sorted(expected["Action"])
                or sorted(statement["Resource"]) != sorted(expected["Resource"])):
            raise ValueError(f"Unexpected retired statement: {sid}")
        found[sid] = True
    if set(found) != set(EXPECTED):
        raise ValueError("Expected exactly both retired MCP statements")
    return {**document, "Statement": kept}


def read_policy():
    return aws("iam", "get-role-policy", "--role-name", ROLE,
               "--policy-name", POLICY)["PolicyDocument"]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--expected-sha256")
    parser.add_argument("--backup", type=Path)
    args = parser.parse_args()
    if ((args.apply and not (args.expected_sha256 and args.backup))
            or (not args.apply and (args.expected_sha256 or args.backup))):
        parser.error("--apply requires --expected-sha256 and --backup, and vice versa")
    if aws("sts", "get-caller-identity")["Account"] != ACCOUNT:
        raise RuntimeError("Wrong AWS account")
    document = read_policy()
    updated = strip_retired(document)
    current_hash = digest(document)
    print(f"Current policy SHA256: {current_hash}")
    print("Only the two retired MCP statements will be removed.")
    if not args.apply:
        return
    if current_hash != args.expected_sha256 or digest(read_policy()) != current_hash:
        raise RuntimeError("Policy changed since review; refusing to write")
    fd = os.open(args.backup, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    with os.fdopen(fd, "w") as backup:
        json.dump(document, backup, indent=2)
        backup.write("\n")
    aws("iam", "put-role-policy", "--role-name", ROLE, "--policy-name", POLICY,
        "--policy-document", json.dumps(updated))
    for _ in range(10):
        if digest(read_policy()) == digest(updated):
            print("Verified: retired statements removed; all other statements preserved.")
            return
        time.sleep(2)
    raise RuntimeError(f"Policy write not verified; inspect live policy and backup {args.backup}")


if __name__ == "__main__":
    main()
