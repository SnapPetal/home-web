import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import type { ServerConfig } from "./config.js";
import { errorName, logError } from "./log.js";

const UNSET = new Set(["", "REPLACE_ME", "PENDING"]);

export interface ImapCredentials {
  username: string;
  password: string;
}

function configured(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || UNSET.has(trimmed)) return undefined;
  return trimmed;
}

export class SecretCache {
  private credentials?: ImapCredentials;
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly config: ServerConfig,
    private readonly client: SecretsManagerClient,
  ) {
    this.credentials = this.imapFromConfig();
  }

  imap(): ImapCredentials | undefined {
    return this.credentials;
  }

  start(): void {
    if (!this.config.appPasswordSecretId) return;
    const timer = setInterval(() => {
      void this.refresh();
    }, this.config.secretRefreshSeconds * 1000);
    timer.unref();
    this.timer = timer;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async refresh(): Promise<void> {
    try {
      this.credentials = await this.readImap();
    } catch (error) {
      logError({ msg: "secret refresh failed", errorName: errorName(error) });
    }
  }

  private imapFromConfig(): ImapCredentials | undefined {
    const username = configured(this.config.imapUsername);
    const password = configured(this.config.imapPassword);
    if (!username || !password) return undefined;
    return { username, password };
  }

  private async readImap(): Promise<ImapCredentials | undefined> {
    if (!this.config.appPasswordSecretId) return this.imapFromConfig();
    const raw = await this.readStage(
      this.config.appPasswordSecretId,
      "AWSCURRENT",
    );
    if (!raw) return this.imapFromConfig();
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("AppPasswordSecretInvalid");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("AppPasswordSecretInvalid");
    }
    const record = parsed as { username?: unknown; password?: unknown };
    const username =
      configured(
        typeof record.username === "string" ? record.username : undefined,
      ) ?? configured(this.config.imapUsername);
    const password = configured(
      typeof record.password === "string" ? record.password : undefined,
    );
    if (!username || !password) return undefined;
    return { username, password };
  }

  private async readStage(
    secretId: string,
    stage: string,
  ): Promise<string | undefined> {
    const response = await this.client.send(
      new GetSecretValueCommand({ SecretId: secretId, VersionStage: stage }),
    );
    return response.SecretString;
  }
}

export function createSecretsClient(
  config: ServerConfig,
): SecretsManagerClient {
  return new SecretsManagerClient({
    region: config.awsRegion,
  });
}
