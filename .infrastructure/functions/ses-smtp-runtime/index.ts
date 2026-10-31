import {
  GetSecretValueCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { mergeSmtpSettings, smtpSettings } from "./settings";

interface Event {
  RequestType: "Create" | "Update" | "Delete";
  PhysicalResourceId?: string;
  ResourceProperties: Record<string, string>;
}

export async function handler(
  event: Event,
): Promise<{ PhysicalResourceId: string }> {
  const props = event.ResourceProperties;
  const physicalId = event.PhysicalResourceId || `ses-smtp:${props.SecretId}`;
  // Deleting infrastructure must never overwrite a running app's secrets.
  if (event.RequestType === "Delete") return { PhysicalResourceId: physicalId };
  for (const key of [
    "SecretId",
    "AccessKeyId",
    "SecretAccessKey",
    "Region",
    "From",
  ]) {
    if (!props[key]) throw new Error(`Missing ${key}`);
  }
  const client = new SecretsManagerClient({ region: props.Region });
  const current = await client.send(
    new GetSecretValueCommand({ SecretId: props.SecretId }),
  );
  if (!current.SecretString)
    throw new Error("Runtime secret has no JSON value");
  const runtime: unknown = JSON.parse(current.SecretString);
  const merged = mergeSmtpSettings(
    runtime,
    smtpSettings(
      props.AccessKeyId,
      props.SecretAccessKey,
      props.Region,
      props.From,
    ),
  );
  if (JSON.stringify(runtime) !== JSON.stringify(merged)) {
    await client.send(
      new PutSecretValueCommand({
        SecretId: props.SecretId,
        SecretString: JSON.stringify(merged),
      }),
    );
  }
  // Never log the event or return SMTP credentials in custom-resource data.
  return { PhysicalResourceId: physicalId };
}
