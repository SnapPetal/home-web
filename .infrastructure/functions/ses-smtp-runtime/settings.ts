import { createHmac } from "node:crypto";

export function smtpSettings(
  accessKeyId: string,
  secretAccessKey: string,
  region: string,
  from: string,
) {
  const hmac = (key: string | Buffer, value: string) =>
    createHmac("sha256", key).update(value).digest();
  let signature = hmac(`AWS4${secretAccessKey}`, "11111111");
  for (const value of [region, "ses", "aws4_request", "SendRawEmail"]) {
    signature = hmac(signature, value);
  }
  return {
    smtpHost: `email-smtp.${region}.amazonaws.com`,
    smtpPort: "587",
    smtpFrom: from,
    smtpUsername: accessKeyId,
    smtpPassword: Buffer.concat([Buffer.from([4]), signature]).toString(
      "base64",
    ),
  };
}

export function mergeSmtpSettings(
  current: unknown,
  settings: ReturnType<typeof smtpSettings>,
) {
  if (!current || typeof current !== "object" || Array.isArray(current)) {
    throw new Error("Runtime secret must be a JSON object");
  }
  return { ...current, ...settings };
}
