import * as fs from "fs";
import * as path from "path";
import * as iam from "aws-cdk-lib/aws-iam";
import { CONFIG } from "./config";

const registerScriptPath = path.join(
  __dirname,
  "../ssm/register-ssm-hybrid.sh",
);
const createScriptPath = path.join(__dirname, "../ssm/create-activations.sh");
const pasteScriptPath = path.join(__dirname, "../ssm/print-paste.sh");

let scriptsChecked = false;

/**
 * Fail synth if the shell scripts drift from CONFIG. The scripts are not
 * generated, because the paste for an existing host has to stay a real file.
 */
function assertSsmScripts(): void {
  if (scriptsChecked) {
    return;
  }
  const register = fs.readFileSync(registerScriptPath, "utf8");
  const create = fs.readFileSync(createScriptPath, "utf8");
  const paste = fs.readFileSync(pasteScriptPath, "utf8");
  for (const host of CONFIG.ssm.hosts) {
    if (
      !register.includes(host) ||
      !create.includes(host) ||
      !paste.includes(host)
    ) {
      throw new Error(`SSM scripts must name ${host}`);
    }
  }
  if (
    register.includes("nextcloud") ||
    create.includes("nextcloud") ||
    paste.includes("nextcloud")
  ) {
    throw new Error("SSM scripts must not name the retired Nextcloud instance");
  }
  if (!register.includes("-register")) {
    throw new Error(
      "register-ssm-hybrid.sh must call amazon-ssm-agent -register",
    );
  }
  if (!register.includes(`--channel=${CONFIG.ssm.snapChannel}`)) {
    throw new Error(
      "register-ssm-hybrid.sh must install the stable snap channel",
    );
  }
  if (
    register.includes("--channel=candidate") ||
    register.includes("--channel=edge") ||
    register.includes("--channel=beta")
  ) {
    throw new Error(
      "SSM agent install must not request a non-stable snap channel",
    );
  }
  if (
    !register.includes(CONFIG.ssm.markerTagKey) ||
    !register.includes(CONFIG.ssm.markerTagValue)
  ) {
    throw new Error("register-ssm-hybrid.sh tags must match CONFIG.ssm");
  }
  if (/^EOF$/m.test(register)) {
    throw new Error(
      "register-ssm-hybrid.sh cannot contain a line that is EOF; print-paste.sh uses that delimiter",
    );
  }
  if (register.includes("SSM_REGISTER_EOF")) {
    throw new Error(
      "register-ssm-hybrid.sh must not contain the user-data heredoc delimiter",
    );
  }
  scriptsChecked = true;
}

export function assertSsmHost(instanceName: string): void {
  if (!(CONFIG.ssm.hosts as readonly string[]).includes(instanceName)) {
    throw new Error(`SSM registration is not enabled for ${instanceName}`);
  }
}

export function ssmActivationSecretName(instanceName: string): string {
  assertSsmHost(instanceName);
  return `${CONFIG.ssm.activationSecretPrefix}${instanceName}`;
}

export function ssmActivationSecretArn(instanceName: string): string {
  return `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${ssmActivationSecretName(instanceName)}-*`;
}

/** Exact bytes stored in ssm/register-script. Not an activation code. */
export function ssmRegisterScriptBody(): string {
  assertSsmScripts();
  return `${fs.readFileSync(registerScriptPath, "utf8").replace(/\s+$/, "")}\n`;
}

export function ssmRegisterScriptSecretArn(): string {
  return `arn:aws:secretsmanager:${CONFIG.region}:${CONFIG.account}:secret:${CONFIG.ssm.registerScriptSecretName}-*`;
}

/**
 * Runs after the reader keys are on disk. Copies the registration script
 * from Secrets Manager and runs it. A failure does not fail first boot.
 *
 * This string is placed inside Fn.sub. It must not contain ${}.
 */
export function ssmRegisterOuterLines(instanceName: string): string {
  assertSsmHost(instanceName);
  const region = CONFIG.region;
  const secret = CONFIG.ssm.registerScriptSecretName;
  const keyId = `/etc/${instanceName}/reader-access-key-id`;
  const keySecret = `/etc/${instanceName}/reader-secret-access-key`;
  const dest = "/usr/local/sbin/register-ssm-hybrid";
  return [
    "set +e",
    "install -d /usr/local/sbin",
    `export AWS_ACCESS_KEY_ID=$(cat ${keyId})`,
    `export AWS_SECRET_ACCESS_KEY=$(cat ${keySecret})`,
    `export AWS_DEFAULT_REGION=${region}`,
    "export AWS_PAGER=",
    `aws secretsmanager get-secret-value --secret-id ${secret} --region ${region} --output json | python3 -c 'import json,sys; open("${dest}","w").write(json.load(sys.stdin)["SecretString"])'`,
    `chmod 755 ${dest}`,
    `HOMEWEB_SSM_SOFT=1 ${dest} ${instanceName}`,
    "unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY",
    "set -e",
    "true",
  ].join("\n");
}

/**
 * First boot only. HOMEWEB_SSM_SOFT exits 0 when the activation secret is
 * still empty, so boot is not blocked on create-activations.sh.
 */
export function assertSsmUserData(
  label: string,
  userData: string,
  instanceName: string,
): void {
  assertSsmHost(instanceName);
  const dest = "/usr/local/sbin/register-ssm-hybrid";
  if (
    !userData.includes(CONFIG.ssm.registerScriptSecretName) ||
    !userData.includes(dest) ||
    !userData.includes(`HOMEWEB_SSM_SOFT=1 ${dest} ${instanceName}`)
  ) {
    throw new Error(`${label} user data is missing SSM registration`);
  }
}

/**
 * The instance reader can read only its own activation secret, and can tag
 * a managed instance only with this host's Name and the marker tag.
 */
export function ssmInstanceReaderStatements(
  instanceName: string,
): iam.PolicyStatement[] {
  assertSsmHost(instanceName);
  return [
    new iam.PolicyStatement({
      sid: "ReadSsmActivation",
      actions: ["secretsmanager:GetSecretValue"],
      resources: [
        ssmActivationSecretArn(instanceName),
        ssmRegisterScriptSecretArn(),
      ],
    }),
    new iam.PolicyStatement({
      sid: "TagSsmManagedInstance",
      actions: ["ssm:AddTagsToResource"],
      resources: [
        `arn:aws:ssm:${CONFIG.region}:${CONFIG.account}:managed-instance/*`,
      ],
      conditions: {
        StringEquals: {
          [`aws:RequestTag/${CONFIG.ssm.nameTagKey}`]: instanceName,
          [`aws:RequestTag/${CONFIG.ssm.markerTagKey}`]:
            CONFIG.ssm.markerTagValue,
        },
        "ForAllValues:StringEquals": {
          "aws:TagKeys": [CONFIG.ssm.nameTagKey, CONFIG.ssm.markerTagKey],
        },
      },
    }),
  ];
}
