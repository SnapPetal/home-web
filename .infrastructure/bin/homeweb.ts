#!/usr/bin/env node
import * as cdk from "aws-cdk-lib";
import { CdnWebStack } from "../lib/cdnweb-stack";
import { IamStack } from "../lib/iam-stack";
import { EnteStack } from "../lib/ente-stack";
import { S3VectorsStack } from "../lib/s3-vectors-stack";
import { SearxngStack } from "../lib/searxng-stack";
import { VaultwardenStack } from "../lib/vaultwarden-stack";
import { PersonalSiteStack } from "../lib/personal-site-stack";
import {
  PERSONAL_DATABASE_STACK_NAME,
  PersonalDatabaseStack,
} from "../lib/personal-database-stack";
import { SsmStack } from "../lib/ssm-stack";
import { HomeassistantStack } from "../lib/homeassistant-stack";
import { N8nStack } from "../lib/n8n-stack";
import {
  USER_ACCESS_STACK_NAME,
  UserAccessStack,
} from "../lib/user-access-stack";
import { CONFIG } from "../lib/config";
import {
  BUDGET_STACK_NAME,
  BudgetStack,
  assertPersonalBudgetStack,
} from "../lib/budget-alerts";
import {
  DAILY_HEALTH_STACK_NAME,
  DailyHealthStack,
} from "../lib/daily-health-stack";
import { assertPersonalWebRuntimeSecretStays } from "../lib/personal-web-runtime-secret";

assertPersonalBudgetStack();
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

new EnteStack(app, "ente-stack", { env });

new SearxngStack(app, "searxng-stack", { env });

const ssmStack = new SsmStack(app, "ssm-stack", { env });

const vaultwardenStack = new VaultwardenStack(app, "vaultwarden-stack", {
  env,
  terminationProtection: true,
});
vaultwardenStack.addStackDependency(ssmStack);

const homeassistantStack = new HomeassistantStack(app, "homeassistant-stack", {
  env,
  terminationProtection: true,
});
homeassistantStack.addStackDependency(ssmStack);

const n8nStack = new N8nStack(app, "n8n-stack", {
  env,
  terminationProtection: true,
});
n8nStack.addStackDependency(ssmStack);

// Existing Lightsail Postgres. Adopt it with `cdk import`. Do not deploy
// this stack before that import. See PersonalDatabaseStack.
new PersonalDatabaseStack(app, PERSONAL_DATABASE_STACK_NAME, {
  env,
  terminationProtection: true,
});

new S3VectorsStack(app, "s3-vectors-stack", {
  env,
  user: iamStack.user,
});

const personalSiteStack = new PersonalSiteStack(app, "personal-site-stack", {
  env,
  terminationProtection: true,
  servicesUser: iamStack.user,
});
personalSiteStack.addStackDependency(iamStack);
personalSiteStack.addStackDependency(ssmStack);

// Human and CLI IAM access (thonbecker admin, jadenbecker server operator,
// and CLI readonly user with assumable agent operator role).
new UserAccessStack(app, USER_ACCESS_STACK_NAME, {
  env,
  terminationProtection: true,
});

// Personal Budget ($135, ACTUAL 60% and 100% email) is its own stack so a
// reconcile is independent of service deployments.
new BudgetStack(app, BUDGET_STACK_NAME, { env });

// Daily read-only Lightsail + SSM infrastructure health check (issues-only SNS).
new DailyHealthStack(app, DAILY_HEALTH_STACK_NAME, { env });
