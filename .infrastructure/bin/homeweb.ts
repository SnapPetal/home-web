#!/usr/bin/env node
import * as cdk from "aws-cdk-lib";
import { CdnWebStack } from "../lib/cdnweb-stack";
import { MediaFileStack } from "../lib/mediaFile-stack";
import { IamStack } from "../lib/iam-stack";

const app = new cdk.App();

const cdnStack = new CdnWebStack(app, "cdn-page-stack", {
  env: {
    account: "664759038511",
    region: "us-east-1",
  },
});

new MediaFileStack(app, "media-file-api-stack", {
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
