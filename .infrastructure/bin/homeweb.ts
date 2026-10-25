#!/usr/bin/env node
import * as cdk from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import { CdnWebStack } from "../lib/cdnweb-stack";
import { IamStack } from "../lib/iam-stack";
import { NextcloudMonitoringStack } from "../lib/nextcloud-monitoring-stack";
import { EnteStack } from "../lib/ente-stack";
import { S3VectorsStack } from "../lib/s3-vectors-stack";
import { GithubOidcStack } from "../lib/github-oidc-stack";
import { SearxngStack } from "../lib/searxng-stack";
import { VaultwardenStack } from "../lib/vaultwarden-stack";
import { OpencloudStack } from "../lib/opencloud-stack";
import { OnlyofficeStack } from "../lib/onlyoffice-stack";
import { MailcowStack } from "../lib/mailcow-stack";
import { PersonalSiteStack } from "../lib/personal-site-stack";
import {
  PERSONAL_DATABASE_STACK_NAME,
  PersonalDatabaseStack,
} from "../lib/personal-database-stack";
import {
  ORGANIZATION_STACK_NAME,
  OrganizationStack,
} from "../lib/organization-stack";
import { SsmStack } from "../lib/ssm-stack";
import { HomeassistantStack } from "../lib/homeassistant-stack";
import { CONFIG } from "../lib/config";

const app = new cdk.App();

const env = {
  account: CONFIG.account,
  region: CONFIG.region,
};

// Tag all resources for cost allocation and tracking
cdk.Tags.of(app).add("Project", "HomeWeb");
cdk.Tags.of(app).add("ManagedBy", "CDK");
cdk.Tags.of(app).add("Environment", "Production");

const cdnStack = new CdnWebStack(app, "cdn-page-stack", { env });

const iamStack = new IamStack(app, "iam-stack", {
  env,
  processedMediaBucketArn: cdnStack.processedMediaBucket.bucketArn,
});

const monitoringStack = new NextcloudMonitoringStack(
  app,
  "nextcloud-monitoring-stack",
  { env },
);

const enteStack = new EnteStack(app, "ente-stack", { env });

new SearxngStack(app, "searxng-stack", { env });

const ssmStack = new SsmStack(app, "ssm-stack", { env });

const vaultwardenStack = new VaultwardenStack(app, "vaultwarden-stack", {
  env,
  terminationProtection: true,
});
vaultwardenStack.addDependency(ssmStack);

const onlyofficeStack = new OnlyofficeStack(app, "onlyoffice-stack", {
  env,
  terminationProtection: true,
});
onlyofficeStack.addDependency(ssmStack);

const opencloudStack = new OpencloudStack(app, "opencloud-stack", {
  env,
  terminationProtection: true,
});
opencloudStack.addDependency(ssmStack);

const mailcowStack = new MailcowStack(app, "mailcow-stack", {
  env,
  terminationProtection: true,
});
mailcowStack.addDependency(ssmStack);

const homeassistantStack = new HomeassistantStack(app, "homeassistant-stack", {
  env,
  terminationProtection: true,
});
homeassistantStack.addDependency(ssmStack);

// Existing Lightsail Postgres. Adopt it with `cdk import`. Do not deploy
// this stack before that import. See PersonalDatabaseStack.
new PersonalDatabaseStack(app, PERSONAL_DATABASE_STACK_NAME, {
  env,
  terminationProtection: true,
});

const s3VectorsStack = new S3VectorsStack(app, "s3-vectors-stack", {
  env,
  user: iamStack.user,
});

