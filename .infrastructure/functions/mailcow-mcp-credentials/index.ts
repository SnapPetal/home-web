// Writes the mailcow-mcp IAM access key into Secrets Manager once.
// A later stack update does not replace a key that is already filled.
// The value is not logged and is not returned to CloudFormation.
import {
  GetSecretValueCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";

interface CustomResourceEvent {
  RequestType: "Create" | "Update" | "Delete";
  PhysicalResourceId?: string;
  ResourceProperties?: Record<string, string>;
}

function unset(value: string | undefined): boolean {
  return !value || value === "REPLACE_ME" || value === "PENDING";
}

async function readSecret(
  client: SecretsManagerClient,
  secretId: string,
): Promise<Record<string, string>> {
  const current = await client.send(
    new GetSecretValueCommand({ SecretId: secretId }),
  );
  if (!current.SecretString) return {};
  const parsed: unknown = JSON.parse(current.SecretString);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("mailcow/mcp-aws SecretString is not a JSON object");
  }
  const secret: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === "string") secret[key] = value;
  }
  return secret;
}

export async function handler(
  event: CustomResourceEvent,
): Promise<{ PhysicalResourceId: string }> {
  const physicalId = event.PhysicalResourceId || "mailcow-mcp-aws";
  if (event.RequestType === "Delete") return { PhysicalResourceId: physicalId };
  const props = event.ResourceProperties || {};
  if (!props.SecretId || !props.AccessKeyId || !props.SecretAccessKey) {
    throw new Error("SecretId, AccessKeyId, and SecretAccessKey are required");
  }
  const region = props.Region || process.env.AWS_REGION || "us-east-1";
  const client = new SecretsManagerClient({ region });
  const secret = await readSecret(client, props.SecretId);
  if (!unset(secret.accessKeyId) && !unset(secret.secretAccessKey)) {
    return { PhysicalResourceId: physicalId };
  }
  secret.accessKeyId = props.AccessKeyId;
  secret.secretAccessKey = props.SecretAccessKey;
  const body = JSON.stringify(secret);
  if (body.length < 2 || body.length > 65536) {
    throw new Error("mailcow/mcp-aws secret string length is invalid");
  }
  await client.send(
    new PutSecretValueCommand({
      SecretId: props.SecretId,
      SecretString: body,
    }),
  );
  return { PhysicalResourceId: physicalId };
}
