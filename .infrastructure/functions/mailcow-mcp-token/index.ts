// Rotates the Mailcow MCP bearer token. The secret string is the token.
// AWSCURRENT moves to the new value and the previous value becomes AWSPREVIOUS.
// This function does not read or write the IMAP app password.
import {
  DescribeSecretCommand,
  GetSecretValueCommand,
  PutSecretValueCommand,
  SecretsManagerClient,
  UpdateSecretVersionStageCommand,
} from "@aws-sdk/client-secrets-manager";
import * as crypto from "crypto";

export interface RotationEvent {
  Step: string;
  SecretId: string;
  ClientRequestToken: string;
}

export function newToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && error.name === "ResourceNotFoundException";
}

async function createSecret(
  client: SecretsManagerClient,
  secretId: string,
  versionId: string,
): Promise<void> {
  try {
    await client.send(
      new GetSecretValueCommand({
        SecretId: secretId,
        VersionId: versionId,
        VersionStage: "AWSPENDING",
      }),
    );
    return;
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
  await client.send(
    new PutSecretValueCommand({
      SecretId: secretId,
      ClientRequestToken: versionId,
      SecretString: newToken(),
      VersionStages: ["AWSPENDING"],
    }),
  );
}

async function testSecret(
  client: SecretsManagerClient,
  secretId: string,
  versionId: string,
): Promise<void> {
  const pending = await client.send(
    new GetSecretValueCommand({
      SecretId: secretId,
      VersionId: versionId,
      VersionStage: "AWSPENDING",
    }),
  );
  const value = pending.SecretString ?? "";
  if (value.length < 32) throw new Error("Pending token is too short");
  const current = await client.send(
    new GetSecretValueCommand({
      SecretId: secretId,
      VersionStage: "AWSCURRENT",
    }),
  );
  if (current.SecretString === value) {
    throw new Error("Pending token matches the current token");
  }
}

async function finishSecret(
  client: SecretsManagerClient,
  secretId: string,
  versionId: string,
): Promise<void> {
  const metadata = await client.send(
    new DescribeSecretCommand({ SecretId: secretId }),
  );
  let currentVersion: string | undefined;
  for (const [version, stages] of Object.entries(
    metadata.VersionIdsToStages ?? {},
  )) {
    if (stages?.includes("AWSCURRENT")) {
      if (version === versionId) return;
      currentVersion = version;
      break;
    }
  }
  if (!currentVersion) throw new Error("AWSCURRENT version was not found");
  await client.send(
    new UpdateSecretVersionStageCommand({
      SecretId: secretId,
      VersionStage: "AWSCURRENT",
      MoveToVersionId: versionId,
      RemoveFromVersionId: currentVersion,
    }),
  );
}

export async function handler(event: RotationEvent): Promise<void> {
  if (!event.SecretId || !event.ClientRequestToken || !event.Step) {
    throw new Error("SecretId, ClientRequestToken, and Step are required");
  }
  const client = new SecretsManagerClient({});
  const metadata = await client.send(
    new DescribeSecretCommand({ SecretId: event.SecretId }),
  );
  if (!metadata.RotationEnabled) {
    throw new Error("Secret is not enabled for rotation");
  }
  const stages = metadata.VersionIdsToStages?.[event.ClientRequestToken];
  if (!stages) throw new Error("Secret version has no stage for rotation");
  if (stages.includes("AWSCURRENT")) return;
  if (!stages.includes("AWSPENDING")) {
    throw new Error("Secret version is not AWSPENDING");
  }
  if (event.Step === "createSecret") {
    await createSecret(client, event.SecretId, event.ClientRequestToken);
    return;
  }
  if (event.Step === "setSecret") {
    // Readers load the token from Secrets Manager. There is no other store.
    return;
  }
  if (event.Step === "testSecret") {
    await testSecret(client, event.SecretId, event.ClientRequestToken);
    return;
  }
  if (event.Step === "finishSecret") {
    await finishSecret(client, event.SecretId, event.ClientRequestToken);
    return;
  }
  throw new Error("Unknown rotation step");
}
