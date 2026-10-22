// Fills mailcow/runtime. Mailbox and database passwords are generated once.
// The SES SMTP password is derived from the IAM secret key on every run.
// The AWS SDK sends a Content-Length body. A hand-rolled HTTPS client left
// Transfer-Encoding: chunked, and PutSecretValue then returned HTTP 400.
import {
  GetSecretValueCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import * as crypto from "crypto";

const HEX_KEYS = ["apiKey", "dbPass", "dbRoot", "redisPass"] as const;
const PASSWORD_KEYS = [
  "adminPassword",
  "thonPassword",
  "wendyPassword",
] as const;

interface CustomResourceEvent {
  RequestType: "Create" | "Update" | "Delete";
  PhysicalResourceId?: string;
  ResourceProperties?: Record<string, string>;
}

export function sesSmtpPassword(
  secretAccessKey: string,
  region: string,
): string {
  const hmac = (key: string | Buffer, message: string): Buffer =>
    crypto.createHmac("sha256", key).update(message).digest();
  let signature = hmac(`AWS4${secretAccessKey}`, "11111111");
  signature = hmac(signature, region);
  signature = hmac(signature, "ses");
  signature = hmac(signature, "aws4_request");
  signature = hmac(signature, "SendRawEmail");
  return Buffer.concat([Buffer.from([0x04]), signature]).toString("base64");
}

function fill(
  secret: Record<string, string>,
  key: string,
  value: string,
): void {
  if (!secret[key] || secret[key] === "REPLACE_ME") secret[key] = value;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readSecret(
  client: SecretsManagerClient,
  secretId: string,
): Promise<Record<string, string>> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      const current = await client.send(
        new GetSecretValueCommand({ SecretId: secretId }),
      );
      if (!current.SecretString) return {};
      const parsed: unknown = JSON.parse(current.SecretString);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("mailcow/runtime SecretString is not a JSON object");
      }
      const secret: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === "string") secret[key] = value;
      }
      return secret;
    } catch (error) {
      lastError = error;
      const name = error instanceof Error ? error.name : "";
      if (name === "ResourceNotFoundException") return {};
      await sleep(2000);
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new Error("mailcow/runtime could not be read");
}

export async function handler(
  event: CustomResourceEvent,
): Promise<{ PhysicalResourceId: string }> {
  const physicalId = event.PhysicalResourceId || "mailcow-runtime";
  if (event.RequestType === "Delete") return { PhysicalResourceId: physicalId };
  const props = event.ResourceProperties || {};
  if (
    !props.SecretId ||
    !props.SmtpSecretId ||
    !props.AccessKeyId ||
    !props.SecretAccessKey
  ) {
    throw new Error(
      "SecretId, SmtpSecretId, AccessKeyId, and SecretAccessKey are required",
    );
  }
  const region = props.Region || process.env.AWS_REGION || "us-east-1";
  const client = new SecretsManagerClient({ region });
  const secret = await readSecret(client, props.SecretId);
  for (const key of HEX_KEYS) {
    fill(secret, key, crypto.randomBytes(24).toString("hex"));
  }
  for (const key of PASSWORD_KEYS) {
    fill(secret, key, `${crypto.randomBytes(24).toString("hex")}Aa1!`);
  }
  fill(secret, "sogoKey", crypto.randomBytes(8).toString("hex"));
  const port = String(props.Port || "587");
  const smtpPassword = sesSmtpPassword(props.SecretAccessKey, region);
  secret.sesHost = props.Host;
  secret.sesPort = port;
  secret.sesUsername = props.AccessKeyId;
  secret.sesPassword = smtpPassword;
  // Overwritten on every update so a mode or id change reaches the host
  // timer without another SSH paste. These are not credentials.
  const mode = props.MtaStsMode || "";
  const policyId = props.MtaStsId || "";
  const maxAge = props.MtaStsMaxAge || "";
  const mx = props.MtaStsMx || "";
  const tlsRptLocalPart = props.TlsRptLocalPart || "";
  if (mode !== "testing" && mode !== "enforce" && mode !== "none") {
    throw new Error("MtaStsMode must be testing, enforce, or none");
  }
  if (!/^[0-9]{14}$/.test(policyId)) {
    throw new Error("MtaStsId must be 14 digits");
  }
  const maxAgeNumber = Number(maxAge);
  if (
    !/^[1-9][0-9]{0,7}$/.test(maxAge) ||
    maxAgeNumber < 1 ||
    maxAgeNumber > 31536000
  ) {
    throw new Error("MtaStsMaxAge is invalid");
  }
  if (!/^[a-z0-9.-]+\.[a-z0-9.-]+$/.test(mx)) {
    throw new Error("MtaStsMx is invalid");
  }
  if (!/^[a-z0-9._+-]+$/.test(tlsRptLocalPart)) {
    throw new Error("TlsRptLocalPart is invalid");
  }
  secret.mtaStsMode = mode;
  secret.mtaStsId = policyId;
  secret.mtaStsMaxAge = maxAge;
  secret.mtaStsMx = mx;
  secret.tlsRptLocalPart = tlsRptLocalPart;
  await putSecret(
    client,
    props.SecretId,
    JSON.stringify(secret),
    "mailcow/runtime",
  );
  // SMTP username is the access key id. The password is the SES SigV4
  // derivation. The IAM secret key is not stored.
  await putSecret(
    client,
    props.SmtpSecretId,
    JSON.stringify({
      host: props.Host,
      port,
      username: props.AccessKeyId,
      password: smtpPassword,
    }),
    "mailcow/ses-smtp",
  );
  return { PhysicalResourceId: physicalId };
}

async function putSecret(
  client: SecretsManagerClient,
  secretId: string,
  secretString: string,
  label: string,
): Promise<void> {
  if (secretString.length < 2 || secretString.length > 65536) {
    throw new Error(
      `${label} secret string length ${secretString.length} is invalid`,
    );
  }
  await client.send(
    new PutSecretValueCommand({
      SecretId: secretId,
      SecretString: secretString,
    }),
  );
}
