#!/usr/bin/env node
import * as cdk from "aws-cdk-lib";
import { CdnWebStack } from "../lib/cdnweb-stack";
import { IamStack } from "../lib/iam-stack";
import { NextcloudMonitoringStack } from "../lib/nextcloud-monitoring-stack";
import { EnteStack } from "../lib/ente-stack";
import { DbBackupStack } from "../lib/db-backup-stack";
import { S3VectorsStack } from "../lib/s3-vectors-stack";
import { NetdataStack } from "../lib/netdata-stack";
import { CognitoStack } from "../lib/cognito-stack";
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

new S3VectorsStack(app, "s3-vectors-stack", {
  env,
  user: iamStack.user,
});

new CognitoStack(app, "cognito-stack", { env });
