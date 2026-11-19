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
    if (!/^[a-f\d]{64}$/i.test(audience))
      throw new Error("Invalid Cloudflare Access audience");
    seen.add(audience.toLowerCase());
  }
  return [...seen];
}
export interface ServerConfig {
  host: string;
  port: number;
  origin: string;
  credentialSecretId?: string;
  awsRegion: string;
  access?: AccessConfig;
  secretRefreshSeconds: number;
  maxBodyBytes: number;
  rateLimitPerMinute: number;
  globalRateLimitPerMinute: number;
  allowedHosts: string[];
  maxResponseBytes: number;
}
export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const integer = (name: string, fallback: number) => {
    const value = Number(env[name] || fallback);
    if (!Number.isSafeInteger(value) || value <= 0)
      throw new Error(`Invalid ${name}`);
    return value;
  };
  const origin = new URL(
    env.OPENCLOUD_ORIGIN || "https://files.thonbecker.biz",
  );
  if (
    origin.protocol !== "https:" ||
    origin.username ||
    origin.password ||
    origin.pathname !== "/" ||
    origin.search ||
    origin.hash
  )
    throw new Error("OPENCLOUD_ORIGIN must be an HTTPS origin");
  const issuer = env.CF_ACCESS_ISSUER?.replace(/\/$/, "");
  const audiences = parseAccessAudiences(env.CF_ACCESS_AUDIENCE);
  const allowedEmails = (env.CF_ACCESS_ALLOWED_EMAILS || "")
    .split(",")
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
  let access: AccessConfig | undefined;
  if (issuer || audiences.length || allowedEmails.length) {
    if (
      !issuer ||
      !audiences.length ||
      !allowedEmails.length ||
      !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer) ||
      allowedEmails.some((x) => !/^\S+@[^\s@]+\.[^\s@]+$/.test(x))
    )
      throw new Error("Invalid Cloudflare Access configuration");
    access = { issuer, audiences, allowedEmails };
  }
  return {
    host: env.HOST || "127.0.0.1",
    port: integer("PORT", 8080),
    origin: origin.origin,
    credentialSecretId: env.CREDENTIAL_SECRET_ID,
    awsRegion: env.AWS_REGION || "us-east-1",
    access,
    secretRefreshSeconds: integer("SECRET_REFRESH_SECONDS", 300),
    maxBodyBytes: integer("MAX_BODY_BYTES", 262144),
    rateLimitPerMinute: integer("RATE_LIMIT_PER_MINUTE", 60),
    globalRateLimitPerMinute: integer("GLOBAL_RATE_LIMIT_PER_MINUTE", 120),
    allowedHosts: (
      env.ALLOWED_HOSTS || "localhost,127.0.0.1,mcp-files.thonbecker.biz"
    )
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean),
    maxResponseBytes: integer("MAX_RESPONSE_BYTES", 2_000_000),
  };
}
