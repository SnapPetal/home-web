#!/usr/bin/env node
import * as cdk from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import { CdnWebStack } from "../lib/cdnweb-stack";
import { IamStack } from "../lib/iam-stack";
import { EnteStack } from "../lib/ente-stack";
import { S3VectorsStack } from "../lib/s3-vectors-stack";
import { GithubOidcStack } from "../lib/github-oidc-stack";
import { SearxngStack } from "../lib/searxng-stack";
import { VaultwardenStack } from "../lib/vaultwarden-stack";
import { OpencloudMcpStack } from "../lib/opencloud-mcp-stack";
import { OpencloudStack } from "../lib/opencloud-stack";
import { OnlyofficeStack } from "../lib/onlyoffice-stack";
import { MailcowStack } from "../lib/mailcow-stack";
import { PersonalSiteStack } from "../lib/personal-site-stack";
import {
  PERSONAL_DATABASE_STACK_NAME,
  PersonalDatabaseStack,
} from "../lib/personal-database-stack";
import { SsmStack } from "../lib/ssm-stack";
import { HomeassistantStack } from "../lib/homeassistant-stack";
import { CONFIG } from "../lib/config";
import {
  BUDGET_STACK_NAME,
  BudgetStack,
  assertRetiredMonitoringScript,
} from "../lib/budget-alerts";
import { assertPersonalWebRuntimeSecretStays } from "../lib/personal-web-runtime-secret";

assertRetiredMonitoringScript();
assertPersonalWebRuntimeSecretStays();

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
new OpencloudMcpStack(app, "opencloud-mcp-stack", { env });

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

