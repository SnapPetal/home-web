export interface AccessConfig {
  issuer: string;
  /**
   * One or more Access application AUDs. A deployment usually has two
   * apps in front of the same hostname — the MCP app and the self-hosted
   * app protecting the hostname — and Cloudflare may issue the assertion
   * for either one. Both must be accepted, or the token is rejected
   * depending on which app minted it.
   */
  audiences: string[];
  allowedEmails: string[];
}

/** Parse CF_ACCESS_AUDIENCE as one or more comma-separated 64-hex AUDs. */
export function parseAccessAudiences(raw: string | undefined): string[] {
  const audiences = (raw ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  const seen = new Set<string>();
  for (const audience of audiences) {
    if (!/^[a-f0-9]{64}$/i.test(audience))
      throw new Error("Invalid Cloudflare Access audience");
    seen.add(audience.toLowerCase());
  }
  return [...seen];
}

export interface ServerConfig {
  host: string;
  port: number;
  imapHost: string;
  imapPort: number;
  imapSecure: boolean;
  imapTlsServername?: string;
  imapTlsRejectUnauthorized: boolean;
  imapUsername?: string;
  imapPassword?: string;
  appPasswordSecretId?: string;
  access?: AccessConfig;
  awsRegion?: string;
  secretRefreshSeconds: number;
  maxBodyBytes: number;
  rateLimitPerMinute: number;
  globalRateLimitPerMinute: number;
  maxMessageBytes: number;
  searchDefaultLimit: number;
  searchMaxLimit: number;
  draftsFolder?: string;
  allowedHosts: string[];
}

function positiveInt(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

function flag(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: boolean,
): boolean {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw new Error(`${name} must be true or false`);
}

function optional(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  return {
    host: env.HOST?.trim() || "127.0.0.1",
    port: positiveInt(env, "PORT", 8080),
    imapHost: env.IMAP_HOST?.trim() || "127.0.0.1",
    imapPort: positiveInt(env, "IMAP_PORT", 993),
    imapSecure: flag(env, "IMAP_SECURE", true),
    imapTlsServername: optional(env, "IMAP_TLS_SERVERNAME"),
    imapTlsRejectUnauthorized: flag(env, "IMAP_TLS_REJECT_UNAUTHORIZED", true),
    imapUsername: optional(env, "IMAP_USERNAME"),
    imapPassword: env.IMAP_PASSWORD === "" ? undefined : env.IMAP_PASSWORD,
    appPasswordSecretId: optional(env, "APP_PASSWORD_SECRET_ID"),
    access: loadAccessConfig(env),
    awsRegion: optional(env, "AWS_REGION"),
    secretRefreshSeconds: positiveInt(env, "SECRET_REFRESH_SECONDS", 300),
    maxBodyBytes: positiveInt(env, "MAX_BODY_BYTES", 524288),
    rateLimitPerMinute: positiveInt(env, "RATE_LIMIT_PER_MINUTE", 60),
    globalRateLimitPerMinute: positiveInt(
      env,
      "GLOBAL_RATE_LIMIT_PER_MINUTE",
      120,
    ),
    maxMessageBytes: positiveInt(env, "MAX_MESSAGE_BYTES", 2_000_000),
    searchDefaultLimit: positiveInt(env, "SEARCH_DEFAULT_LIMIT", 20),
    searchMaxLimit: positiveInt(env, "SEARCH_MAX_LIMIT", 50),
    draftsFolder: optional(env, "DRAFTS_FOLDER"),
    allowedHosts: (env.ALLOWED_HOSTS ?? "")
      .split(",")
      .map((host) => host.trim())
      .filter((host) => host.length > 0),
  };
}

function loadAccessConfig(env: NodeJS.ProcessEnv): AccessConfig | undefined {
  const issuer = optional(env, "CF_ACCESS_ISSUER");
  const audiences = parseAccessAudiences(env.CF_ACCESS_AUDIENCE);
  const allowedEmails = (env.CF_ACCESS_ALLOWED_EMAILS ?? "")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
  // No shared-token fallback: an unconfigured deployment denies MCP requests.
  if (!issuer && !audiences.length && allowedEmails.length === 0)
    return undefined;
  if (!issuer || !audiences.length || allowedEmails.length === 0) {
    throw new Error("All CF_ACCESS authentication settings are required");
  }
  const url = new URL(issuer);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.port ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    !/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(url.hostname)
  ) {
    throw new Error(
      "CF_ACCESS_ISSUER must be your HTTPS Cloudflare Access team origin",
    );
  }
  if (
    allowedEmails.some((email) => !/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(email))
  ) {
    throw new Error(
      "CF_ACCESS_ALLOWED_EMAILS must contain explicit email addresses",
    );
  }
  return { issuer: url.origin, audiences, allowedEmails };
}
