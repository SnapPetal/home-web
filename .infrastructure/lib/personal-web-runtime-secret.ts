import * as fs from "fs";
import * as path from "path";
import { CONFIG } from "./config";

const stackPath = path.join(__dirname, "personal-site-stack.ts");
const scriptPath = path.join(
  __dirname,
  "../personal-site/drop_runtime_nextcloud_keys.py",
);
const deployWorkflowPath = path.join(
  __dirname,
  "../../.github/workflows/deploy.yml",
);
const githubRolePath = path.join(__dirname, "../bin/homeweb.ts");

let checked = false;

/**
 * Synth fails if a deploy would let CloudFormation republish
 * personal-web/runtime, or if the live-key cleanup can write any other secret.
 */
export function assertPersonalWebRuntimeSecretStays(): void {
  if (checked) {
    return;
  }
  const stack = fs.readFileSync(stackPath, "utf8");
  const script = fs.readFileSync(scriptPath, "utf8");
  const deploy = fs.readFileSync(deployWorkflowPath, "utf8");
  const role = fs.readFileSync(githubRolePath, "utf8");
  for (const line of [
    'dbHost: "REPLACE_ME"',
    'dbPort: "5432"',
    'dbName: "dbmaster"',
    'dbUser: "REPLACE_ME"',
    'dbPassword: "REPLACE_ME"',
    'awsAccessKeyId: "REPLACE_ME"',
    'awsSecretAccessKey: "REPLACE_ME"',
    "awsRegion: CONFIG.region",
    'nextcloudUsername: "REPLACE_ME"',
    'nextcloudAppPassword: "REPLACE_ME"',
    'cfAccessIssuer: "REPLACE_ME"',
    'cfAccessAudience: "REPLACE_ME"',
    'cfAccessAdminEmail: "thon.becker@gmail.com"',
    'perenualApiKey: "REPLACE_ME"',
    'posthogEnabled: "false"',
    'posthogApiKey: ""',
    'posthogProjectToken: ""',
    'originCert: "REPLACE_ME"',
    'originKey: "REPLACE_ME"',
    'cutoverReady: "no"',
    'generateStringKey: "generatedUnused"',
    "excludePunctuation: true",
    "passwordLength: 32",
  ]) {
    if (!stack.includes(line)) {
      throw new Error(
        `personal-web/runtime SecretStringTemplate must stay unchanged (${line}). A change publishes a new secret version.`,
      );
    }
  }
  for (const needle of [
    CONFIG.account,
    CONFIG.region,
    CONFIG.personalSite.runtimeSecretName,
    "nextcloudUsername",
    "nextcloudAppPassword",
    "get-secret-value",
    "put-secret-value",
  ]) {
    if (!script.includes(needle)) {
      throw new Error(`drop_runtime_nextcloud_keys.py must mention ${needle}`);
    }
  }
  for (const forbidden of [
    "rotate-secret",
    "update-secret",
    "delete-secret",
    "create-secret",
  ]) {
    if (script.includes(forbidden)) {
      throw new Error(
        `drop_runtime_nextcloud_keys.py must not call ${forbidden}`,
      );
    }
  }
  const scriptName = "personal-site/drop_runtime_nextcloud_keys.py";
  const scriptAt = deploy.indexOf(scriptName);
  const oidcAt = deploy.indexOf(
    "pnpm cdk deploy github-oidc-stack --exclusively --require-approval never",
  );
  if (scriptAt < 0 || oidcAt < 0 || scriptAt < oidcAt) {
    throw new Error(
      "deploy.yml must drop the live Nextcloud keys after github-oidc-stack deploys",
    );
  }
  const start = role.indexOf('sid: "DropPersonalWebNextcloudKeys"');
  const nextSid = role.indexOf("sid:", start + 10);
  const block = role.slice(start, nextSid);
  if (start < 0 || nextSid < 0) {
    throw new Error(
      "GitHubActionsHomeWebProdDeploy is missing DropPersonalWebNextcloudKeys",
    );
  }
  for (const needle of [
    "secretsmanager:GetSecretValue",
    "secretsmanager:PutSecretValue",
    "CONFIG.personalSite.runtimeSecretName",
  ]) {
    if (!block.includes(needle)) {
      throw new Error(
        `DropPersonalWebNextcloudKeys must allow ${needle} on personal-web/runtime`,
      );
    }
  }
  for (const forbidden of [
    "RotateSecret",
    "UpdateSecret",
    "DeleteSecret",
    "CreateSecret",
  ]) {
    if (block.includes(forbidden)) {
      throw new Error(
        `DropPersonalWebNextcloudKeys must not allow ${forbidden}`,
      );
    }
  }
  checked = true;
}
