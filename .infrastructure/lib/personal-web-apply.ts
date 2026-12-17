import * as fs from "fs";
import * as path from "path";
import { CONFIG } from "./config";

const applyScriptPath = path.join(
  __dirname,
  "../personal-site/personal-web-apply.sh",
);
const reconcileHostScriptPath = path.join(
  __dirname,
  "../personal-site/reconcile-host.sh",
);
const cloudflaredScriptPath = path.join(
  __dirname,
  "../personal-site/install-cloudflared.sh",
);
const pushScriptPath = path.join(__dirname, "../personal-site/push-apply.sh");
const sharedPushScriptPath = path.join(__dirname, "../ssm/push-apply.sh");
const deployWorkflowPath = path.join(
  __dirname,
  "../../.github/workflows/deploy.yml",
);
const personalWebRoleSnapshotPath = path.join(
  __dirname,
  "../github-deploy-access/live/GitHubActionsPersonalWebProdDeploy.json",
);

let checked = false;

/**
 * The apply script as stored in git. Placeholders are filled by user data
 * and by the SSM document. It must not mention Nextcloud: the running host
 * originally had an older copy that wrote PERSONAL_NEXTCLOUD_* into the env file.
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

/** Host reconciliation script shared by first-boot user data and SSM apply. */
export function reconcileHostSource(): string {
  const raw = fs
    .readFileSync(reconcileHostScriptPath, "utf8")
    .replace(/\s+$/, "");
  for (const token of [
    "__APP_DOMAIN__",
    "__BOOKING_DOMAIN__",
    "__APEX_DOMAIN__",
  ]) {
    if (!raw.includes(token)) {
      throw new Error(`reconcile-host.sh is missing ${token}`);
    }
  }
  if (
    raw.includes("\nRECONCILE_HOST_EOF\n") ||
    raw.startsWith("RECONCILE_HOST_EOF\n")
  ) {
    throw new Error(
      "reconcile-host.sh contains a heredoc delimiter used to run it",
    );
  }
  return raw;
}

/** Placeholders replaced for reconcile-host.sh. */
export function renderReconcileHostScript(): string {
  const rendered = [
    ["__APP_DOMAIN__", CONFIG.personalSite.appDomainName],
    ["__BOOKING_DOMAIN__", CONFIG.personalSite.bookingDomainName],
    ["__APEX_DOMAIN__", CONFIG.personalSite.apexDomainName],
  ].reduce(
    (script, [token, value]) => script.split(token).join(value),
    reconcileHostSource(),
  );
  if (rendered.includes("__")) {
    throw new Error("reconcile-host.sh has an unsubstituted placeholder");
  }
  return `${rendered}\n`;
}

/** Validated install-cloudflared.sh shared by first-boot user data and SSM apply. */
export function cloudflaredInstallSource(): string {
  const raw = fs
    .readFileSync(cloudflaredScriptPath, "utf8")
    .replace(/\s+$/, "");
  if (
    !raw.includes(CONFIG.personalSite.tunnelSecretName) ||
    !raw.includes(CONFIG.region) ||
    !raw.includes(`cloudflared_version=${CONFIG.cloudflaredVersion}`)
  ) {
    throw new Error(
      `install-cloudflared.sh must reference the tunnel secret name, the stack region, and cloudflared_version=${CONFIG.cloudflaredVersion}`,
    );
  }
  if (
    raw.includes("\nCLOUDFLARED_EOF\n") ||
    raw.startsWith("CLOUDFLARED_EOF\n")
  ) {
    throw new Error(
      "install-cloudflared.sh contains a heredoc delimiter used to run it",
    );
  }
  return raw;
}

/**
 * Shell the Homeweb-PersonalWebApply SSM document runs on the personal-web
 * hybrid node. Reconciles swap, Adoptium JRE, nginx, systemd units/timers,
 * pinned cloudflared, and /usr/local/sbin/personal-web-apply, then applies.
 */
export function personalWebApplyInstallCommand(): string {
  const applyScript = renderPersonalWebApplyScript().replace(/\s+$/, "");
  const reconcileScript = renderReconcileHostScript().replace(/\s+$/, "");
  const cloudflaredScript = cloudflaredInstallSource();
  return [
    "#!/bin/bash",
    "set -euo pipefail",
    "install -d /usr/local/sbin",
    "cat > /usr/local/sbin/personal-web-apply <<'PERSONAL_WEB_APPLY_EOF'",
    applyScript,
    "PERSONAL_WEB_APPLY_EOF",
    "chmod 755 /usr/local/sbin/personal-web-apply",
    "bash -s <<'RECONCILE_HOST_EOF'",
    reconcileScript,
    "RECONCILE_HOST_EOF",
    "bash -s <<'CLOUDFLARED_EOF'",
    cloudflaredScript,
    "CLOUDFLARED_EOF",
    "/usr/local/sbin/personal-web-apply",
    // Clean up legacy manual /opt/java tarball directory once the JVM has moved
    // to the Adoptium apt package /usr/lib/jvm/temurin-25-jre-amd64.
    "if [ -d /opt/java ] && [ ! -L /opt/java ] && [ -x /usr/lib/jvm/temurin-25-jre-amd64/bin/java ] && ! pgrep -f '/opt/java/bin/java' >/dev/null 2>&1; then",
    "  rm -rf /opt/java",
    "fi",
    "",
  ].join("\n");
}

/**
 * Lightweight shell the Homeweb-PersonalWebDeploy SSM document runs when
 * triggered by SnapPetal/personal-web CI right after uploading a new jar.
 * Runs personal-web-apply synchronously under its flock lock and exits
 * non-zero if startup fails or a previously rolled-back SHA is retried.
 */
export function personalWebDeployCommand(): string {
  return [
    "#!/bin/bash",
    "set -euo pipefail",
    "PERSONAL_WEB_FAIL_ON_SKIPPED_SHA=1 /usr/local/sbin/personal-web-apply",
    "",
  ].join("\n");
}

/**
 * Synth fails if the deploy workflow, push script, or app deploy role drift
 * from the document names. User data does not re-run, so Homeweb-PersonalWebApply
 * is the host update path and Homeweb-PersonalWebDeploy is the app deploy trigger.
 */
export function assertPersonalWebApplyDeployWiring(): void {
  if (checked) {
    return;
  }
  const applyName = CONFIG.personalSite.applyDocumentName;
  const deployName = CONFIG.personalSite.deployDocumentName;
  const push = fs.readFileSync(pushScriptPath, "utf8");
  const sharedPush = fs.readFileSync(sharedPushScriptPath, "utf8");
  const deploy = fs.readFileSync(deployWorkflowPath, "utf8");
  const appRole = fs.readFileSync(personalWebRoleSnapshotPath, "utf8");
  if (!push.includes(applyName) || !deploy.includes(applyName)) {
    throw new Error(
      "push-apply.sh and deploy.yml must name the personal-web apply document",
    );
  }
  if (!appRole.includes(`document/${deployName}`)) {
    throw new Error(
      "GitHubActionsPersonalWebProdDeploy.json must scope ssm:SendCommand to Homeweb-PersonalWebDeploy",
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
    deploy.includes("StartSession") ||
    appRole.includes("StartSession")
  ) {
    throw new Error("personal-web apply/deploy must not start a session");
  }
  const command = personalWebApplyInstallCommand();
  if (command.includes("PERSONAL_NEXTCLOUD") || /nextcloud/i.test(command)) {
    throw new Error(
      "personal-web apply install command must not mention Nextcloud",
    );
  }
  checked = true;
}