const githubOidcStack = new GithubOidcStack(app, "github-oidc-stack", {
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
    // User data does not re-run. Deploy sends this one document to the
    // personal-web hybrid node so /usr/local/sbin/personal-web-apply matches
    // the repo. Session Manager is not granted. DescribeInstanceInformation
    // and GetCommandInvocation do not support resource ARNs.
    new iam.PolicyStatement({
      sid: "SendPersonalWebApplyDocument",
      actions: ["ssm:SendCommand"],
      resources: [
        `arn:aws:ssm:${CONFIG.region}:${CONFIG.account}:document/${CONFIG.personalSite.applyDocumentName}`,
      ],
    }),
    new iam.PolicyStatement({
      sid: "SendPersonalWebApplyToPersonalWeb",
      actions: ["ssm:SendCommand"],
      resources: [
        `arn:aws:ssm:${CONFIG.region}:${CONFIG.account}:managed-instance/*`,
      ],
      conditions: {
        StringEquals: {
          [`ssm:resourceTag/${CONFIG.ssm.nameTagKey}`]:
            CONFIG.personalSite.instanceName,
          [`ssm:resourceTag/${CONFIG.ssm.markerTagKey}`]:
            CONFIG.ssm.markerTagValue,
        },
      },
    }),
    new iam.PolicyStatement({
      sid: "SendVaultwardenApplyDocument",
      actions: ["ssm:SendCommand"],
      resources: [
        `arn:aws:ssm:${CONFIG.region}:${CONFIG.account}:document/Homeweb-VaultwardenApply`,
      ],
    }),
    new iam.PolicyStatement({
      sid: "SendVaultwardenApplyToVaultwarden",
      actions: ["ssm:SendCommand"],
      resources: [
        `arn:aws:ssm:${CONFIG.region}:${CONFIG.account}:managed-instance/*`,
      ],
      conditions: {
        StringEquals: {
          "ssm:resourceTag/Name": "vaultwarden",
          "ssm:resourceTag/HomewebSsmHost": "yes",
        },
      },
    }),
    new iam.PolicyStatement({
      sid: "ReadPersonalWebApplyCommand",
      actions: ["ssm:DescribeInstanceInformation", "ssm:GetCommandInvocation"],
      resources: ["*"],
    }),
    // nextcloud-monitoring-stack is no longer in the app. cdk destroy cannot
    // see it. After organization-stack drops the import, the deploy workflow
    // switches Budgets off that topic and deletes the stack with the CLI.
    new iam.PolicyStatement({
      sid: "DeleteRetiredMonitoringStack",
      actions: [
        "cloudformation:DeleteStack",
        "cloudformation:UpdateTerminationProtection",
        "cloudformation:DescribeStackResources",
      ],
      resources: [
        `arn:aws:cloudformation:${CONFIG.region}:${CONFIG.account}:stack/nextcloud-monitoring-stack/*`,
      ],
    }),
    // ListExports and ListImports do not accept a stack ARN.
    new iam.PolicyStatement({
      sid: "ReadMonitoringStackExports",
      actions: ["cloudformation:ListExports", "cloudformation:ListImports"],
      resources: ["*"],
    }),
    // IAM authorizes the Budgets APIs as these two actions. DescribeBudgets,
    // DescribeNotificationsForBudget, and DescribeSubscribersForNotification
    // are ViewBudget. CreateSubscriber and DeleteSubscriber are ModifyBudget.
    // Personal Budget's limit and notifications are budget-stack. This
    // statement is the retire script's subscriber switch on other budgets.
    // The denied resource is this account's budgets, with no Region in the ARN.
    new iam.PolicyStatement({
      sid: "SwitchBudgetAlertsToEmail",
      actions: ["budgets:ViewBudget", "budgets:ModifyBudget"],
      resources: [`arn:aws:budgets::${CONFIG.account}:budget/*`],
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
    // SecretStringTemplate still contains the Nextcloud keys. Changing it
    // makes CloudFormation publish a new version and replace dbPassword and
    // the Origin CA material. This statement lets the deploy script copy the
    // live JSON back without those two keys. No rotate and no other secret.
    new iam.PolicyStatement({
      sid: "DropPersonalWebNextcloudKeys",
      actions: [
        "secretsmanager:GetSecretValue",
        "secretsmanager:PutSecretValue",
      ],
      resources: [
        `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.personalSite.runtimeSecretName}-*`,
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
    // writes it from create_tunnel.py.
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
        `arn:aws:ecr:${CONFIG.region}:${CONFIG.account}:repository/opencloud-mcp`,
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
        `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:opencloud/mcp-image-*`,
      ],
    }),
  ],
});

// Owner-approved persistent rotation permission, restricted to these existing
// secret ARNs. No wildcard secret suffix, new credential or database permission.
new iam.Policy(githubOidcStack, "SearxngCredentialRotation", {
  policyName: "SearxngCredentialRotationCdk",
  roles: [githubOidcStack.deployRole],
  statements: [new iam.PolicyStatement({
    sid: "RotateOnlyExistingSearxngCredentials",
    actions: ["secretsmanager:PutSecretValue", "secretsmanager:DescribeSecret"],
    resources: [
      "arn:aws:secretsmanager:us-east-1:664759038511:secret:searxng/secret-nNV0jz",
      "arn:aws:secretsmanager:us-east-1:664759038511:secret:searxng/cloudflare-tunnel-Xc1rZb",
    ],
    conditions: { StringEquals: { "aws:RequestedRegion": "us-east-1" } },
  })],
});

// Owner-approved read-only recovery checks. Deployment history cannot be
// scoped to a Lightsail service ARN; restrict that read to the existing region.
// Image reads are limited to this one existing repository. No new writes.
new iam.Policy(githubOidcStack, "SearxngRecoveryRead", {
  policyName: "SearxngRecoveryReadCdk",
  roles: [githubOidcStack.deployRole],
  statements: [
    new iam.PolicyStatement({
      sid: "ReadLightsailContainerDeploymentHistory",
      actions: ["lightsail:GetContainerServiceDeployments"],
      resources: ["*"],
      conditions: { StringEquals: { "aws:RequestedRegion": "us-east-1" } },
    }),
    new iam.PolicyStatement({
      sid: "ReadOnlySearxngImages",
      actions: ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"],
      resources: [
        "arn:aws:ecr:us-east-1:664759038511:repository/searxng",
      ],
    }),
  ],
});

// Owner-approved regional metric reads for automatic SearXNG capacity checks.
// This read action has no resource-level scope. No secret or mutation grants.
new iam.Policy(githubOidcStack, "SearxngCapacityRead", {
  policyName: "SearxngCapacityReadCdk",
  roles: [githubOidcStack.deployRole],
  statements: [new iam.PolicyStatement({
    sid: "ReadLightsailContainerMetrics",
    actions: ["lightsail:GetContainerServiceMetricData"],
    resources: ["*"],
    conditions: { StringEquals: { "aws:RequestedRegion": "us-east-1" } },
  })],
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

// Personal Budget ($135, ACTUAL 60% and 100% email) is its own stack so a
// reconcile is independent of service deployments.
new BudgetStack(app, BUDGET_STACK_NAME, { env });

// The retired bot stack remains deployed until its separate account cleanup.
// Preserve its imports so service deployments cannot remove in-use exports.
cdnStack.exportValue(cdnStack.processedMediaBucket.bucketArn);
s3VectorsStack.exportValue(s3VectorsStack.vectorBucketArn);
for (const stack of [cdnStack, personalSiteStack]) {
  stack.exportValue(stack.distribution.distributionId);
  stack.exportValue(stack.certificate.certificateArn);
}
enteStack.exportValue(enteStack.photosDistribution.distributionId);
enteStack.exportValue(enteStack.webCertificate.certificateArn);
enteStack.exportValue(enteStack.webRewrite.functionArn);
personalSiteStack.exportValue(personalSiteStack.webRewrite.functionArn);

