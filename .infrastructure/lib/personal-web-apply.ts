import * as fs from "fs";
import * as path from "path";
import { CONFIG } from "./config";

const applyScriptPath = path.join(
  __dirname,
  "../personal-site/personal-web-apply.sh",
);
const pushScriptPath = path.join(__dirname, "../personal-site/push-apply.sh");
const sharedPushScriptPath = path.join(__dirname, "../ssm/push-apply.sh");
const deployWorkflowPath = path.join(
  __dirname,
  "../../.github/workflows/deploy.yml",
);

let checked = false;

/**
 * The apply script as stored in git. Placeholders are filled by user data
 * and by the SSM document. It must not mention Nextcloud: the running host
 * still has an older copy that writes PERSONAL_NEXTCLOUD_* into the env file.
 */
export function personalWebApplySource(): string {
  const raw = fs.readFileSync(applyScriptPath, "utf8").replace(/\s+$/, "");
  if (raw.includes("PERSONAL_NEXTCLOUD") || /nextcloud/i.test(raw)) {
    throw new Error(
      "personal-web-apply.sh must not mention Nextcloud or PERSONAL_NEXTCLOUD_",
    );
  }
  for (const token of [
    "__RUNTIME_SECRET_ID__",
    "__AWS_REGION__",
    "__RELEASE_BUCKET__",
    "__MEDIACONVERT_ROLE_ARN__",
  ]) {
    if (!raw.includes(token)) {
      throw new Error(`personal-web-apply.sh is missing ${token}`);
    }
  }
  if (
    raw.includes("\nEOF\n") ||
    raw.includes("\nPERSONAL_WEB_APPLY_EOF\n") ||
    raw.startsWith("EOF\n") ||
    raw.startsWith("PERSONAL_WEB_APPLY_EOF\n")
  ) {
    throw new Error(
      "personal-web-apply.sh contains a heredoc delimiter used to install it",
    );
  }
  return raw;
}

/** Placeholders replaced. This is the script the host should run. */
export function renderPersonalWebApplyScript(): string {
  const rendered = [
    ["__RUNTIME_SECRET_ID__", CONFIG.personalSite.runtimeSecretName],
    ["__RELEASE_BUCKET__", CONFIG.personalSite.releaseBucketName],
    ["__AWS_REGION__", CONFIG.region],
    ["__MEDIACONVERT_ROLE_ARN__", CONFIG.personalSite.mediaConvertRoleArn],
  ].reduce(
    (script, [token, value]) => script.split(token).join(value),
    personalWebApplySource(),
  );
  if (rendered.includes("__")) {
    throw new Error("personal-web-apply.sh has an unsubstituted placeholder");
  }
  return `${rendered}\n`;
}

/**
 * Shell the SSM document runs on the personal-web hybrid node.
 * Overwrites /usr/local/sbin/personal-web-apply and runs it once.
 */
export function personalWebApplyInstallCommand(): string {
  const script = renderPersonalWebApplyScript().replace(/\s+$/, "");
  return [
    "#!/bin/bash",
    "set -euo pipefail",
    "install -d /usr/local/sbin",
    "cat > /usr/local/sbin/personal-web-apply <<'PERSONAL_WEB_APPLY_EOF'",
    script,
    "PERSONAL_WEB_APPLY_EOF",
    "chmod 755 /usr/local/sbin/personal-web-apply",
    "systemctl start personal-web-apply.service",
    "",
  ].join("\n");
}

/**
 * Synth fails if the deploy workflow or the push script drift from the
 * document name. User data does not re-run, so this command is the update.
 */
export function assertPersonalWebApplyDeployWiring(): void {
  if (checked) {
    return;
  }
  const name = CONFIG.personalSite.applyDocumentName;
  const push = fs.readFileSync(pushScriptPath, "utf8");
  const sharedPush = fs.readFileSync(sharedPushScriptPath, "utf8");
  const deploy = fs.readFileSync(deployWorkflowPath, "utf8");
  if (!push.includes(name) || !deploy.includes(name)) {
    throw new Error(
      "push-apply.sh and deploy.yml must name the personal-web apply document",
    );
  }
  if (!push.includes("../ssm/push-apply.sh")) {
    throw new Error(
      "personal-site/push-apply.sh must delegate to ssm/push-apply.sh",
    );
  }
  if (!push.includes(`"${CONFIG.personalSite.instanceName}"`)) {
    throw new Error(
      "personal-site/push-apply.sh must target the personal-web instance",
    );
  }
  if (!deploy.includes("personal-site/push-apply.sh")) {
    throw new Error("deploy.yml must run personal-site/push-apply.sh");
  }
  if (!sharedPush.includes('iid.startswith("mi-")')) {
    throw new Error(
      "ssm/push-apply.sh must refuse instance ids other than mi-",
    );
  }
  if (!sharedPush.includes("tag:Name,Values=${instance_name}")) {
    throw new Error("ssm/push-apply.sh must select the requested Name tag");
  }
  if (!sharedPush.includes("tag:HomewebSsmHost,Values=yes")) {
    throw new Error("ssm/push-apply.sh must require the HomewebSsmHost tag");
  }
  if (
    push.includes("StartSession") ||
    sharedPush.includes("StartSession") ||
    deploy.includes("StartSession")
  ) {
    throw new Error("personal-web apply push must not start a session");
  }
  const command = personalWebApplyInstallCommand();
  if (command.includes("PERSONAL_NEXTCLOUD") || /nextcloud/i.test(command)) {
    throw new Error(
      "personal-web apply install command must not mention Nextcloud",
    );
  }
  checked = true;
}
