import {
  CfnDeletionPolicy,
  CfnOutput,
  Duration,
  RemovalPolicy,
  Stack,
  StackProps,
} from "aws-cdk-lib";
import { Construct } from "constructs";
import * as iam from "aws-cdk-lib/aws-iam";
import * as organizations from "aws-cdk-lib/aws-organizations";
import { CONFIG } from "./config";
import { PERSONAL_DATABASE_STACK_NAME } from "./personal-database-stack";

/**
 * CloudFormation stack name. The id passed in `bin/homeweb.ts` and the
 * stack-policy step in `.github/workflows/deploy.yml` must use this name.
 */
export const ORGANIZATION_STACK_NAME = "organization-stack";

/** Logical ID the deploy workflow's stack policy protects. */
export const SERVER_BOT_ACCOUNT_LOGICAL_ID = "ServerBotAccount";

const CDK_QUALIFIER = "hnb659fds";

export interface OrganizationStackProps extends StackProps {
  readonly processedMediaBucketArn: string;
  readonly vectorBucketArn: string;
  readonly distributionArns: string[];
  readonly certificateArns: string[];
  readonly cloudFrontFunctionArns: string[];
  readonly alertTopicArn: string;
  readonly monitorFunctionArn: string;
  readonly monitorLogGroupName: string;
}

/**
 * Server Bot member account, plus the two roles that account may assume
 * in this management account.
 *
 * ParentIds is omitted, so Organizations places the account in the
 * organization root. The root id is not in this repo, and CI synth has no
 * AWS credentials to look it up.
 *
 * The account must survive removal of this resource or this stack:
 * DeletionPolicy and UpdateReplacePolicy are Retain (CloudFormation's
 * default DeletionPolicy for this resource type is already Retain; both
 * are set explicitly). The stack has termination protection. The deploy
 * workflow denies Update:Replace and Update:Delete on the account. Stack
 * policies are not enforced when the stack itself is deleted, which is
 * why termination protection and Retain are both set.
 *
 * CloudFormation creates the account with the CDK bootstrap execution
 * role (cdk-hnb659fds-cfn-exec-role-*), not with the GitHub Actions role.
 * That execution role is not defined in this repo.
 */
export class OrganizationStack extends Stack {
  public readonly accountId: string;
  public readonly readonlyRole: iam.Role;
  public readonly operatorRole: iam.Role;

