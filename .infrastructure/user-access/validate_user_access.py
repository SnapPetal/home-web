#!/usr/bin/env python3
"""Fail CI if the synthesized user-access-stack drifts from its IAM guardrails."""
import json
from pathlib import Path
import sys

AWS_MANAGED_POLICY_MAX_CHARS = 6144
EXPECTED_SSM_HOSTS = ["personal-web", "vaultwarden", "mailcow", "homeassistant", "n8n"]
REQUIRED_LIGHTSAIL_DENIES = {
    "lightsail:DeleteInstance",
    "lightsail:DeleteRelationalDatabase",
    "lightsail:DeleteRelationalDatabaseSnapshot",
    "lightsail:DeleteContainerService",
    "lightsail:DeleteDisk",
    "lightsail:DeleteStaticIp",
    "lightsail:ReleaseStaticIp",
}
REQUIRED_SSM_DENIES = {
    "ssm:StartSession",
    "ssm:ResumeSession",
    "ssm:TerminateSession",
    "ssm:UpdateServiceSetting",
}
REQUIRED_IAM_DENIES = {
    "iam:AttachUserPolicy",
    "iam:AttachGroupPolicy",
    "iam:AttachRolePolicy",
    "iam:PutUserPolicy",
    "iam:PutGroupPolicy",
    "iam:PutRolePolicy",
    "iam:CreateAccessKey",
    "iam:CreatePolicy",
    "iam:CreatePolicyVersion",
    "iam:PassRole",
    "organizations:*",
    "account:*",
}
REQUIRED_MFA_NOT_ACTIONS = {
    "iam:ChangePassword",
    "iam:CreateVirtualMFADevice",
    "iam:EnableMFADevice",
    "iam:ListMFADevices",
    "iam:ListVirtualMFADevices",
    "iam:ResyncMFADevice",
}


def _as_list(value):
    if value is None:
        return []
    return value if isinstance(value, list) else [value]


def _find_unique(resources, resource_type, name_key, expected_name):
    matches = [
        (logical_id, resource)
        for logical_id, resource in resources.items()
        if resource.get("Type") == resource_type
        and resource.get("Properties", {}).get(name_key) == expected_name
    ]
    if len(matches) != 1:
        raise ValueError(
            f"Expected exactly one {resource_type} with {name_key}={expected_name!r}, found {len(matches)}"
        )
    return matches[0]


def _assert_retained(logical_id, resource):
    if resource.get("DeletionPolicy") != "Retain":
        raise ValueError(f"{logical_id} must have DeletionPolicy=Retain")
    if resource.get("UpdateReplacePolicy") != "Retain":
        raise ValueError(f"{logical_id} must have UpdateReplacePolicy=Retain")


def _aws_managed_policy_names(managed_policy_arns):
    names = set()
    for entry in _as_list(managed_policy_arns):
        if isinstance(entry, str) and ":policy/" in entry:
            names.add(entry.split(":policy/", 1)[1])
        elif isinstance(entry, dict) and "Fn::Join" in entry:
            parts = entry["Fn::Join"][1]
            joined = "".join(str(p) for p in parts if isinstance(p, str))
            if ":policy/" in joined:
                names.add(joined.split(":policy/", 1)[1])
    return names


def _ref_targets(items):
    return {
        item["Ref"]
        for item in _as_list(items)
        if isinstance(item, dict) and set(item) == {"Ref"}
    }


def _statements(policy_resource):
    doc = policy_resource.get("Properties", {}).get("PolicyDocument", {})
    compact = json.dumps(doc, separators=(",", ":"))
    if len(compact) > AWS_MANAGED_POLICY_MAX_CHARS:
        raise ValueError(
            f"Policy document exceeds AWS {AWS_MANAGED_POLICY_MAX_CHARS}-char limit ({len(compact)})"
        )
    return _as_list(doc.get("Statement"))


