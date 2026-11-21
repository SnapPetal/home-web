#!/usr/bin/env python3
"""Verify Muse's synthesized IAM trust and permissions."""
import json
import sys
from pathlib import Path


def check(template):
    resources = template["Resources"]
    serialized = json.dumps(template)
    if "grok-mcp-readonly" in serialized or "grok-ops-admin" in serialized:
        raise ValueError("The retired Grok IAM access must not be in the template")
    users = [(key, value) for key, value in resources.items()
             if value["Type"] == "AWS::IAM::User"
             and value["Properties"].get("UserName") == "muse-readonly"]
    roles = [(key, value) for key, value in resources.items()
             if value["Type"] == "AWS::IAM::Role"
             and value["Properties"].get("RoleName") == "muse-ops-admin"]
    if len(users) != 1 or len(roles) != 1:
        raise ValueError("Expected one Muse user and administrator role")
    user_id, user = users[0]
    role_id, role = roles[0]
    props = role["Properties"]
    expected_user_arn = {"Fn::GetAtt": [user_id, "Arn"]}
    expected_role_arn = {"Fn::GetAtt": [role_id, "Arn"]}

    def managed_policy(name):
        return {"Fn::Join": ["", ["arn:", {"Ref": "AWS::Partition"},
                                  f":iam::aws:policy/{name}"]]}

    if user["Properties"].get("ManagedPolicyArns") != [managed_policy("ReadOnlyAccess")]:
        raise ValueError("Muse user must have only the ReadOnlyAccess managed policy")
    if user.get("DeletionPolicy") != "Retain" or user.get("UpdateReplacePolicy") != "Retain":
        raise ValueError("Muse user must be retained")
    if props.get("ManagedPolicyArns") != [managed_policy("AdministratorAccess")]:
        raise ValueError("Muse role must have only AdministratorAccess")
    if props.get("MaxSessionDuration") != 3600:
        raise ValueError("Muse role sessions must be limited to one hour")
    trust = props["AssumeRolePolicyDocument"]
    if trust != {"Version": "2012-10-17", "Statement": [{
        "Effect": "Allow",
        "Principal": {"AWS": expected_user_arn},
        "Action": ["sts:AssumeRole", "sts:SetSourceIdentity"],
    }]}:
        raise ValueError("Muse role trust must name only the Muse user")
    attached = [value["Properties"]["PolicyDocument"]["Statement"]
                for value in resources.values()
                if value["Type"] == "AWS::IAM::Policy"
                and {"Ref": user_id} in value["Properties"].get("Users", [])]
    if attached != [[{"Action": ["sts:AssumeRole", "sts:SetSourceIdentity"],
                       "Effect": "Allow", "Resource": expected_role_arn}]]:
        raise ValueError("Muse user must be able to assume only the Muse role")
    if any(value["Type"] == "AWS::IAM::AccessKey"
           and value["Properties"].get("UserName") == {"Ref": user_id}
           for value in resources.values()):
        raise ValueError("Muse keys must not be generated in the template")


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("usage: check_muse_access.py IAM_TEMPLATE")
    check(json.loads(Path(sys.argv[1]).read_text()))
    print("Muse IAM trust, session limit, and permissions verified")
