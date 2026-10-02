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

new DbBackupStack(app, "db-backup-stack", { env });

new SearxngStack(app, "searxng-stack", { env });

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
  // Direct calls from `.infrastructure/searxng/deploy.sh`. CDK deploys go
  // through the bootstrap roles; image push and the Lightsail deployment do not.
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
    // for these deploy/read actions.
    new iam.PolicyStatement({
      sid: "DeploySearxngContainer",
      actions: [
        "lightsail:GetContainerServices",
        "lightsail:CreateContainerServiceDeployment",
        "lightsail:UpdateContainerService",
        "lightsail:GetCertificates",
      ],
      resources: ["*"],
    }),
  ],
});

// personal-web has no CDK app; its CI only pushes the container image to ECR Public.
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
  ],
});
