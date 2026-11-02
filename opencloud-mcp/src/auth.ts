import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { AccessConfig } from "./config.js";

const MAX_ASSERTION_LENGTH = 16_384;
export type AccessVerifier = (
  assertion: string | undefined,
) => Promise<boolean>;

/** Verify the signed assertion, never an email or identity header by itself. */
export function createAccessVerifier(
  config: AccessConfig,
  key?: JWTVerifyGetKey,
): AccessVerifier {
  const jwks =
    key ??
    createRemoteJWKSet(new URL("/cdn-cgi/access/certs", config.issuer), {
      timeoutDuration: 5_000,
      cooldownDuration: 30_000,
      cacheMaxAge: 600_000,
    });
  return async (assertion) => {
    if (!assertion || assertion.length > MAX_ASSERTION_LENGTH) return false;
    try {
      const { payload } = await jwtVerify(assertion, jwks, {
        algorithms: ["RS256"],
        issuer: config.issuer,
        audience: config.audience,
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
  };
}