def validate_user_access(template):
    resources = template.get("Resources", {})
    if not isinstance(resources, dict):
        raise ValueError("Template has no Resources object")

    # 1. No credentials in CloudFormation.
    for logical_id, resource in resources.items():
        if resource.get("Type") == "AWS::IAM::AccessKey":
            raise ValueError(f"Unexpected IAM AccessKey in template: {logical_id}")
        if resource.get("Type") == "AWS::IAM::User":
            if "LoginProfile" in resource.get("Properties", {}):
                raise ValueError(f"User {logical_id} must not define LoginProfile in template")

    # 2. Required users and role exist and are retained.
    admin_user_id, admin_user = _find_unique(resources, "AWS::IAM::User", "UserName", "thonbecker")
    jaden_user_id, jaden_user = _find_unique(resources, "AWS::IAM::User", "UserName", "jadenbecker")
    cli_user_id, cli_user = _find_unique(
        resources, "AWS::IAM::User", "UserName", "homeweb-cli-readonly"
    )
    agent_role_id, agent_role = _find_unique(
        resources, "AWS::IAM::Role", "RoleName", "homeweb-agent-operator"
    )
    for logical_id, resource in (
        (admin_user_id, admin_user),
        (jaden_user_id, jaden_user),
        (cli_user_id, cli_user),
        (agent_role_id, agent_role),
    ):
        _assert_retained(logical_id, resource)

    # 3. Groups and managed policies exist.
    admin_group_id, admin_group = _find_unique(
        resources, "AWS::IAM::Group", "GroupName", "homeweb-admins"
    )
    ops_group_id, ops_group = _find_unique(
        resources, "AWS::IAM::Group", "GroupName", "homeweb-server-operators"
    )
    mfa_policy_id, mfa_policy = _find_unique(
        resources, "AWS::IAM::ManagedPolicy", "ManagedPolicyName", "homeweb-enforce-mfa-policy"
    )
    ops_policy_id, ops_policy = _find_unique(
        resources,
        "AWS::IAM::ManagedPolicy",
        "ManagedPolicyName",
        "homeweb-server-operator-policy",
    )
    assume_policy_id, assume_policy = _find_unique(
        resources,
        "AWS::IAM::ManagedPolicy",
        "ManagedPolicyName",
        "homeweb-cli-assume-agent-role-policy",
    )

    # 4. Admin group & user wiring.
    if admin_group_id not in _ref_targets(admin_user["Properties"].get("Groups")):
        raise ValueError("thonbecker must belong to homeweb-admins")
    admin_aws_policies = _aws_managed_policy_names(
        admin_group["Properties"].get("ManagedPolicyArns")
    )
    if "AdministratorAccess" not in admin_aws_policies:
        raise ValueError("homeweb-admins must attach AdministratorAccess")
    if mfa_policy_id not in _ref_targets(admin_group["Properties"].get("ManagedPolicyArns")):
        raise ValueError("homeweb-admins must attach homeweb-enforce-mfa-policy")

    # 5. Server operator group & user wiring.
    if ops_group_id not in _ref_targets(jaden_user["Properties"].get("Groups")):
        raise ValueError("jadenbecker must belong to homeweb-server-operators")
    ops_aws_policies = _aws_managed_policy_names(
        ops_group["Properties"].get("ManagedPolicyArns")
    )
    if ops_aws_policies & {"AdministratorAccess", "PowerUserAccess"}:
        raise ValueError("homeweb-server-operators must not attach admin or PowerUser policies")
    ops_policy_refs = _ref_targets(ops_group["Properties"].get("ManagedPolicyArns"))
    if ops_policy_id not in ops_policy_refs or mfa_policy_id not in ops_policy_refs:
        raise ValueError(
            "homeweb-server-operators must attach both server-operator and enforce-mfa policies"
        )

    # 6. Validate enforce-mfa policy.
    mfa_statements = _statements(mfa_policy)
    deny_mfa = [s for s in mfa_statements if s.get("Effect") == "Deny"]
    if len(deny_mfa) != 1:
        raise ValueError("homeweb-enforce-mfa-policy must have exactly one Deny statement")
    bool_if_exists = deny_mfa[0].get("Condition", {}).get("BoolIfExists", {})
    if bool_if_exists.get("aws:MultiFactorAuthPresent") not in ("false", False):
        raise ValueError(
            "MFA Deny statement must use BoolIfExists aws:MultiFactorAuthPresent=false"
        )
    not_actions = set(_as_list(deny_mfa[0].get("NotAction")))
    missing_not_actions = REQUIRED_MFA_NOT_ACTIONS - not_actions
    if missing_not_actions:
        raise ValueError(
            f"MFA Deny NotAction missing required self-service actions: {sorted(missing_not_actions)}"
        )
    mfa_doc_text = json.dumps(mfa_policy["Properties"]["PolicyDocument"])
    if ":user/${aws:username}" not in mfa_doc_text:
        raise ValueError(
            "homeweb-enforce-mfa-policy must scope self-service actions with ${aws:username}"
        )

    # 7. Validate server-operator policy.
    ops_statements = _statements(ops_policy)
    allowed_actions = set()
    denied_actions = set()
    has_scoped_ssm_hosts = False
    for stmt in ops_statements:
        actions = set(_as_list(stmt.get("Action")))
        if stmt.get("Effect") == "Allow":
            allowed_actions |= actions
            if "ssm:SendCommand" in actions and any(
                isinstance(r, str) and ":managed-instance/*" in r
                for r in _as_list(stmt.get("Resource"))
            ):
                eq = stmt.get("Condition", {}).get("StringEquals", {})
                if (
                    eq.get("ssm:resourceTag/HomewebSsmHost") == "yes"
                    and eq.get("ssm:resourceTag/Name") == EXPECTED_SSM_HOSTS
                ):
                    has_scoped_ssm_hosts = True
        elif stmt.get("Effect") == "Deny":
            denied_actions |= actions

    if not has_scoped_ssm_hosts:
        raise ValueError(
            "homeweb-server-operator-policy must scope ssm:SendCommand to tagged HomeWeb hosts"
        )
    if "secretsmanager:GetSecretValue" in allowed_actions:
        raise ValueError(
            "homeweb-server-operator-policy must not allow secretsmanager:GetSecretValue"
        )
    for label, required in (
        ("Lightsail deletion", REQUIRED_LIGHTSAIL_DENIES),
        ("SSM Session Manager", REQUIRED_SSM_DENIES),
        ("IAM/Org admin", REQUIRED_IAM_DENIES),
    ):
        missing = required - denied_actions
        if missing:
            raise ValueError(f"Server operator policy missing {label} denies: {sorted(missing)}")

    # 8. Validate CLI readonly user and assumable agent role.
    cli_aws_policies = _aws_managed_policy_names(
        cli_user["Properties"].get("ManagedPolicyArns")
    )
    if "ReadOnlyAccess" not in cli_aws_policies:
        raise ValueError("homeweb-cli-readonly must attach ReadOnlyAccess")
    if cli_aws_policies & {"AdministratorAccess", "PowerUserAccess"}:
        raise ValueError("homeweb-cli-readonly must not attach admin or PowerUser directly")
    if mfa_policy_id in _ref_targets(cli_user["Properties"].get("ManagedPolicyArns")):
        raise ValueError("homeweb-cli-readonly must not enforce MFA")

    if cli_user_id not in _ref_targets(assume_policy["Properties"].get("Users")):
        raise ValueError("homeweb-cli-assume-agent-role-policy must attach to homeweb-cli-readonly")
    assume_statements = _statements(assume_policy)
    if len(assume_statements) != 1:
        raise ValueError("homeweb-cli-assume-agent-role-policy must have one statement")
    assume_stmt = assume_statements[0]
    if assume_stmt.get("Effect") != "Allow":
        raise ValueError("Assume role statement must be Allow")
    if "sts:AssumeRole" not in set(_as_list(assume_stmt.get("Action"))):
        raise ValueError("Assume role policy must allow sts:AssumeRole")
    if assume_stmt.get("Resource") != {"Fn::GetAtt": [agent_role_id, "Arn"]}:
        raise ValueError("Assume role policy must scope Resource strictly to homeweb-agent-operator")

    role_aws_policies = _aws_managed_policy_names(
        agent_role["Properties"].get("ManagedPolicyArns")
    )
    if role_aws_policies != {"PowerUserAccess"}:
        raise ValueError(
            f"homeweb-agent-operator must attach PowerUserAccess only, got {sorted(role_aws_policies)}"
        )
    trust_statements = _as_list(
        agent_role["Properties"].get("AssumeRolePolicyDocument", {}).get("Statement")
    )
    if len(trust_statements) != 1:
        raise ValueError("homeweb-agent-operator must have exactly one trust statement")
    trust_principal = trust_statements[0].get("Principal", {}).get("AWS")
    if trust_principal != {"Fn::GetAtt": [cli_user_id, "Arn"]}:
        raise ValueError("homeweb-agent-operator must trust only homeweb-cli-readonly")
    if "Condition" in trust_statements[0]:
        raise ValueError("homeweb-agent-operator trust must not require MFA condition")
    if not assume_policy_id:
        raise ValueError("Missing assume policy")


def main():
    if len(sys.argv) != 2:
        raise SystemExit("Usage: validate_user_access.py <synthesized-stack.template.json>")
    try:
        validate_user_access(json.loads(Path(sys.argv[1]).read_text()))
    except (OSError, ValueError, TypeError, KeyError, AttributeError) as error:
        raise SystemExit(f"User access validation failed: {error}") from error
    print("User access synthesized IAM policies satisfy all guardrails")


if __name__ == "__main__":
    main()
