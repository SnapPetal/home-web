import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { AccessConfig } from "./config.js";

const MAX_TOKEN_LENGTH = 16_384;
const OAUTH_TOKEN_TIMEOUT_MS = 5_000;

export type AccessVerifier = (token: string | undefined) => Promise<boolean>;

/**
 * Fetch used to validate an opaque Managed OAuth token against Cloudflare
 * Access. Defaults to the global fetch. Injectable so tests never hit the
 * network, and so the verifier can be constructed without a live Access
 * team. The URL is always derived from the validated issuer origin.
 */
export type UserInfoFetcher = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<Response>;

/**
 * Verify the caller's credential, in either form a client may send it:
 *
 * 1. A signed Cloudflare Access JWT — in the `Cf-Access-Jwt-Assertion`
 *    header (the normal Cloudflare edge flow), or as an
 *    `Authorization: Bearer <jwt>` token. Verified locally against the
 *    Access JWKS, issuer, audience(s), expiry and owner email. This is
 *    the form ChatGPT / Muse send when the edge has issued a JWT.
 * 2. An opaque Managed OAuth access token (`oauth:…`) — validated live
 *    against the Access userinfo endpoint for the configured issuer, and
 *    only accepted when Access reports an allowed email. This is the
 *    form Muse sends when Cloudflare has not injected an assertion for
 *    the request (for example when the MCP app and the self-hosted app
 *    protecting the hostname have different audiences, or the edge
 *    did not forward the assertion). The token itself is never logged
 *    and never trusted on its own; only Access's answer counts.
 *
 * Never an email or identity header by itself, never a service token
 * (type != "app"), never a shared secret.
 */
export function createAccessVerifier(
  config: AccessConfig,
  key?: JWTVerifyGetKey,
  fetchUserInfo: UserInfoFetcher = fetch,
): AccessVerifier {
  const jwks =
    key ??
    createRemoteJWKSet(new URL("/cdn-cgi/access/certs", config.issuer), {
      timeoutDuration: 5_000,
      cooldownDuration: 30_000,
      cacheMaxAge: 600_000,
    });

  async function verifyJwt(token: string): Promise<boolean> {
    try {
      const { payload } = await jwtVerify(token, jwks, {
        algorithms: ["RS256"],
        issuer: config.issuer,
        audience: config.audiences,
        requiredClaims: ["exp", "iat", "sub", "email", "type"],
      });
      return (
        payload.type === "app" &&
        typeof payload.sub === "string" &&
        payload.sub.length > 0 &&
        typeof payload.email === "string" &&
        config.allowedEmails.includes(payload.email.toLowerCase())
      );
    } catch {
      // Never log JWTs or verification errors that could contain claims.
      return false;
    }
  }

  async function verifyOpaqueOAuthToken(token: string): Promise<boolean> {
    // Only Cloudflare Managed OAuth access tokens reach this path.
    // Anything else (shared secrets, random strings, "Bearer <redacted>")
    // is rejected without a network call.
    if (!token.startsWith("oauth:")) return false;
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      OAUTH_TOKEN_TIMEOUT_MS,
    );
    try {
      const response = await fetchUserInfo(
        `${config.issuer}/cdn-cgi/access/oauth/userinfo`,
        {
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal,
        },
      );
      if (!response.ok) return false;
      const data = (await response.json()) as { email?: unknown };
      return (
        typeof data.email === "string" &&
        config.allowedEmails.includes(data.email.toLowerCase())
      );
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  return async (token) => {
    if (!token || token.length > MAX_TOKEN_LENGTH) return false;
    const trimmed = token.trim();
    if (!trimmed) return false;
    // A JWT has exactly three base64url segments.
    if (trimmed.split(".").length === 3) return verifyJwt(trimmed);
    return verifyOpaqueOAuthToken(trimmed);
  };
}
