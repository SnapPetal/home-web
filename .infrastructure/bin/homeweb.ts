#!/usr/bin/env node
import * as cdk from "aws-cdk-lib";
import { CdnWebStack } from "../lib/cdnweb-stack";
import { IamStack } from "../lib/iam-stack";
import { EnteStack } from "../lib/ente-stack";
import { S3VectorsStack } from "../lib/s3-vectors-stack";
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
vaultwardenStack.addStackDependency(ssmStack);

const onlyofficeStack = new OnlyofficeStack(app, "onlyoffice-stack", {
  env,
  terminationProtection: true,
});
onlyofficeStack.addStackDependency(ssmStack);

const opencloudStack = new OpencloudStack(app, "opencloud-stack", {
  env,
  terminationProtection: true,
});
opencloudStack.addStackDependency(ssmStack);

const mailcowStack = new MailcowStack(app, "mailcow-stack", {
  env,
  terminationProtection: true,
});
mailcowStack.addStackDependency(ssmStack);

const homeassistantStack = new HomeassistantStack(app, "homeassistant-stack", {
  env,
  terminationProtection: true,
});
homeassistantStack.addStackDependency(ssmStack);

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

// The roles are imported by github-deploy-access. Keep the legacy stacks
// as metadata-only placeholders and keep existing distribution exports stable.
const oldGithubOidcStack = new cdk.Stack(app, "github-oidc-stack", {
  env,
  terminationProtection: true,
});
new cdk.CfnOutput(oldGithubOidcStack, "GithubDeployRoleArn", {
  value: `arn:aws:iam::${CONFIG.account}:role/GitHubActionsHomeWebProdDeploy`,
  description:
    'AWS_ROLE_TO_ASSUME secret on the GitHub "production" environment',
});
enteStack.exportValue(enteStack.photosDistribution.distributionId);

const personalSiteStack = new PersonalSiteStack(app, "personal-site-stack", {
  env,
  terminationProtection: true,
  servicesUser: iamStack.user,
});
personalSiteStack.addStackDependency(iamStack);
personalSiteStack.addStackDependency(ssmStack);

const oldPersonalWebOidcStack = new cdk.Stack(
  app,
  "personal-web-github-oidc-stack",
  {
    env,
    terminationProtection: true,
  },
);
new cdk.CfnOutput(oldPersonalWebOidcStack, "GithubDeployRoleArn", {
  value: `arn:aws:iam::${CONFIG.account}:role/GitHubActionsPersonalWebProdDeploy`,
  description:
    'AWS_ROLE_TO_ASSUME secret on the GitHub "production" environment',
});
personalSiteStack.exportValue(personalSiteStack.distribution.distributionId);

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