  constructor(scope: Construct, id: string, props: OrganizationStackProps) {
    super(scope, id, {
      ...props,
      terminationProtection: true,
      description:
        "Server Bot member account. Retained: deleting this stack must not close the account.",
    });

    const serverBotAccount = new organizations.CfnAccount(
      this,
      SERVER_BOT_ACCOUNT_LOGICAL_ID,
      {
        accountName: CONFIG.serverBot.accountName,
        email: CONFIG.serverBot.email,
        roleName: CONFIG.serverBot.crossAccountRoleName,
      },
    );
    serverBotAccount.overrideLogicalId(SERVER_BOT_ACCOUNT_LOGICAL_ID);
    serverBotAccount.cfnOptions.deletionPolicy = CfnDeletionPolicy.RETAIN;
    serverBotAccount.cfnOptions.updateReplacePolicy = CfnDeletionPolicy.RETAIN;
    serverBotAccount.applyRemovalPolicy(RemovalPolicy.RETAIN);

    // Trust only the new account's root. Any principal in that account
    // still needs its own sts:AssumeRole permission on these roles.
    const memberAccountRoot = () =>
      new iam.AccountPrincipal(serverBotAccount.attrAccountId);

    this.readonlyRole = new iam.Role(this, "ReadonlyRole", {
      roleName: CONFIG.serverBot.readonlyRoleName,
      description:
        "Read-only access for the Server Bot account, including billing and Cost Explorer. One-hour session.",
      maxSessionDuration: Duration.hours(1),
      assumedBy: memberAccountRoot(),
    });
    this.readonlyRole.addManagedPolicy(
      iam.ManagedPolicy.fromAwsManagedPolicyName("ReadOnlyAccess"),
    );
    this.readonlyRole.addManagedPolicy(
      iam.ManagedPolicy.fromAwsManagedPolicyName("AWSBillingReadOnlyAccess"),
    );
    this.readonlyRole.applyRemovalPolicy(RemovalPolicy.RETAIN);
    // Token secret only. No RotateSecret, and not the IMAP app password.
    this.readonlyRole.addToPolicy(
      new iam.PolicyStatement({
        sid: "ReadMailcowMcpToken",
        actions: [
          "secretsmanager:GetSecretValue",
          "secretsmanager:DescribeSecret",
        ],
        resources: [
          `arn:${this.partition}:secretsmanager:${this.region}:${this.account}:secret:${CONFIG.mailcow.mcpTokenSecretName}-*`,
        ],
      }),
    );
    // DescribeInstanceInformation has no resource-level ARN. ReadOnlyAccess
    // already includes ssm:Describe*, ssm:Get*, and ssm:List*. The explicit
    // allow records the SSM read this role is meant to have. The denies
    // block Run Command, Session Manager, and the advanced tier. They do
    // not strip GetCommandInvocation from ReadOnlyAccess.
    this.readonlyRole.addToPolicy(
      new iam.PolicyStatement({
        sid: "DescribeManagedInstances",
        actions: ["ssm:DescribeInstanceInformation"],
        resources: ["*"],
      }),
    );
    this.readonlyRole.addToPolicy(denySsmMutations("DenySsmMutations"));
    this.readonlyRole.addToPolicy(
      deny(
        "DenyReadHybridActivationCodes",
        ["secretsmanager:GetSecretValue"],
        [
          `arn:${this.partition}:secretsmanager:${this.region}:${this.account}:secret:${CONFIG.ssm.activationSecretPrefix}*`,
        ],
      ),
    );

    this.operatorRole = new iam.Role(this, "OperatorRole", {
      roleName: CONFIG.serverBot.operatorRoleName,
      description:
        "Operate the HomeWeb services for the Server Bot account. One-hour session. Cannot close the account or edit the server-bot roles.",
      maxSessionDuration: Duration.hours(1),
      assumedBy: memberAccountRoot(),
    });
    this.operatorRole.addManagedPolicy(
      iam.ManagedPolicy.fromAwsManagedPolicyName("ReadOnlyAccess"),
    );
    this.operatorRole.addManagedPolicy(
      iam.ManagedPolicy.fromAwsManagedPolicyName("AWSBillingReadOnlyAccess"),
    );
    // Description, ManagedPolicyName, and Path on AWS::IAM::ManagedPolicy
    // require replacement. These policies keep fixed names, so a replacement
    // collides with the existing policy (409). Change statements only.
    for (const group of operatorPolicyGroups(this, props)) {
      const policy = new iam.ManagedPolicy(this, group.id, {
        managedPolicyName: group.name,
        description: group.description,
        statements: group.statements,
      });
      policy.applyRemovalPolicy(RemovalPolicy.RETAIN);
      this.operatorRole.addManagedPolicy(policy);
    }
    this.operatorRole.applyRemovalPolicy(RemovalPolicy.RETAIN);

    this.accountId = serverBotAccount.attrAccountId;

    new CfnOutput(this, "ServerBotAccountId", {
      value: serverBotAccount.attrAccountId,
      description: "Server Bot member account id",
    });
    new CfnOutput(this, "ServerBotReadonlyRoleArn", {
      value: this.readonlyRole.roleArn,
      description:
        "server-bot-readonly. Trusts only the Server Bot account root. Session is one hour.",
    });
    new CfnOutput(this, "ServerBotOperatorRoleArn", {
      value: this.operatorRole.roleArn,
      description:
        "server-bot-operator. Trusts only the Server Bot account root. Session is one hour.",
    });
  }
}

function allow(
  sid: string,
  actions: string[],
  resources: string[],
  conditions?: iam.PolicyStatementProps["conditions"],
): iam.PolicyStatement {
  return new iam.PolicyStatement({
    sid,
    effect: iam.Effect.ALLOW,
    actions,
    resources,
    conditions,
  });
}

function deny(
  sid: string,
  actions: string[],
  resources: string[],
): iam.PolicyStatement {
  return new iam.PolicyStatement({
    sid,
    effect: iam.Effect.DENY,
    actions,
    resources,
  });
}

/** Writes that would start a session, switch the hybrid tier, or mint activations. */
function denySsmMutations(sid: string): iam.PolicyStatement {
  return deny(
    sid,
    [
      "ssm:SendCommand",
      "ssm:StartSession",
      "ssm:ResumeSession",
      "ssm:TerminateSession",
      "ssm:UpdateServiceSetting",
      "ssm:ResetServiceSetting",
      "ssm:CreateActivation",
      "ssm:DeleteActivation",
      "ssm:RegisterManagedInstance",
      "ssm:DeregisterManagedInstance",
      "ssm:UpdateManagedInstanceRole",
    ],
    ["*"],
  );
}

function withObjects(bucketArns: string[]): string[] {
  return bucketArns.flatMap((arn) => [arn, `${arn}/*`]);
}