new GithubOidcStack(app, "github-oidc-stack", {
  env,
  terminationProtection: true,
  repository: "SnapPetal/home-web",
  repositoryIds: { ownerId: "6395602", repoId: "323208810" },
  environment: "production",
  roleName: "GitHubActionsHomeWebProdDeploy",
  providerArn: `arn:aws:iam::${CONFIG.account}:oidc-provider/token.actions.githubusercontent.com`,
  // Direct calls from the SearXNG, Ente, and Mailcow MCP deploy scripts.
  // CDK deploys go through the bootstrap roles; image push and the Lightsail
  // deployment do not. Vaultwarden, OpenCloud, OnlyOffice, Mailcow, and
  // Home Assistant are Lightsail instances. Their boot scripts read Secrets
  // Manager with their own IAM users, not this role. The Mailcow MCP image
  // is pushed here; the host timer pulls it.
  additionalPolicyStatements: [
    new iam.PolicyStatement({
      sid: "ProtectLightsailInstanceStacks",
      actions: ["cloudformation:SetStackPolicy"],
      resources: [
        "personal-site-stack",
        "vaultwarden-stack",
        "opencloud-stack",
        "onlyoffice-stack",
        "mailcow-stack",
        "homeassistant-stack",
      ].map(
        (stack) =>
          `arn:aws:cloudformation:${CONFIG.region}:${CONFIG.account}:stack/${stack}/*`,
      ),
    }),
    new iam.PolicyStatement({
      sid: "ProtectPersonalDatabaseStack",
      actions: ["cloudformation:SetStackPolicy"],
      resources: [
        `arn:aws:cloudformation:${CONFIG.region}:${CONFIG.account}:stack/${PERSONAL_DATABASE_STACK_NAME}/*`,
      ],
    }),
    new iam.PolicyStatement({
      sid: "ProtectServerBotAccountStack",
      actions: ["cloudformation:SetStackPolicy"],
      resources: [
        `arn:aws:cloudformation:${CONFIG.region}:${CONFIG.account}:stack/${ORGANIZATION_STACK_NAME}/*`,
      ],
    }),
    // A failed first create stays in ROLLBACK_COMPLETE, and CloudFormation
    // refuses to update that status. The deploy workflow deletes this stack
    // only in that status, after turning termination protection off.
    // Retain on the instance, reader user, and secrets leaves those behind
    // when the create rolls back. The same branch deletes exactly those
    // names before the stack delete. Lightsail authorizes DeleteInstance on
    // the instance UUID, not the name, so the resource is Instance/*. The
    // workflow always passes --instance-name onlyoffice.
    new iam.PolicyStatement({
      sid: "RecoverOnlyofficeRollback",
      actions: [
        "cloudformation:DeleteStack",
        "cloudformation:UpdateTerminationProtection",
      ],
      resources: [
        `arn:aws:cloudformation:${CONFIG.region}:${CONFIG.account}:stack/onlyoffice-stack/*`,
      ],
    }),
    new iam.PolicyStatement({
      sid: "DeleteRetainedOnlyofficeInstance",
      actions: ["lightsail:DeleteInstance"],
      resources: [
        `arn:aws:lightsail:${CONFIG.region}:${CONFIG.account}:Instance/*`,
      ],
    }),
    // GetInstance does not support a resource ARN.
    new iam.PolicyStatement({
      sid: "ReadRetainedOnlyofficeInstance",
      actions: ["lightsail:GetInstance"],
      resources: ["*"],
    }),
    new iam.PolicyStatement({
      sid: "DeleteRetainedOnlyofficeUser",
      actions: [
        "iam:GetUser",
        "iam:ListAccessKeys",
        "iam:DeleteAccessKey",
        "iam:ListUserPolicies",
        "iam:DeleteUserPolicy",
        "iam:ListAttachedUserPolicies",
        "iam:DeleteUser",
      ],
      resources: [
        `arn:aws:iam::${CONFIG.account}:user/${CONFIG.onlyoffice.readerUserName}`,
      ],
    }),
    // DetachUserPolicy is authorized on the user and on the managed policy.
    // This stack's user has an inline policy. The detach is here so an
    // attached policy, if one was left behind, can be removed from this user.
    new iam.PolicyStatement({
      sid: "DetachRetainedOnlyofficeUserPolicies",
      actions: ["iam:DetachUserPolicy"],
      resources: [
        `arn:aws:iam::${CONFIG.account}:user/${CONFIG.onlyoffice.readerUserName}`,
        `arn:aws:iam::${CONFIG.account}:policy/*`,
      ],
    }),
    new iam.PolicyStatement({
      sid: "DeleteRetainedOnlyofficeSecrets",
      actions: ["secretsmanager:DescribeSecret", "secretsmanager:DeleteSecret"],
      resources: [
        `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.onlyoffice.runtimeSecretName}-*`,
        `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.onlyoffice.imageSecretName}-*`,
      ],
    }),
    // nextcloud-stack and db-backup-stack are no longer in the CDK app.
    // DeletionPolicy on their resources is Retain, so delete-stack leaves
    // the instance, users, secrets, and bucket. The deploy workflow removes
    // those exact names. DescribeStacks is already granted on every stack.
    new iam.PolicyStatement({
      sid: "DeleteRetiredNextcloudStacks",
      actions: [
        "cloudformation:DeleteStack",
        "cloudformation:UpdateTerminationProtection",
      ],
      resources: [
        `arn:aws:cloudformation:${CONFIG.region}:${CONFIG.account}:stack/nextcloud-stack/*`,
        `arn:aws:cloudformation:${CONFIG.region}:${CONFIG.account}:stack/db-backup-stack/*`,
      ],
    }),
    // Lightsail authorizes DeleteInstance on the instance UUID, not the
    // name, so the resource is Instance/*. The script passes
    // --instance-name nextcloud and refuses any other name.
    new iam.PolicyStatement({
      sid: "DeleteRetiredNextcloudInstance",
      actions: ["lightsail:DeleteInstance"],
      resources: [
        `arn:aws:lightsail:${CONFIG.region}:${CONFIG.account}:Instance/*`,
      ],
    }),
    // GetInstance does not support a resource ARN. The other reads are the
    // same: Lightsail authorizes them on *.
    new iam.PolicyStatement({
      sid: "ReadRetiredNextcloudLightsail",
      actions: [
        "lightsail:GetInstance",
        "lightsail:GetInstanceSnapshot",
        "lightsail:GetInstanceSnapshots",
        "lightsail:GetStaticIp",
        "lightsail:GetDisk",
        "lightsail:GetDisks",
      ],
      resources: ["*"],
    }),
    new iam.PolicyStatement({
      sid: "DeleteRetiredNextcloudSnapshots",
      actions: ["lightsail:DeleteInstanceSnapshot"],
      resources: [
        `arn:aws:lightsail:${CONFIG.region}:${CONFIG.account}:InstanceSnapshot/*`,
      ],
    }),
    new iam.PolicyStatement({
      sid: "ReleaseRetiredNextcloudStaticIp",
      actions: ["lightsail:DetachStaticIp", "lightsail:ReleaseStaticIp"],
      resources: [
        `arn:aws:lightsail:${CONFIG.region}:${CONFIG.account}:StaticIp/*`,
      ],
    }),
    new iam.PolicyStatement({
      sid: "DetachRetiredNextcloudDisks",
      actions: ["lightsail:DetachDisk"],
      resources: [
        `arn:aws:lightsail:${CONFIG.region}:${CONFIG.account}:Disk/*`,
      ],
    }),
    new iam.PolicyStatement({
      sid: "DeleteRetiredNextcloudUsers",
      actions: [
        "iam:GetUser",
        "iam:ListAccessKeys",
        "iam:DeleteAccessKey",
        "iam:ListUserPolicies",
        "iam:DeleteUserPolicy",
        "iam:ListAttachedUserPolicies",
        "iam:DeleteUser",
        "iam:ListGroupsForUser",
        "iam:RemoveUserFromGroup",
        "iam:DeleteLoginProfile",
      ],
      resources: [
        `arn:aws:iam::${CONFIG.account}:user/nextcloud-instance`,
        `arn:aws:iam::${CONFIG.account}:user/nextcloud-db-backup-user`,
        `arn:aws:iam::${CONFIG.account}:group/*`,
      ],
    }),
    new iam.PolicyStatement({
      sid: "DetachRetiredNextcloudUserPolicies",
      actions: ["iam:DetachUserPolicy"],
      resources: [
        `arn:aws:iam::${CONFIG.account}:user/nextcloud-instance`,
        `arn:aws:iam::${CONFIG.account}:user/nextcloud-db-backup-user`,
        `arn:aws:iam::${CONFIG.account}:policy/*`,
      ],
    }),
    new iam.PolicyStatement({
      sid: "DeleteRetiredNextcloudSecrets",
      actions: ["secretsmanager:DescribeSecret", "secretsmanager:DeleteSecret"],
      resources: [
        `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:nextcloud/runtime-*`,
        `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:nextcloud/images-*`,
        `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:nextcloud-db-backup-user-secret-key-*`,
      ],
    }),
    new iam.PolicyStatement({
      sid: "EmptyRetiredNextcloudBackupBucket",
      actions: [
        "s3:ListBucket",
        "s3:GetBucketLocation",
        "s3:GetBucketVersioning",
        "s3:ListBucketMultipartUploads",
      ],
      resources: ["arn:aws:s3:::nextcloud-glacier-backups-thonbecker"],
    }),
    new iam.PolicyStatement({
      sid: "DeleteRetiredNextcloudBackupObjects",
      actions: ["s3:DeleteObject", "s3:AbortMultipartUpload"],
      resources: ["arn:aws:s3:::nextcloud-glacier-backups-thonbecker/*"],
    }),
    new iam.PolicyStatement({
      sid: "DeleteRetiredNextcloudBackupBucket",
      actions: ["s3:DeleteBucket"],
      resources: ["arn:aws:s3:::nextcloud-glacier-backups-thonbecker"],
    }),
    // Same check for personal-web-ip. The serving secret has no tunnel token.
    new iam.PolicyStatement({
      sid: "ReadPersonalSiteStackResources",
      actions: ["cloudformation:DescribeStackResource"],
      resources: [
        `arn:aws:cloudformation:${CONFIG.region}:${CONFIG.account}:stack/personal-site-stack/*`,
      ],
    }),
    new iam.PolicyStatement({
      sid: "ReadPersonalWebTunnelServing",
      actions: ["secretsmanager:GetSecretValue"],
      resources: [
        `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.personalSite.tunnelServingSecretName}-*`,
      ],
    }),
    new iam.PolicyStatement({
      sid: "EcrAuthForSearxng",
      actions: ["ecr:GetAuthorizationToken"],
      resources: ["*"],
    }),
    new iam.PolicyStatement({
      sid: "PushSearxngImage",
      actions: [
        "ecr:BatchCheckLayerAvailability",
        "ecr:CompleteLayerUpload",
        "ecr:InitiateLayerUpload",
        "ecr:UploadLayerPart",
        "ecr:PutImage",
        "ecr:DescribeRepositories",
        "ecr:DescribeImages",
      ],
      resources: [
        `arn:aws:ecr:${CONFIG.region}:${CONFIG.account}:repository/${CONFIG.searxng.repositoryName}`,
      ],
    }),
    new iam.PolicyStatement({
      sid: "ReadSearxngSecret",
      actions: ["secretsmanager:GetSecretValue"],
      resources: [
        `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.searxng.secretName}-*`,
      ],
    }),
    // The container deploy injects the tunnel token. There is no instance
    // reader on this service. The serving secret has no token. This role
    // cannot write the serving flag; that flip stays a hand edit.
    new iam.PolicyStatement({
      sid: "ReadSearxngTunnelSecrets",
      actions: ["secretsmanager:GetSecretValue"],
      resources: [
        `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.searxng.tunnelSecretName}-*`,
        `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.searxng.tunnelServingSecretName}-*`,
      ],
    }),
    new iam.PolicyStatement({
      sid: "WriteSearxngTunnelToken",
      actions: [
        "secretsmanager:DescribeSecret",
        "secretsmanager:PutSecretValue",
      ],
      resources: [
        `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.searxng.tunnelSecretName}-*`,
      ],
    }),
    // The host timer reads the token with the instance user. This role
    // writes it from create_tunnel.py. It cannot read the bot token.
    new iam.PolicyStatement({
      sid: "WriteHomeassistantTunnelToken",
      actions: [
        "secretsmanager:DescribeSecret",
        "secretsmanager:GetSecretValue",
        "secretsmanager:PutSecretValue",
      ],
      resources: [
        `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.homeassistant.tunnelSecretName}-*`,
      ],
    }),
    // Lightsail's IAM model does not reliably support resource-level ARNs
    // for these deploy/read actions. The container deploy scripts call them.
    new iam.PolicyStatement({
      sid: "DeployLightsailContainers",
      actions: [
        "lightsail:GetContainerServices",
        "lightsail:CreateContainerServiceDeployment",
        "lightsail:UpdateContainerService",
        "lightsail:GetCertificates",
      ],
      resources: ["*"],
    }),
    new iam.PolicyStatement({
      sid: "PushEnteMuseumImage",
      actions: [
        "ecr:BatchCheckLayerAvailability",
        "ecr:CompleteLayerUpload",
        "ecr:InitiateLayerUpload",
        "ecr:UploadLayerPart",
        "ecr:PutImage",
        "ecr:DescribeRepositories",
        "ecr:DescribeImages",
      ],
      resources: [
        `arn:aws:ecr:${CONFIG.region}:${CONFIG.account}:repository/${CONFIG.ente.repositoryName}`,
      ],
    }),
    new iam.PolicyStatement({
      sid: "ReadEnteSecrets",
      actions: ["secretsmanager:GetSecretValue"],
      resources: [
        `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.ente.runtimeSecretName}-*`,
        `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.ente.s3SecretName}-*`,
      ],
    }),
    // The photos object bucket is intentionally absent. A web publish must
    // not be able to delete encrypted photo objects.
    new iam.PolicyStatement({
      sid: "PublishEntePhotosWeb",
      actions: [
        "s3:ListBucket",
        "s3:GetBucketLocation",
        "s3:GetObject",
        "s3:PutObject",
        "s3:DeleteObject",
      ],
      resources: [
        `arn:aws:s3:::${CONFIG.ente.webBucketName}`,
        `arn:aws:s3:::${CONFIG.ente.webBucketName}/*`,
      ],
    }),
    new iam.PolicyStatement({
      sid: "InvalidateEntePhotosWeb",
      actions: ["cloudfront:CreateInvalidation"],
      resources: [enteStack.photosDistribution.distributionArn],
    }),
    new iam.PolicyStatement({
      sid: "PushMailcowMcpImage",
      actions: [
        "ecr:BatchCheckLayerAvailability",
        "ecr:CompleteLayerUpload",
        "ecr:InitiateLayerUpload",
        "ecr:UploadLayerPart",
        "ecr:PutImage",
        "ecr:DescribeRepositories",
        "ecr:DescribeImages",
        "ecr:BatchGetImage",
        "ecr:GetDownloadUrlForLayer",
      ],
      resources: [
        `arn:aws:ecr:${CONFIG.region}:${CONFIG.account}:repository/${CONFIG.mailcow.mcpRepositoryName}`,
      ],
    }),
    new iam.PolicyStatement({
      sid: "PublishMailcowMcpImageSecret",
      actions: [
        "secretsmanager:DescribeSecret",
        "secretsmanager:PutSecretValue",
      ],
      resources: [
        `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.mailcow.mcpImageSecretName}-*`,
      ],
    }),
  ],
});

