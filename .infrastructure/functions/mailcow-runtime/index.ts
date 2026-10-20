// Fills mailcow/runtime. Mailbox and database passwords are generated once.
// The SES SMTP password is derived from the IAM secret key on every run.
// Uses only node:crypto and node:https so the bundle has no SDK.
import * as crypto from "crypto";
import * as https from "https";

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

interface SecretsManagerResponse {
  SecretString?: string;
}

function hmac(key: string | Buffer, message: string): Buffer {
  return crypto.createHmac("sha256", key).update(message).digest();
}

function sha256(message: string): string {
  return crypto.createHash("sha256").update(message).digest("hex");
}

function sesSmtpPassword(secretAccessKey: string, region: string): string {
  let signature = hmac(`AWS4${secretAccessKey}`, "11111111");
  signature = hmac(signature, region);
  signature = hmac(signature, "ses");
  signature = hmac(signature, "aws4_request");
  signature = hmac(signature, "SendRawEmail");
  return Buffer.concat([Buffer.from([0x04]), signature]).toString("base64");
}

function secretsManager(
  target: string,
  body: Record<string, string>,
  region: string,
): Promise<SecretsManagerResponse> {
  const host = `secretsmanager.${region}.amazonaws.com`;
  const payload = JSON.stringify(body);
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
  const date = amzDate.slice(0, 8);
  const token = process.env.AWS_SESSION_TOKEN || "";
  const headers: Record<string, string> = {
    host,
    "content-type": "application/x-amz-json-1.1",
    "x-amz-date": amzDate,
    "x-amz-target": `secretsmanager.${target}`,
  };
  if (token) headers["x-amz-security-token"] = token;
  const signed = Object.keys(headers).sort();
  const canonicalHeaders = signed
    .map((key) => `${key}:${headers[key]}\n`)
    .join("");
  const scope = `${date}/${region}/secretsmanager/aws4_request`;
  const canonical = `POST\n/\n\n${canonicalHeaders}\n${signed.join(";")}\n${sha256(payload)}`;
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${sha256(canonical)}`;
  let key = hmac(`${"AWS4"}${process.env.AWS_SECRET_ACCESS_KEY}`, date);
  key = hmac(key, region);
  key = hmac(key, "secretsmanager");
  key = hmac(key, "aws4_request");
  const signature = crypto
    .createHmac("sha256", key)
    .update(stringToSign)
    .digest("hex");
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${process.env.AWS_ACCESS_KEY_ID}/${scope}, SignedHeaders=${signed.join(";")}, Signature=${signature}`;
  return new Promise((resolve, reject) => {
    const request = https.request(
      { method: "POST", host, path: "/", headers },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if ((response.statusCode || 500) >= 300) {
            reject(new Error(`${target} ${response.statusCode}`));
            return;
          }
          resolve(JSON.parse(text) as SecretsManagerResponse);
        });
      },
    );
    request.on("error", reject);
    request.write(payload);
    request.end();
  });
}

function fill(
  secret: Record<string, string>,
  key: string,
  value: string,
): void {
  if (!secret[key] || secret[key] === "REPLACE_ME") secret[key] = value;
}

export async function handler(
  event: CustomResourceEvent,
): Promise<{ PhysicalResourceId: string }> {
  const physicalId = event.PhysicalResourceId || "mailcow-runtime";
  if (event.RequestType === "Delete") return { PhysicalResourceId: physicalId };
  const props = event.ResourceProperties || {};
  if (!props.SecretId || !props.AccessKeyId || !props.SecretAccessKey) {
    throw new Error("SecretId, AccessKeyId, and SecretAccessKey are required");
  }
  const region = props.Region || process.env.AWS_REGION || "us-east-1";
  let current: SecretsManagerResponse | undefined;
  let lastError: unknown;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      current = await secretsManager(
        "GetSecretValue",
        { SecretId: props.SecretId },
        region,
      );
      break;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
  }
  if (!current || !current.SecretString) {
    throw lastError instanceof Error
      ? lastError
      : new Error("mailcow/runtime has no SecretString");
  }
  const secret = JSON.parse(current.SecretString) as Record<string, string>;
  for (const key of HEX_KEYS) {
    fill(secret, key, crypto.randomBytes(24).toString("hex"));
  }
  for (const key of PASSWORD_KEYS) {
    fill(secret, key, `${crypto.randomBytes(24).toString("hex")}Aa1!`);
  }
  fill(secret, "sogoKey", crypto.randomBytes(8).toString("hex"));
  secret.sesHost = props.Host;
  secret.sesPort = String(props.Port || "587");
  secret.sesUsername = props.AccessKeyId;
  secret.sesPassword = sesSmtpPassword(props.SecretAccessKey, region);
  await secretsManager(
    "PutSecretValue",
    { SecretId: props.SecretId, SecretString: JSON.stringify(secret) },
    region,
  );
  return { PhysicalResourceId: physicalId };
}