function operatorPolicyGroups(
  stack: Stack,
  props: OrganizationStackProps,
): Array<{
  id: string;
  name: string;
  description: string;
  statements: iam.PolicyStatement[];
}> {
  const region = stack.region;
  const account = stack.account;
  const partition = stack.partition;
  // Lightsail authorizes on the resource UUID
  // (arn:aws:lightsail:region:account:Instance/<uuid>), not the name.
  // Instance/nextcloud never matches the instance Lightsail evaluates.
  const lightsailTypeArn = (type: string) =>
    `arn:${partition}:lightsail:${region}:${account}:${type}/*`;
  const instanceArns = [lightsailTypeArn("Instance")];
  const staticIpArns = [lightsailTypeArn("StaticIp")];
  const containerArns = [lightsailTypeArn("ContainerService")];
  const lightsailCertificateArns = [lightsailTypeArn("Certificate")];
  const databaseArn = lightsailTypeArn("RelationalDatabase");
  const instanceSnapshotArns = [lightsailTypeArn("InstanceSnapshot")];
  const databaseSnapshotArns = [lightsailTypeArn("RelationalDatabaseSnapshot")];

  const photosBucketArn = `arn:${partition}:s3:::${CONFIG.ente.photosBucketName}`;
  const glacierBucketArn = `arn:${partition}:s3:::nextcloud-glacier-backups-thonbecker`;
  const mutableBucketArns = [
    `arn:${partition}:s3:::${CONFIG.ente.webBucketName}`,
    `arn:${partition}:s3:::${CONFIG.personalSite.webBucketName}`,
    `arn:${partition}:s3:::${CONFIG.personalSite.releaseBucketName}`,
    `arn:${partition}:s3:::${CONFIG.opencloud.bucketName}`,
    props.processedMediaBucketArn,
  ];

  const secretArn = (name: string) =>
    `arn:${partition}:secretsmanager:${region}:${account}:secret:${name}-*`;
  const secretArns = [
    CONFIG.searxng.secretName,
    CONFIG.ente.runtimeSecretName,
    CONFIG.ente.s3SecretName,
    CONFIG.vaultwarden.runtimeSecretName,
    CONFIG.vaultwarden.imageSecretName,
    CONFIG.nextcloud.runtimeSecretName,
    CONFIG.nextcloud.backupSecretName,
    CONFIG.nextcloud.imageSecretName,
    CONFIG.personalSite.runtimeSecretName,
    CONFIG.opencloud.runtimeSecretName,
    CONFIG.opencloud.s3SecretName,
    CONFIG.opencloud.imageSecretName,
    CONFIG.onlyoffice.runtimeSecretName,
    CONFIG.onlyoffice.imageSecretName,
    CONFIG.mailcow.runtimeSecretName,
    "homeweb-services-user-secret-key",
    "cloudflare/s3v-explorer/credentials",
  ].map(secretArn);

  const ecrArns = [
    CONFIG.searxng.repositoryName,
    CONFIG.ente.repositoryName,
    CONFIG.mailcow.mcpRepositoryName,
  ].map(
    (name) => `arn:${partition}:ecr:${region}:${account}:repository/${name}`,
  );

  const logGroupArn = `arn:${partition}:logs:${region}:${account}:log-group:${props.monitorLogGroupName}`;
  const organizationStackArn = `arn:${partition}:cloudformation:${region}:${account}:stack/${ORGANIZATION_STACK_NAME}/*`;
  const serverBotRoleArns = [
    `arn:${partition}:iam::${account}:role/${CONFIG.serverBot.readonlyRoleName}`,
    `arn:${partition}:iam::${account}:role/${CONFIG.serverBot.operatorRoleName}`,
  ];
  const serverBotPolicyArns = CONFIG.serverBot.operatorPolicyNames.map(
    (name) => `arn:${partition}:iam::${account}:policy/${name}`,
  );

  // Same object permissions ente-s3-user has. Bucket deletion and bucket
  // policy edits are not included. Glacier keeps the backup user's rule:
  // objects can be written and read, not deleted.
  const objectAdmin = [
    "s3:GetObject*",
    "s3:GetBucket*",
    "s3:List*",
    "s3:DeleteObject*",
    "s3:PutObject",
    "s3:PutObjectTagging",
    "s3:PutObjectVersionTagging",
    "s3:Abort*",
    "s3:RestoreObject",
  ];

  const lightsail = [
    allow("ReadLightsail", ["lightsail:Get*"], ["*"]),
    // AttachStaticIp is authorized on the instance and the static IP.
    allow(
      "OperateLightsailInstances",
      [
        "lightsail:StartInstance",
        "lightsail:StopInstance",
        "lightsail:RebootInstance",
        "lightsail:OpenInstancePublicPorts",
        "lightsail:CloseInstancePublicPorts",
        "lightsail:PutInstancePublicPorts",
        "lightsail:CreateInstanceSnapshot",
        "lightsail:UpdateInstanceMetadataOptions",
        "lightsail:AttachStaticIp",
      ],
      [...instanceArns, ...staticIpArns],
    ),
    allow(
      "GetLightsailInstanceAccessDetails",
      ["lightsail:GetInstanceAccessDetails"],
      instanceArns,
    ),
    // DownloadDefaultKeyPair has no resource type.
    allow(
      "DownloadLightsailDefaultKeyPair",
      ["lightsail:DownloadDefaultKeyPair"],
      ["*"],
    ),
    allow(
      "DetachLightsailStaticIps",
      ["lightsail:DetachStaticIp"],
      staticIpArns,
    ),
    allow(
      "OperateLightsailContainers",
      [
        "lightsail:CreateContainerServiceDeployment",
        "lightsail:UpdateContainerService",
        "lightsail:RegisterContainerImage",
        "lightsail:DeleteContainerImage",
      ],
      containerArns,
    ),
    allow(
      "OperateLightsailDatabase",
      [
        "lightsail:RebootRelationalDatabase",
        "lightsail:StartRelationalDatabase",
        "lightsail:StopRelationalDatabase",
        "lightsail:UpdateRelationalDatabase",
        "lightsail:UpdateRelationalDatabaseParameters",
      ],
      [databaseArn],
    ),
    allow(
      "DeleteLightsailSnapshots",
      ["lightsail:DeleteInstanceSnapshot"],
      instanceSnapshotArns,
    ),
    allow(
      "DeleteLightsailDatabaseSnapshots",
      ["lightsail:DeleteRelationalDatabaseSnapshot"],
      databaseSnapshotArns,
    ),
    allow(
      "CreateLightsailDatabaseSnapshot",
      ["lightsail:CreateRelationalDatabaseSnapshot"],
      ["*"],
    ),
    // CreateCertificate, EnableAddOn, DisableAddOn, and the registry login
    // do not support resource-level permissions.
    allow(
      "ManageLightsailCertificatesAndSnapshotAddons",
      [
        "lightsail:CreateCertificate",
        "lightsail:EnableAddOn",
        "lightsail:DisableAddOn",
        "lightsail:CreateContainerServiceRegistryLogin",
      ],
      ["*"],
    ),
    allow(
      "TagLightsailResources",
      ["lightsail:TagResource", "lightsail:UntagResource"],
      [
        ...instanceArns,
        ...staticIpArns,
        ...containerArns,
        ...lightsailCertificateArns,
        databaseArn,
        ...instanceSnapshotArns,
        ...databaseSnapshotArns,
      ],
    ),
  ];

  const data = [
    allow("ManagePhotosBucket", objectAdmin, withObjects([photosBucketArn])),
    allow(
      "ManageSiteAndMediaBuckets",
      objectAdmin,
      withObjects(mutableBucketArns),
    ),
    allow(
      "ReadMailcowSesIdentity",
      [
        "ses:GetEmailIdentity",
        "ses:GetIdentityDkimAttributes",
        "ses:GetIdentityVerificationAttributes",
        "ses:GetIdentityMailFromDomainAttributes",
      ],
      [
        `arn:${partition}:ses:${region}:${account}:identity/${CONFIG.mailcow.domainName}`,
      ],
    ),
    allow(
      "ManageGlacierBackupBucket",
      [
        "s3:PutObject",
        "s3:GetObject*",
        "s3:GetBucket*",
        "s3:List*",
        "s3:Abort*",
        "s3:RestoreObject",
      ],
      withObjects([glacierBucketArn]),
    ),
    allow(
      "ManageVectorBucket",
      [
        "s3vectors:GetVectorBucket",
        "s3vectors:CreateIndex",
        "s3vectors:GetIndex",
        "s3vectors:ListIndexes",
        "s3vectors:DeleteIndex",
        "s3vectors:PutVectors",
        "s3vectors:GetVectors",
        "s3vectors:QueryVectors",
        "s3vectors:DeleteVectors",
        "s3vectors:ListVectors",
      ],
      [props.vectorBucketArn, `${props.vectorBucketArn}/index/*`],
    ),

    allow(
      "ManageRepoSecrets",
      [
        "secretsmanager:DescribeSecret",
        "secretsmanager:GetSecretValue",
        "secretsmanager:GetResourcePolicy",
        "secretsmanager:PutSecretValue",
        "secretsmanager:UpdateSecret",
        "secretsmanager:ListSecretVersionIds",
        "secretsmanager:RestoreSecret",
        "secretsmanager:TagResource",
        "secretsmanager:UntagResource",
      ],
      secretArns,
    ),
    allow(
      "ReadMailcowSesSmtp",
      ["secretsmanager:GetSecretValue"],
      [secretArn(CONFIG.mailcow.sesSmtpSecretName)],
    ),
    // Token secret only. RotateSecret starts the existing 30-day rotation.
    // It does not grant PutSecretValue or access to any other secret.
    allow(
      "RotateMailcowMcpToken",
      [
        "secretsmanager:GetSecretValue",
        "secretsmanager:DescribeSecret",
        "secretsmanager:RotateSecret",
      ],
      [secretArn(CONFIG.mailcow.mcpTokenSecretName)],
    ),
    // App password and Origin CA only. Write those two. Do not rotate
    // the app password, and do not grant this on any other secret.
    allow(
      "WriteMailcowMcpAppPasswordAndOrigin",
      [
        "secretsmanager:GetSecretValue",
        "secretsmanager:DescribeSecret",
        "secretsmanager:PutSecretValue",
      ],
      [
        secretArn(CONFIG.mailcow.mcpAppPasswordSecretName),
        secretArn(CONFIG.mailcow.mcpOriginSecretName),
      ],
    ),
    // Origin CA and cutover fields. This secret only.
    allow(
      "ManageOnlyofficeRuntime",
      [
        "secretsmanager:GetSecretValue",
        "secretsmanager:PutSecretValue",
        "secretsmanager:DescribeSecret",
      ],
      [secretArn(CONFIG.onlyoffice.runtimeSecretName)],
    ),
    // CreateSecret is not on the named secrets above. New secrets under
    // opencloud/ only; no delete, and no other prefix.
    allow(
      "CreateOpencloudSecrets",
      [
        "secretsmanager:CreateSecret",
        "secretsmanager:PutSecretValue",
        "secretsmanager:TagResource",
        "secretsmanager:DescribeSecret",
        "secretsmanager:GetSecretValue",
      ],
      [
        `arn:${partition}:secretsmanager:${region}:${account}:secret:opencloud/*`,
      ],
    ),
    allow("ListSecrets", ["secretsmanager:ListSecrets"], ["*"]),

    allow("EcrAuth", ["ecr:GetAuthorizationToken"], ["*"]),
    allow(
      "ManageEcrRepositories",
      [
        "ecr:BatchCheckLayerAvailability",
        "ecr:BatchGetImage",
        "ecr:BatchDeleteImage",
        "ecr:CompleteLayerUpload",
        "ecr:DescribeImages",
        "ecr:DescribeImageScanFindings",
        "ecr:DescribeRepositories",
        "ecr:GetDownloadUrlForLayer",
        "ecr:GetLifecyclePolicy",
        "ecr:InitiateLayerUpload",
        "ecr:ListImages",
        "ecr:PutImage",
        "ecr:PutLifecyclePolicy",
        "ecr:StartImageScan",
        "ecr:UploadLayerPart",
        "ecr:ListTagsForResource",
        "ecr:TagResource",
        "ecr:UntagResource",
      ],
      ecrArns,
    ),
  ];

  const monitor = [
    allow(
      "ManageCloudWatchAlarms",
      [
        "cloudwatch:DescribeAlarms",
        "cloudwatch:DescribeAlarmsForMetric",
        "cloudwatch:PutMetricAlarm",
        "cloudwatch:DeleteAlarms",
        "cloudwatch:SetAlarmState",
        "cloudwatch:EnableAlarmActions",
        "cloudwatch:DisableAlarmActions",
        "cloudwatch:ListTagsForResource",
        "cloudwatch:TagResource",
        "cloudwatch:UntagResource",
      ],
      [`arn:${partition}:cloudwatch:${region}:${account}:alarm:*`],
    ),
    allow(
      "ManageMonitorLogs",
      [
        "logs:DescribeLogStreams",
        "logs:GetLogEvents",
        "logs:FilterLogEvents",
        "logs:StartQuery",
        "logs:CreateLogStream",
        "logs:PutLogEvents",
        "logs:PutRetentionPolicy",
        "logs:DeleteLogStream",
        "logs:TagResource",
        "logs:UntagResource",
      ],
      [logGroupArn, `${logGroupArn}:*`],
    ),
    allow("ReadLogQueries", ["logs:GetQueryResults", "logs:StopQuery"], ["*"]),

    allow(
      "ManageOperationsAlertsTopic",
      [
        "sns:Publish",
        "sns:Subscribe",
        "sns:GetTopicAttributes",
        "sns:SetTopicAttributes",
        "sns:ListSubscriptionsByTopic",
        "sns:GetSubscriptionAttributes",
        "sns:SetSubscriptionAttributes",
        "sns:ListTagsForResource",
        "sns:TagResource",
        "sns:UntagResource",
      ],
      [props.alertTopicArn],
    ),
    allow("UnsubscribeOperationsAlerts", ["sns:Unsubscribe"], ["*"]),

    allow(
      "ManageMonitorFunction",
      [
        "lambda:GetFunction",
        "lambda:GetFunctionConfiguration",
        "lambda:GetFunctionCodeSigningConfig",
        "lambda:GetPolicy",
        "lambda:ListVersionsByFunction",
        "lambda:ListTags",
        "lambda:InvokeFunction",
        "lambda:UpdateFunctionCode",
        "lambda:UpdateFunctionConfiguration",
        "lambda:PublishVersion",
        "lambda:TagResource",
        "lambda:UntagResource",
      ],
      [props.monitorFunctionArn, `${props.monitorFunctionArn}:*`],
    ),
    allow("ListLambdaFunctions", ["lambda:ListFunctions"], ["*"]),
  ];

  const deploy = [
    allow(
      "DeployCloudFormation",
      [
        "cloudformation:Describe*",
        "cloudformation:Get*",
        "cloudformation:List*",
        "cloudformation:CreateStack",
        "cloudformation:UpdateStack",
        "cloudformation:CreateChangeSet",
        "cloudformation:ExecuteChangeSet",
        "cloudformation:DeleteChangeSet",
        "cloudformation:ContinueUpdateRollback",
        "cloudformation:CancelUpdateStack",
        "cloudformation:RollbackStack",
        "cloudformation:ValidateTemplate",
        "cloudformation:EstimateTemplateCost",
        "cloudformation:DetectStackDrift",
        "cloudformation:DetectStackResourceDrift",
        "cloudformation:TagResource",
        "cloudformation:UntagResource",
      ],
      ["*"],
    ),
    // The deploy workflow sets the database stack policy. This role may set
    // it too. organization-stack stays denied in the guardrails policy.
    // Instance stacks are unchanged: this role has no SetStackPolicy there.
    allow(
      "SetPersonalDatabaseStackPolicy",
      ["cloudformation:SetStackPolicy"],
      [
        `arn:${partition}:cloudformation:${region}:${account}:stack/${PERSONAL_DATABASE_STACK_NAME}/*`,
      ],
    ),
    allow(
      "AssumeCdkBootstrapRoles",
      ["sts:AssumeRole", "sts:TagSession"],
      [`arn:${partition}:iam::${account}:role/cdk-${CDK_QUALIFIER}-*`],
    ),
    // server-bot-operator-data is at the 6,144 character managed-policy
    // limit, so this grant lives here. These two secrets only.
    allow(
      "ManagePersonalWebTunnelSecrets",
      [
        "secretsmanager:DescribeSecret",
        "secretsmanager:GetSecretValue",
        "secretsmanager:PutSecretValue",
      ],
      [
        secretArn(CONFIG.personalSite.tunnelSecretName),
        secretArn(CONFIG.personalSite.tunnelServingSecretName),
      ],
    ),
    // Same size reason as the personal-web grant above. These two secrets only.
    allow(
      "ManageSearxngTunnelSecrets",
      [
        "secretsmanager:DescribeSecret",
        "secretsmanager:GetSecretValue",
        "secretsmanager:PutSecretValue",
      ],
      [
        secretArn(CONFIG.searxng.tunnelSecretName),
        secretArn(CONFIG.searxng.tunnelServingSecretName),
      ],
    ),
    // The data policy is at the managed-policy size limit. These three
    // secrets only. The instance reader cannot read the bot token.
    allow(
      "ManageHomeassistantSecrets",
      [
        "secretsmanager:DescribeSecret",
        "secretsmanager:GetSecretValue",
        "secretsmanager:PutSecretValue",
      ],
      [
        secretArn(CONFIG.homeassistant.tunnelSecretName),
        secretArn(CONFIG.homeassistant.imageSecretName),
        secretArn(CONFIG.homeassistant.botTokenSecretName),
      ],
    ),
    allow(
      "PassCdkCloudFormationRole",
      ["iam:PassRole"],
      [
        `arn:${partition}:iam::${account}:role/cdk-${CDK_QUALIFIER}-cfn-exec-role-${account}-${region}`,
      ],
      {
        StringEquals: {
          "iam:PassedToService": "cloudformation.amazonaws.com",
        },
      },
    ),
  ];

  const edge = [
    allow(
      "ManageRepoCertificates",
      [
        "acm:DescribeCertificate",
        "acm:GetCertificate",
        "acm:ListTagsForCertificate",
        "acm:AddTagsToCertificate",
        "acm:RemoveTagsFromCertificate",
        "acm:UpdateCertificateOptions",
        "acm:RenewCertificate",
        "acm:ResendValidationEmail",
      ],
      props.certificateArns,
    ),
    allow(
      "ListAndRequestCertificates",
      ["acm:ListCertificates", "acm:RequestCertificate"],
      ["*"],
    ),
    allow(
      "ManageRepoDistributions",
      [
        "cloudfront:GetDistribution",
        "cloudfront:GetDistributionConfig",
        "cloudfront:UpdateDistribution",
        "cloudfront:CreateInvalidation",
        "cloudfront:GetInvalidation",
        "cloudfront:ListInvalidations",
        "cloudfront:ListTagsForResource",
        "cloudfront:TagResource",
        "cloudfront:UntagResource",
        "cloudfront:AssociateAlias",
      ],
      props.distributionArns,
    ),
    allow(
      "ManageRepoCloudFrontFunctions",
      [
        "cloudfront:DescribeFunction",
        "cloudfront:GetFunction",
        "cloudfront:UpdateFunction",
        "cloudfront:PublishFunction",
      ],
      props.cloudFrontFunctionArns.flatMap((arn) => [arn, `${arn}:*`]),
    ),
    allow(
      "ListCloudFront",
      ["cloudfront:ListDistributions", "cloudfront:ListFunctions"],
      ["*"],
    ),
  ];

  const access = [
    allow(
      "ReadIam",
      [
        "iam:Get*",
        "iam:List*",
        "iam:GenerateCredentialReport",
        "iam:GenerateServiceLastAccessedDetails",
      ],
      ["*"],
    ),
    allow(
      "ReadBudgetsAndCostExplorer",
      [
        "aws-portal:ViewAccount",
        "aws-portal:ViewBilling",
        "aws-portal:ViewUsage",
        "aws-portal:ViewPaymentMethods",
        "budgets:ViewBudget",
        "budgets:Describe*",
        "budgets:List*",
        "ce:Describe*",
        "ce:Get*",
        "ce:List*",
        "cur:DescribeReportDefinitions",
        "billing:Get*",
        "billing:List*",
        "account:GetAccountInformation",
        "account:GetAlternateContact",
        "account:ListRegions",
      ],
      ["*"],
    ),
  ];

  // Describe* and List* stay allowed. Every other Organizations verb is a write.
  const guardrails = [
    allow(
      "ReadOrganizations",
      ["organizations:Describe*", "organizations:List*"],
      ["*"],
    ),
    allow("ReadAccount", ["account:Get*", "account:List*"], ["*"]),
    deny(
      "DenyOrganizationsWrites",
      [
        "organizations:Accept*",
        "organizations:Attach*",
        "organizations:Cancel*",
        "organizations:Close*",
        "organizations:Create*",
        "organizations:Decline*",
        "organizations:Delete*",
        "organizations:Deregister*",
        "organizations:Detach*",
        "organizations:Disable*",
        "organizations:Enable*",
        "organizations:Invite*",
        "organizations:Leave*",
        "organizations:Move*",
        "organizations:Put*",
        "organizations:Register*",
        "organizations:Remove*",
        "organizations:Tag*",
        "organizations:Terminate*",
        "organizations:Untag*",
        "organizations:Update*",
      ],
      ["*"],
    ),
    deny(
      "DenyAccountWrites",
      [
        "account:CloseAccount",
        "account:Delete*",
        "account:Put*",
        "account:Enable*",
        "account:Disable*",
        "account:Accept*",
        "account:Start*",
        "account:Cancel*",
      ],
      ["*"],
    ),
    deny(
      "DenyBillingAndPaymentWrites",
      [
        "aws-portal:Modify*",
        "payments:*",
        "billing:Update*",
        "billing:Put*",
        "billing:Create*",
        "billing:Delete*",
        "budgets:ModifyBudget",
        "budgets:CreateBudget",
        "budgets:DeleteBudget",
        "budgets:Update*",
        "ce:Create*",
        "ce:Update*",
        "ce:Delete*",
        "ce:Tag*",
        "ce:Untag*",
      ],
      ["*"],
    ),
    deny(
      "DenyIamUserCredentials",
      [
        "iam:CreateUser",
        "iam:CreateAccessKey",
        "iam:CreateLoginProfile",
        "iam:AttachUserPolicy",
        "iam:PutUserPolicy",
      ],
      ["*"],
    ),
    deny(
      "DenyServerBotRoleChanges",
      [
        "iam:AddRoleToInstanceProfile",
        "iam:AttachRolePolicy",
        "iam:CreateRole",
        "iam:DeleteRole",
        "iam:DeleteRolePermissionsBoundary",
        "iam:DeleteRolePolicy",
        "iam:DetachRolePolicy",
        "iam:PassRole",
        "iam:PutRolePermissionsBoundary",
        "iam:PutRolePolicy",
        "iam:RemoveRoleFromInstanceProfile",
        "iam:TagRole",
        "iam:UntagRole",
        "iam:UpdateAssumeRolePolicy",
        "iam:UpdateRole",
        "iam:UpdateRoleDescription",
      ],
      serverBotRoleArns,
    ),
    deny(
      "DenyServerBotPolicyChanges",
      [
        "iam:CreatePolicy",
        "iam:CreatePolicyVersion",
        "iam:DeletePolicy",
        "iam:DeletePolicyVersion",
        "iam:SetDefaultPolicyVersion",
      ],
      serverBotPolicyArns,
    ),
    deny(
      "DenyOrganizationStackTeardown",
      [
        "cloudformation:CancelUpdateStack",
        "cloudformation:CreateChangeSet",
        "cloudformation:DeleteStack",
        "cloudformation:ExecuteChangeSet",
        "cloudformation:RollbackStack",
        "cloudformation:SetStackPolicy",
        "cloudformation:UpdateStack",
        "cloudformation:UpdateTerminationProtection",
      ],
      [organizationStackArn],
    ),
  ];

  return [
    {
      id: "LightsailPolicy",
      name: CONFIG.serverBot.operatorPolicyNames[0],
      description:
        "Operate the HomeWeb Lightsail instances, containers, database, snapshots, static IPs, and certificates.",
      statements: lightsail,
    },
    {
      id: "DataPolicy",
      name: CONFIG.serverBot.operatorPolicyNames[1],
      description:
        "Manage the HomeWeb S3 buckets, S3 Vectors bucket, secrets, and ECR repositories.",
      statements: data,
    },
    {
      id: "MonitorPolicy",
      name: CONFIG.serverBot.operatorPolicyNames[2],
      description:
        "Operate CloudWatch alarms, the monitor log group, the Operations Alerts topic, and the monitor Lambda.",
      statements: monitor,
    },
    {
      id: "DeployPolicy",
      name: CONFIG.serverBot.operatorPolicyNames[3],
      description:
        "Update CloudFormation stacks and assume the CDK bootstrap roles. Includes IAM, billing, and Cost Explorer read.",
      statements: [...deploy, ...access],
    },
    {
      id: "EdgePolicy",
      name: CONFIG.serverBot.operatorPolicyNames[4],
      description:
        "Manage the ACM certificates and CloudFront distributions and functions this repo creates.",
      statements: edge,
    },
    {
      id: "GuardrailsPolicy",
      name: CONFIG.serverBot.operatorPolicyNames[5],
      description:
        "Deny account closure, billing writes, IAM user credentials, and changes to the server-bot roles.",
      statements: guardrails,
    },
    {
      id: "SsmPolicy",
      name: CONFIG.serverBot.operatorPolicyNames[6],
      description:
        "Run AWS-RunShellScript on the tagged Lightsail hybrid nodes. Denies Session Manager, the advanced tier, and activation codes.",
      statements: ssmOperatorStatements(stack),
    },
  ];
}

