import copy
import unittest

from validate_user_access import validate_user_access


def _valid_template():
    return {
        "Resources": {
            "AdminUser": {
                "Type": "AWS::IAM::User",
                "DeletionPolicy": "Retain",
                "UpdateReplacePolicy": "Retain",
                "Properties": {
                    "UserName": "thonbecker",
                    "Groups": [{"Ref": "AdminGroup"}],
                },
            },
            "ServerOperatorUser": {
                "Type": "AWS::IAM::User",
                "DeletionPolicy": "Retain",
                "UpdateReplacePolicy": "Retain",
                "Properties": {
                    "UserName": "jadenbecker",
                    "Groups": [{"Ref": "ServerOperatorGroup"}],
                },
            },
            "CliReadOnlyUser": {
                "Type": "AWS::IAM::User",
                "DeletionPolicy": "Retain",
                "UpdateReplacePolicy": "Retain",
                "Properties": {
                    "UserName": "homeweb-cli-readonly",
                    "ManagedPolicyArns": [
                        {
                            "Fn::Join": [
                                "",
                                [
                                    "arn:",
                                    {"Ref": "AWS::Partition"},
                                    ":iam::aws:policy/ReadOnlyAccess",
                                ],
                            ]
                        }
                    ],
                },
            },
            "AgentOperatorRole": {
                "Type": "AWS::IAM::Role",
                "DeletionPolicy": "Retain",
                "UpdateReplacePolicy": "Retain",
                "Properties": {
                    "RoleName": "homeweb-agent-operator",
                    "AssumeRolePolicyDocument": {
                        "Version": "2012-10-17",
                        "Statement": [
                            {
                                "Effect": "Allow",
                                "Action": ["sts:AssumeRole", "sts:TagSession"],
                                "Principal": {
                                    "AWS": {"Fn::GetAtt": ["CliReadOnlyUser", "Arn"]}
                                },
                            }
                        ],
                    },
                    "ManagedPolicyArns": [
                        {
                            "Fn::Join": [
                                "",
                                [
                                    "arn:",
                                    {"Ref": "AWS::Partition"},
                                    ":iam::aws:policy/PowerUserAccess",
                                ],
                            ]
                        }
                    ],
                },
            },
            "AdminGroup": {
                "Type": "AWS::IAM::Group",
                "Properties": {
                    "GroupName": "homeweb-admins",
                    "ManagedPolicyArns": [
                        {
                            "Fn::Join": [
                                "",
                                [
                                    "arn:",
                                    {"Ref": "AWS::Partition"},
                                    ":iam::aws:policy/AdministratorAccess",
                                ],
                            ]
                        },
                        {"Ref": "EnforceMfaPolicy"},
                    ],
                },
            },
            "ServerOperatorGroup": {
                "Type": "AWS::IAM::Group",
                "Properties": {
                    "GroupName": "homeweb-server-operators",
                    "ManagedPolicyArns": [
                        {"Ref": "ServerOperatorPolicy"},
                        {"Ref": "EnforceMfaPolicy"},
                    ],
                },
            },
            "EnforceMfaPolicy": {
                "Type": "AWS::IAM::ManagedPolicy",
                "Properties": {
                    "ManagedPolicyName": "homeweb-enforce-mfa-policy",
                    "PolicyDocument": {
                        "Version": "2012-10-17",
                        "Statement": [
                            {
                                "Effect": "Allow",
                                "Action": ["iam:ChangePassword"],
                                "Resource": "arn:aws:iam::664759038511:user/${aws:username}",
                            },
                            {
                                "Effect": "Deny",
                                "NotAction": [
                                    "iam:ChangePassword",
                                    "iam:CreateVirtualMFADevice",
                                    "iam:EnableMFADevice",
                                    "iam:ListMFADevices",
                                    "iam:ListVirtualMFADevices",
                                    "iam:ResyncMFADevice",
                                ],
                                "Resource": "*",
                                "Condition": {
                                    "BoolIfExists": {
                                        "aws:MultiFactorAuthPresent": "false"
                                    }
                                },
                            },
                        ],
                    },
                },
            },
            "ServerOperatorPolicy": {
                "Type": "AWS::IAM::ManagedPolicy",
                "Properties": {
                    "ManagedPolicyName": "homeweb-server-operator-policy",
                    "PolicyDocument": {
                        "Version": "2012-10-17",
                        "Statement": [
                            {
                                "Effect": "Allow",
                                "Action": "ssm:SendCommand",
                                "Resource": "arn:aws:ssm:us-east-1:664759038511:managed-instance/*",
                                "Condition": {
                                    "StringEquals": {
                                        "ssm:resourceTag/Name": [
                                            "personal-web",
                                            "vaultwarden",
                                            "mailcow",
                                            "homeassistant",
                                            "n8n",
                                        ],
                                        "ssm:resourceTag/HomewebSsmHost": "yes",
                                    }
                                },
                            },
                            {
                                "Effect": "Deny",
                                "Action": [
                                    "lightsail:DeleteInstance",
                                    "lightsail:DeleteRelationalDatabase",
                                    "lightsail:DeleteRelationalDatabaseSnapshot",
                                    "lightsail:DeleteContainerService",
                                    "lightsail:DeleteDisk",
                                    "lightsail:DeleteStaticIp",
                                    "lightsail:ReleaseStaticIp",
                                    "ssm:StartSession",
                                    "ssm:ResumeSession",
                                    "ssm:TerminateSession",
                                    "ssm:UpdateServiceSetting",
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
                                ],
                                "Resource": "*",
                            },
                        ],
                    },
                },
            },
            "CliAssumeAgentRolePolicy": {
                "Type": "AWS::IAM::ManagedPolicy",
                "Properties": {
                    "ManagedPolicyName": "homeweb-cli-assume-agent-role-policy",
                    "Users": [{"Ref": "CliReadOnlyUser"}],
                    "PolicyDocument": {
                        "Version": "2012-10-17",
                        "Statement": [
                            {
                                "Effect": "Allow",
                                "Action": ["sts:AssumeRole", "sts:TagSession"],
                                "Resource": {
                                    "Fn::GetAtt": ["AgentOperatorRole", "Arn"]
                                },
                            }
                        ],
                    },
                },
            },
        }
    }


