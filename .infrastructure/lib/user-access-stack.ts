import {
  CfnOutput,
  Duration,
  RemovalPolicy,
  Stack,
  type StackProps,
} from "aws-cdk-lib";
import { Construct } from "constructs";
import * as iam from "aws-cdk-lib/aws-iam";
import { CONFIG } from "./config";

/** CloudFormation stack name. The deploy workflow passes this name. */
export const USER_ACCESS_STACK_NAME = "user-access-stack";

/**
 * Human and CLI IAM identities for account 664759038511:
 *
 * - `thonbecker`: AdministratorAccess with MFA enforced.
 * - `jadenbecker`: Lightsail + SSM Run Command server management for HomeWeb
 *   servers and read-only status/observability, with MFA enforced and explicit
 *   denies on destructive Lightsail deletions, SSM Session Manager, and IAM
 *   administration.
 * - `homeweb-cli-readonly`: ReadOnlyAccess CLI user (no MFA requirement) that
 *   can assume `homeweb-agent-operator` (PowerUserAccess) for agentic tasks.
 *
 * Console passwords, MFA devices, and CLI access keys are created out-of-band
 * in the AWS Console so credentials never enter CloudFormation or git.
 */
export class UserAccessStack extends Stack {
  public readonly adminUser: iam.User;
  public readonly serverOperatorUser: iam.User;
  public readonly cliReadOnlyUser: iam.User;
  public readonly agentOperatorRole: iam.Role;

  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, {
      ...props,
      terminationProtection: true,
      description:
        "Human IAM users (thonbecker admin, jadenbecker server operator) with MFA enforcement, plus CLI readonly user and assumable agent operator role.",
    });

    const access = CONFIG.userAccess;
    const ownUserArn = `arn:aws:iam::${CONFIG.account}:user/\${aws:username}`;
    const mfaDevicesArn = `arn:aws:iam::${CONFIG.account}:mfa/*`;

    // Shared MFA enforcement and self-service credential management policy
    // for human console users. Uses BoolIfExists so both console sessions
    // without MFA and raw long-term access keys are blocked until MFA is
    // authenticated.
    const enforceMfaPolicy = new iam.ManagedPolicy(this, "EnforceMfaPolicy", {
      managedPolicyName: access.enforceMfaPolicyName,
      description:
        "Requires MFA for all actions except self-service password change and MFA enrollment/resync.",
      statements: [
        new iam.PolicyStatement({
          sid: "AllowViewAccountInfo",
          effect: iam.Effect.ALLOW,
          actions: [
            "iam:GetAccountPasswordPolicy",
            "iam:GetAccountSummary",
            "iam:ListUsers",
            "iam:ListVirtualMFADevices",
            "sts:GetCallerIdentity",
          ],
          resources: ["*"],
        }),
        new iam.PolicyStatement({
          sid: "AllowSelfServicePasswordAndMfaEnrollment",
          effect: iam.Effect.ALLOW,
          actions: [
            "iam:ChangePassword",
            "iam:EnableMFADevice",
            "iam:GetLoginProfile",
            "iam:GetMFADevice",
            "iam:GetUser",
            "iam:ListMFADevices",
            "iam:ResyncMFADevice",
          ],
          resources: [ownUserArn],
        }),
        new iam.PolicyStatement({
          sid: "AllowCreateOwnVirtualMfaDevice",
          effect: iam.Effect.ALLOW,
          actions: ["iam:CreateVirtualMFADevice"],
          resources: [mfaDevicesArn],
        }),
        new iam.PolicyStatement({
          sid: "AllowDeactivateOwnMfaWithMfa",
          effect: iam.Effect.ALLOW,
          actions: ["iam:DeactivateMFADevice"],
          resources: [ownUserArn],
          conditions: {
            Bool: {
              "aws:MultiFactorAuthPresent": "true",
            },
          },
        }),
        new iam.PolicyStatement({
          sid: "DenyAllExceptListedIfNoMfa",
          effect: iam.Effect.DENY,
          notActions: [
            "iam:ChangePassword",
            "iam:CreateVirtualMFADevice",
            "iam:EnableMFADevice",
            "iam:GetAccountPasswordPolicy",
            "iam:GetAccountSummary",
            "iam:GetLoginProfile",
            "iam:GetMFADevice",
            "iam:GetUser",
            "iam:ListMFADevices",
            "iam:ListUsers",
            "iam:ListVirtualMFADevices",
            "iam:ResyncMFADevice",
            "sts:GetCallerIdentity",
          ],
          resources: ["*"],
          conditions: {
            BoolIfExists: {
              "aws:MultiFactorAuthPresent": "false",
            },
          },
        }),
      ],
    });

    // Server operator policy for jadenbecker: manage Lightsail servers and
    // run SSM commands on the tagged HomeWeb hybrid nodes, with read-only
    // observability and explicit denies on destructive deletions and IAM.
    const serverOperatorPolicy = new iam.ManagedPolicy(
      this,
      "ServerOperatorPolicy",
      {
        managedPolicyName: access.serverOperatorPolicyName,
        description:
          "Lightsail and SSM Run Command server management plus read-only observability for HomeWeb servers; denies resource deletions, Session Manager, and IAM admin.",
        statements: [
          new iam.PolicyStatement({
            sid: "ManageLightsailServers",
            effect: iam.Effect.ALLOW,
            actions: ["lightsail:*"],
            resources: ["*"],
          }),
          new iam.PolicyStatement({
            sid: "SendSsmCommandDocuments",
            effect: iam.Effect.ALLOW,
            actions: ["ssm:SendCommand"],
            resources: [
              `arn:aws:ssm:${CONFIG.region}::document/AWS-RunShellScript`,
              `arn:aws:ssm:${CONFIG.region}:${CONFIG.account}:document/Homeweb-*`,
            ],
          }),
          new iam.PolicyStatement({
            sid: "SendSsmCommandToHomewebHosts",
            effect: iam.Effect.ALLOW,
            actions: ["ssm:SendCommand"],
            resources: [
              `arn:aws:ssm:${CONFIG.region}:${CONFIG.account}:managed-instance/*`,
            ],
            conditions: {
              StringEquals: {
                [`ssm:resourceTag/${CONFIG.ssm.nameTagKey}`]: [
                  ...CONFIG.ssm.hosts,
                ],
                [`ssm:resourceTag/${CONFIG.ssm.markerTagKey}`]:
                  CONFIG.ssm.markerTagValue,
              },
            },
          }),
          new iam.PolicyStatement({
            sid: "ObserveSsmCommandsAndMaintenance",
            effect: iam.Effect.ALLOW,
            actions: [
              "ssm:CancelCommand",
              "ssm:DescribeDocument",
              "ssm:DescribeDocumentParameters",
              "ssm:DescribeInstanceInformation",
              "ssm:DescribeMaintenanceWindowExecutions",
              "ssm:DescribeMaintenanceWindowExecutionTaskInvocations",
              "ssm:DescribeMaintenanceWindowExecutionTasks",
              "ssm:DescribeMaintenanceWindows",
              "ssm:DescribeMaintenanceWindowTargets",
              "ssm:DescribeMaintenanceWindowTasks",
              "ssm:GetCommandInvocation",
              "ssm:GetDocument",
              "ssm:ListCommandInvocations",
              "ssm:ListCommands",
              "ssm:ListDocuments",
              "ssm:ListTagsForResource",
            ],
            resources: ["*"],
          }),
          new iam.PolicyStatement({
            sid: "ReadWeeklyPatchLogBucket",
            effect: iam.Effect.ALLOW,
            actions: ["s3:GetBucketLocation", "s3:ListBucket"],
            resources: [`arn:aws:s3:::${CONFIG.ssm.weeklyPatch.logBucketName}`],
          }),
          new iam.PolicyStatement({
            sid: "ReadWeeklyPatchLogObjects",
            effect: iam.Effect.ALLOW,
            actions: ["s3:GetObject"],
            resources: [
              `arn:aws:s3:::${CONFIG.ssm.weeklyPatch.logBucketName}/weekly/*`,
            ],
          }),
          new iam.PolicyStatement({
            sid: "ReadOnlyInfrastructureStatus",
            effect: iam.Effect.ALLOW,
            actions: [
              "acm:DescribeCertificate",
              "acm:ListCertificates",
              "acm:ListTagsForCertificate",
              "cloudformation:Describe*",
              "cloudformation:GetTemplate",
              "cloudformation:GetTemplateSummary",
              "cloudformation:List*",
              "cloudfront:Get*",
              "cloudfront:List*",
              "cloudwatch:Describe*",
              "cloudwatch:Get*",
              "cloudwatch:List*",
              "ecr:DescribeImages",
              "ecr:DescribeRepositories",
              "ecr:ListImages",
              "logs:Describe*",
              "logs:FilterLogEvents",
              "logs:Get*",
              "logs:List*",
              "logs:StartQuery",
              "logs:StopQuery",
              "secretsmanager:DescribeSecret",
              "secretsmanager:ListSecrets",
              "ses:Get*",
              "ses:List*",
            ],
            resources: ["*"],
          }),
          new iam.PolicyStatement({
            sid: "DenyDestructiveLightsailDeletions",
            effect: iam.Effect.DENY,
            actions: [
              "lightsail:DeleteBucket",
              "lightsail:DeleteCertificate",
              "lightsail:DeleteContainerService",
              "lightsail:DeleteDisk",
              "lightsail:DeleteDistribution",
              "lightsail:DeleteDomain",
              "lightsail:DeleteInstance",
              "lightsail:DeleteLoadBalancer",
              "lightsail:DeleteRelationalDatabase",
              "lightsail:DeleteRelationalDatabaseSnapshot",
              "lightsail:DeleteStaticIp",
              "lightsail:ReleaseStaticIp",
            ],
            resources: ["*"],
          }),
          new iam.PolicyStatement({
            sid: "DenySsmSessionManagerAndTierChanges",
            effect: iam.Effect.DENY,
            actions: [
              "ssm:ResumeSession",
              "ssm:StartSession",
              "ssm:TerminateSession",
              "ssm:UpdateServiceSetting",
            ],
            resources: ["*"],
          }),
          new iam.PolicyStatement({
            sid: "DenyIamAndOrganizationAdmin",
            effect: iam.Effect.DENY,
            actions: [
              "account:*",
              "iam:AddUserToGroup",
              "iam:AttachGroupPolicy",
              "iam:AttachRolePolicy",
              "iam:AttachUserPolicy",
              "iam:CreateAccessKey",
              "iam:CreateGroup",
              "iam:CreateLoginProfile",
              "iam:CreatePolicy",
              "iam:CreatePolicyVersion",
              "iam:CreateRole",
              "iam:CreateUser",
              "iam:DeleteAccessKey",
              "iam:DeleteGroup",
              "iam:DeleteGroupPolicy",
              "iam:DeleteLoginProfile",
              "iam:DeletePolicy",
              "iam:DeletePolicyVersion",
              "iam:DeleteRole",
              "iam:DeleteRolePermissionsBoundary",
              "iam:DeleteRolePolicy",
              "iam:DeleteUser",
              "iam:DeleteUserPermissionsBoundary",
              "iam:DeleteUserPolicy",
              "iam:DetachGroupPolicy",
              "iam:DetachRolePolicy",
              "iam:DetachUserPolicy",
              "iam:PassRole",
              "iam:PutGroupPolicy",
              "iam:PutRolePermissionsBoundary",
              "iam:PutRolePolicy",
              "iam:PutUserPermissionsBoundary",
              "iam:PutUserPolicy",
              "iam:RemoveUserFromGroup",
              "iam:SetDefaultPolicyVersion",
              "iam:UpdateAccessKey",
              "iam:UpdateAssumeRolePolicy",
              "iam:UpdateLoginProfile",
              "organizations:*",
            ],
            resources: ["*"],
          }),
        ],
      },
    );

    // 1. Admin group and user (thonbecker)
    const adminGroup = new iam.Group(this, "AdminGroup", {
      groupName: access.adminGroupName,
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName("AdministratorAccess"),
        enforceMfaPolicy,
      ],
    });

    this.adminUser = new iam.User(this, "AdminUser", {
      userName: access.adminUserName,
      groups: [adminGroup],
    });
    this.adminUser.applyRemovalPolicy(RemovalPolicy.RETAIN);

    // 2. Server operator group and user (jadenbecker)
    const serverOperatorGroup = new iam.Group(this, "ServerOperatorGroup", {
      groupName: access.serverOperatorGroupName,
      managedPolicies: [serverOperatorPolicy, enforceMfaPolicy],
    });

    this.serverOperatorUser = new iam.User(this, "ServerOperatorUser", {
      userName: access.serverOperatorUserName,
      groups: [serverOperatorGroup],
    });
    this.serverOperatorUser.applyRemovalPolicy(RemovalPolicy.RETAIN);

    // 3. CLI readonly user + assumable PowerUser role for agentic workflows
    this.cliReadOnlyUser = new iam.User(this, "CliReadOnlyUser", {
      userName: access.cliReadOnlyUserName,
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName("ReadOnlyAccess"),
      ],
    });
    this.cliReadOnlyUser.applyRemovalPolicy(RemovalPolicy.RETAIN);

    this.agentOperatorRole = new iam.Role(this, "AgentOperatorRole", {
      roleName: access.agentRoleName,
      description:
        "Assumable PowerUserAccess role for agentic CLI work via homeweb-cli-readonly (no IAM/Organizations admin).",
      assumedBy: new iam.ArnPrincipal(
        this.cliReadOnlyUser.userArn,
      ).withSessionTags(),
      maxSessionDuration: Duration.hours(4),
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName("PowerUserAccess"),
      ],
    });
    this.agentOperatorRole.applyRemovalPolicy(RemovalPolicy.RETAIN);

    // Attached from the policy side so User -> Role -> Policy stays acyclic.
    const cliAssumeAgentRolePolicy = new iam.ManagedPolicy(
      this,
      "CliAssumeAgentRolePolicy",
      {
        managedPolicyName: access.cliAssumeAgentRolePolicyName,
        description:
          "Allows homeweb-cli-readonly to assume the homeweb-agent-operator role for agentic tasks.",
        users: [this.cliReadOnlyUser],
        statements: [
          new iam.PolicyStatement({
            sid: "AssumeAgentOperatorRole",
            effect: iam.Effect.ALLOW,
            actions: ["sts:AssumeRole", "sts:TagSession"],
            resources: [this.agentOperatorRole.roleArn],
          }),
        ],
      },
    );
    cliAssumeAgentRolePolicy.node.addDependency(this.agentOperatorRole);

    new CfnOutput(this, "AdminUserName", {
      value: this.adminUser.userName,
      description: "IAM admin user (AdministratorAccess, MFA required)",
    });
    new CfnOutput(this, "AdminUserArn", {
      value: this.adminUser.userArn,
    });
    new CfnOutput(this, "ServerOperatorUserName", {
      value: this.serverOperatorUser.userName,
      description:
        "IAM server operator user (Lightsail + SSM Run Command, MFA required)",
    });
    new CfnOutput(this, "ServerOperatorUserArn", {
      value: this.serverOperatorUser.userArn,
    });
    new CfnOutput(this, "CliReadOnlyUserName", {
      value: this.cliReadOnlyUser.userName,
      description:
        "CLI ReadOnlyAccess IAM user with permission to assume the agent operator role",
    });
    new CfnOutput(this, "CliReadOnlyUserArn", {
      value: this.cliReadOnlyUser.userArn,
    });
    new CfnOutput(this, "AgentOperatorRoleName", {
      value: this.agentOperatorRole.roleName,
      description: "Assumable PowerUserAccess role for agentic CLI tasks",
    });
    new CfnOutput(this, "AgentOperatorRoleArn", {
      value: this.agentOperatorRole.roleArn,
    });
  }
}
