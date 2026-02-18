#!/usr/bin/env node
import * as cdk from "aws-cdk-lib";
import { CdnWebStack } from "../lib/cdnweb-stack";
import { IamStack } from "../lib/iam-stack";
import { NextcloudMonitoringStack } from "../lib/nextcloud-monitoring-stack";
import { EnteStack } from "../lib/ente-stack";

const app = new cdk.App();

const cdnStack = new CdnWebStack(app, "cdn-page-stack", {
  env: {
    account: "664759038511",
    region: "us-east-1",
  },
});

new IamStack(app, "iam-stack", {
  env: {
    account: "664759038511",
    region: "us-east-1",
  },
  processedMediaBucketArn: cdnStack.processedMediaBucket.bucketArn,
});

new NextcloudMonitoringStack(app, "nextcloud-monitoring-stack", {
  env: {
    account: "664759038511",
    region: "us-east-1",
  },
});

new EnteStack(app, "ente-stack", {
  env: {
    account: "664759038511",
    region: "us-east-1",
  },
});