const personalSiteStack = new PersonalSiteStack(app, "personal-site-stack", {
  env,
  terminationProtection: true,
  servicesUser: iamStack.user,
});
personalSiteStack.addStackDependency(iamStack);
personalSiteStack.addDependency(ssmStack);

// personal-web has no CDK app. Its CI publishes the static site and the jar.
new GithubOidcStack(app, "personal-web-github-oidc-stack", {
  env,
  terminationProtection: true,
  repository: "SnapPetal/personal-web",
  repositoryIds: { ownerId: "6395602", repoId: "929186278" },
  environment: "production",
  roleName: "GitHubActionsPersonalWebProdDeploy",
  providerArn: `arn:aws:iam::${CONFIG.account}:oidc-provider/token.actions.githubusercontent.com`,
  policyStatements: [
    new iam.PolicyStatement({
      sid: "ReadPersonalSiteStack",
      actions: ["cloudformation:DescribeStacks"],
      resources: [
        `arn:aws:cloudformation:${CONFIG.region}:${CONFIG.account}:stack/personal-site-stack/*`,
      ],
    }),
    new iam.PolicyStatement({
      sid: "PublishPersonalSite",
      actions: [
        "s3:ListBucket",
        "s3:GetBucketLocation",
        "s3:GetObject",
        "s3:PutObject",
        "s3:DeleteObject",
      ],
      resources: [
        `arn:aws:s3:::${CONFIG.personalSite.webBucketName}`,
        `arn:aws:s3:::${CONFIG.personalSite.webBucketName}/*`,
      ],
    }),
    new iam.PolicyStatement({
      sid: "UploadPersonalSiteJar",
      actions: ["s3:ListBucket", "s3:GetObject", "s3:PutObject"],
      resources: [
        `arn:aws:s3:::${CONFIG.personalSite.releaseBucketName}`,
        `arn:aws:s3:::${CONFIG.personalSite.releaseBucketName}/*`,
      ],
    }),
    new iam.PolicyStatement({
      sid: "InvalidatePersonalSite",
      actions: ["cloudfront:CreateInvalidation"],
      resources: [personalSiteStack.distribution.distributionArn],
    }),
  ],
});

// The GitHub role does not call Organizations. CloudFormation creates the
// member account with the CDK bootstrap execution role
// (cdk-hnb659fds-cfn-exec-role-*), which is not defined in this repo.
new OrganizationStack(app, ORGANIZATION_STACK_NAME, {
  env,
  processedMediaBucketArn: cdnStack.processedMediaBucket.bucketArn,
  vectorBucketArn: s3VectorsStack.vectorBucketArn,
  distributionArns: [
    cdnStack.distribution.distributionArn,
    enteStack.photosDistribution.distributionArn,
    personalSiteStack.distribution.distributionArn,
  ],
  certificateArns: [
    cdnStack.certificate.certificateArn,
    enteStack.webCertificate.certificateArn,
    personalSiteStack.certificate.certificateArn,
  ],
  cloudFrontFunctionArns: [
    enteStack.webRewrite.functionArn,
    personalSiteStack.webRewrite.functionArn,
  ],
  alertTopicArn: monitoringStack.alertTopic.topicArn,
  monitorFunctionArn: monitoringStack.monitorFunction.functionArn,
  monitorLogGroupName: monitoringStack.monitorLogGroup.logGroupName,
});