function ssmOperatorStatements(stack: Stack): iam.PolicyStatement[] {
  const region = stack.region;
  const account = stack.account;
  const partition = stack.partition;
  const runShell = `arn:${partition}:ssm:${region}::document/AWS-RunShellScript`;
  const runShellInAccount = `arn:${partition}:ssm:${region}:${account}:document/AWS-RunShellScript`;
  const managedInstance = `arn:${partition}:ssm:${region}:${account}:managed-instance/*`;
  const hybridRole = `arn:${partition}:iam::${account}:role/${CONFIG.ssm.roleName}`;
  const activationSecrets = `arn:${partition}:secretsmanager:${region}:${account}:secret:${CONFIG.ssm.activationSecretPrefix}*`;
  return [
    allow(
      "SendRunShellScriptDocument",
      ["ssm:SendCommand"],
      [runShell, runShellInAccount],
    ),
    // Both tags are required. Name alone could match some other node.
    allow(
      "SendRunShellScriptToTaggedHosts",
      ["ssm:SendCommand"],
      [managedInstance],
      {
        StringEquals: {
          [`ssm:resourceTag/${CONFIG.ssm.nameTagKey}`]: [...CONFIG.ssm.hosts],
          [`ssm:resourceTag/${CONFIG.ssm.markerTagKey}`]:
            CONFIG.ssm.markerTagValue,
        },
      },
    ),
    // These three actions do not support resource ARNs. DescribeInstanceInformation
    // lists every managed node in the account and region. GetCommandInvocation
    // and ListCommandInvocations are not limited to the tagged hosts.
    allow(
      "ReadSsmCommandResults",
      [
        "ssm:GetCommandInvocation",
        "ssm:ListCommandInvocations",
        "ssm:DescribeInstanceInformation",
      ],
      ["*"],
    ),
    new iam.PolicyStatement({
      sid: "DenySendCommandExceptRunShellScript",
      effect: iam.Effect.DENY,
      actions: ["ssm:SendCommand"],
      notResources: [runShell, runShellInAccount, managedInstance],
    }),
    // SendCommand on a managed instance is allowed above only when both tags
    // match. Session Manager, UpdateServiceSetting (the advanced tier), and
    // CreateActivation stay denied. CancelCommand is not granted.
    deny(
      "DenySsmSessionTierAndActivation",
      [
        "ssm:StartSession",
        "ssm:ResumeSession",
        "ssm:TerminateSession",
        "ssm:UpdateServiceSetting",
        "ssm:ResetServiceSetting",
        "ssm:CreateActivation",
        "ssm:DeleteActivation",
        "ssm:RegisterManagedInstance",
        "ssm:DeregisterManagedInstance",
        "ssm:UpdateManagedInstanceRole",
      ],
      ["*"],
    ),
    deny(
      "DenyReadHybridActivationCodes",
      ["secretsmanager:GetSecretValue"],
      [activationSecrets],
    ),
    deny(
      "DenyHybridRoleChanges",
      [
        "iam:AttachRolePolicy",
        "iam:DeleteRole",
        "iam:DeleteRolePolicy",
        "iam:DetachRolePolicy",
        "iam:PassRole",
        "iam:PutRolePolicy",
        "iam:TagRole",
        "iam:UntagRole",
        "iam:UpdateAssumeRolePolicy",
        "iam:UpdateRole",
        "iam:UpdateRoleDescription",
      ],
      [hybridRole],
    ),
  ];
}
