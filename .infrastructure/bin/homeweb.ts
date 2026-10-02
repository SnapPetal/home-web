#!/usr/bin/env node
import * as cdk from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import { CdnWebStack } from "../lib/cdnweb-stack";
import { IamStack } from "../lib/iam-stack";
import { NextcloudMonitoringStack } from "../lib/nextcloud-monitoring-stack";
import { EnteStack } from "../lib/ente-stack";
import { DbBackupStack } from "../lib/db-backup-stack";
import { S3VectorsStack } from "../lib/s3-vectors-stack";
import { NetdataStack } from "../lib/netdata-stack";
import { GithubOidcStack } from "../lib/github-oidc-stack";
import { SearxngStack } from "../lib/searxng-stack";
import { VaultwardenStack } from "../lib/vaultwarden-stack";
import { NextcloudStack } from "../lib/nextcloud-stack";
import { PersonalSiteStack } from "../lib/personal-site-stack";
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

new NetdataStack(app, "netdata-stack", {
  env,
  snsTopic: monitoringStack.alertTopic,
});

new EnteStack(app, "ente-stack", { env });

const dbBackupStack = new DbBackupStack(app, "db-backup-stack", { env });

new SearxngStack(app, "searxng-stack", { env });

new VaultwardenStack(app, "vaultwarden-stack", { env });

const nextcloudStack = new NextcloudStack(app, "nextcloud-stack", { env });
nextcloudStack.addStackDependency(dbBackupStack);

new S3VectorsStack(app, "s3-vectors-stack", {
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
  // Direct calls from the SearXNG and Ente deploy scripts.
  // CDK deploys go through the bootstrap roles; image push and the Lightsail
  // deployment do not. Vaultwarden and Nextcloud are Lightsail instances.
  // Their boot scripts read Secrets Manager with their own IAM users, not this role.
  additionalPolicyStatements: [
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
      resources: [`arn:aws:cloudfront::${CONFIG.account}:distribution/*`],
    }),
  ],
});

const personalSiteStack = new PersonalSiteStack(app, "personal-site-stack", {
  env,
});

// personal-web has no CDK app. Its CI publishes the static site and the jar.
// The ECR Public statements stay so a revert can still push the old image.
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
      sid: "EcrPublicLogin",
      actions: [
        "ecr-public:GetAuthorizationToken",
        "sts:GetServiceBearerToken",
      ],
      resources: ["*"],
    }),
    new iam.PolicyStatement({
      sid: "PushPersonalImage",
      actions: [
        "ecr-public:BatchCheckLayerAvailability",
        "ecr-public:CompleteLayerUpload",
        "ecr-public:InitiateLayerUpload",
        "ecr-public:UploadLayerPart",
        "ecr-public:PutImage",
      ],
      resources: [`arn:aws:ecr-public::${CONFIG.account}:repository/personal`],
    }),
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
