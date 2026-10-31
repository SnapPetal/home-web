import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import type { ServerConfig } from "./config.js";
export interface Credentials {
  username: string;
  token: string;
}
export class SecretCache {
  private value?: Credentials;
  private timer?: NodeJS.Timeout;
  constructor(
    private config: ServerConfig,
    private client = new SecretsManagerClient({ region: config.awsRegion }),
  ) {}
  credentials(): Credentials {
    if (!this.value) throw new Error("OpenCloud app token is not configured");
    return this.value;
  }
  async refresh(): Promise<void> {
    // A failed refresh clears credentials rather than retaining a revoked token.
    this.value = undefined;
    if (!this.config.credentialSecretId) return;
    try {
      const response = await this.client.send(
        new GetSecretValueCommand({ SecretId: this.config.credentialSecretId }),
      );
      const data = JSON.parse(response.SecretString || "{}");
      if (
        typeof data.username === "string" &&
        typeof data.token === "string" &&
        data.username &&
        data.token &&
        data.token !== "REPLACE_ME" &&
        !data.username.includes(":")
      )
        this.value = { username: data.username, token: data.token };
    } catch {
      console.error("OpenCloud credential refresh failed");
    }
  }
  start(): void {
    this.timer = setInterval(
      () => void this.refresh(),
      this.config.secretRefreshSeconds * 1000,
    );
    this.timer.unref();
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }
}
