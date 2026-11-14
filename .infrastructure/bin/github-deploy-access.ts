#!/usr/bin/env node
import * as cdk from "aws-cdk-lib";
import { CONFIG } from "../lib/config";
import { stackRecords } from "../lib/github-deploy-access/catalog";
import { GithubOidcProviderStack } from "../lib/github-deploy-access/oidc-provider";
import { LiveRoleStack } from "../lib/github-deploy-access/repo-deploy-access";

const app = new cdk.App();
const env = { account: CONFIG.account, region: CONFIG.region };

for (const record of stackRecords()) {
  if (record.provider) {
    new GithubOidcProviderStack(app, record.stackName, {
      env,
      terminationProtection: true,
    });
    continue;
  }
  if (!record.snapshot) {
    throw new Error(`${record.stackName} has no snapshot`);
  }
  new LiveRoleStack(app, record.stackName, {
    env,
    terminationProtection: true,
    snapshotFile: record.snapshot,
  });
}