class UserAccessValidationTests(unittest.TestCase):
    def test_valid_template_passes(self):
        validate_user_access(_valid_template())

    def test_rejects_access_key_in_template(self):
        template = _valid_template()
        template["Resources"]["BadKey"] = {"Type": "AWS::IAM::AccessKey"}
        with self.assertRaisesRegex(ValueError, "AccessKey"):
            validate_user_access(template)

    def test_rejects_missing_mfa_bool_if_exists(self):
        template = _valid_template()
        deny = template["Resources"]["EnforceMfaPolicy"]["Properties"][
            "PolicyDocument"
        ]["Statement"][1]
        deny["Condition"] = {"Bool": {"aws:MultiFactorAuthPresent": "false"}}
        with self.assertRaisesRegex(ValueError, "BoolIfExists"):
            validate_user_access(template)

    def test_rejects_missing_lightsail_delete_deny(self):
        template = _valid_template()
        deny = template["Resources"]["ServerOperatorPolicy"]["Properties"][
            "PolicyDocument"
        ]["Statement"][1]
        deny["Action"] = [a for a in deny["Action"] if a != "lightsail:DeleteInstance"]
        with self.assertRaisesRegex(ValueError, "Lightsail deletion"):
            validate_user_access(template)

    def test_rejects_unrestricted_agent_role_trust(self):
        template = _valid_template()
        trust = template["Resources"]["AgentOperatorRole"]["Properties"][
            "AssumeRolePolicyDocument"
        ]["Statement"][0]
        trust["Principal"] = {"AWS": "*"}
        with self.assertRaisesRegex(ValueError, "homeweb-cli-readonly"):
            validate_user_access(template)

    def test_rejects_admin_on_agent_role(self):
        template = copy.deepcopy(_valid_template())
        template["Resources"]["AgentOperatorRole"]["Properties"][
            "ManagedPolicyArns"
        ] = ["arn:aws:iam::aws:policy/AdministratorAccess"]
        with self.assertRaisesRegex(ValueError, "PowerUserAccess"):
            validate_user_access(template)


if __name__ == "__main__":
    unittest.main()
