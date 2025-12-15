#!/usr/bin/env node
import * as cdk from "aws-cdk-lib";
import { CdnWebStack } from "../lib/cdnweb-stack";
import { MediaFileStack } from "../lib/mediaFile-stack";

const app = new cdk.App();
new CdnWebStack(app, "cdn-page-stack", {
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
