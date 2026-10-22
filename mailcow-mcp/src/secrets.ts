import {
  GetSecretValueCommand,
  ResourceNotFoundException,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import type { BearerTokens } from "./auth.js";
import type { ServerConfig } from "./config.js";
import { errorName, logError } from "./log.js";

const UNSET = new Set(["", "REPLACE_ME", "PENDING"]);

export interface ImapCredentials {
  username: string;
  password: string;
}

interface CacheState {
  tokens: BearerTokens;
  imap?: ImapCredentials;
}

function configured(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || UNSET.has(trimmed)) return undefined;
  return trimmed;
}

export class SecretCache {
  private state: CacheState;
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly config: ServerConfig,
    private readonly client: SecretsManagerClient,
  ) {
    this.state = {
      tokens: {
        current: config.tokenCurrent,
        previous: config.tokenPrevious,
      },
      imap: this.imapFromConfig(),
    };
  }

  tokens(): BearerTokens {
    return this.state.tokens;
  }

  imap(): ImapCredentials | undefined {
    return this.state.imap;
  }

  start(): void {
    if (!this.config.appPasswordSecretId && !this.config.tokenSecretId) return;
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
      const tokens = await this.readTokens();
      const imap = await this.readImap();
      this.state = { tokens, imap };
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

  private async readTokens(): Promise<BearerTokens> {
    if (!this.config.tokenSecretId) {
      return {
        current: this.config.tokenCurrent,
        previous: this.config.tokenPrevious,
      };
    }
    const current = await this.readStage(this.config.tokenSecretId, "AWSCURRENT");
    const previous = await this.readStage(this.config.tokenSecretId, "AWSPREVIOUS");
    return {
      current: configured(current),
      previous: configured(previous),
    };
  }

  private async readImap(): Promise<ImapCredentials | undefined> {
    if (!this.config.appPasswordSecretId) return this.imapFromConfig();
    const raw = await this.readStage(this.config.appPasswordSecretId, "AWSCURRENT");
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
      configured(typeof record.username === "string" ? record.username : undefined) ??
      configured(this.config.imapUsername);
    const password = configured(
      typeof record.password === "string" ? record.password : undefined,
    );
    if (!username || !password) return undefined;
    return { username, password };
  }

  private async readStage(secretId: string, stage: string): Promise<string | undefined> {
    try {
      const response = await this.client.send(
        new GetSecretValueCommand({ SecretId: secretId, VersionStage: stage }),
      );
      return response.SecretString;
    } catch (error) {
      if (
        stage === "AWSPREVIOUS" &&
        (error instanceof ResourceNotFoundException ||
          (error instanceof Error && error.name === "ResourceNotFoundException"))
      ) {
        return undefined;
      }
      throw error;
    }
  }
}

export function createSecretsClient(config: ServerConfig): SecretsManagerClient {
  return new SecretsManagerClient({
    region: config.awsRegion,
  });
}
