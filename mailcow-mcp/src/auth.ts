import { createHash, timingSafeEqual } from "node:crypto";

const MAX_TOKEN_LENGTH = 512;

export interface BearerTokens {
  current?: string;
  previous?: string;
}

/**
 * SHA-256 both sides so timingSafeEqual always compares equal-length digests.
 * A length mismatch on the raw token must not throw or return early.
 */
export function tokenMatches(presented: string, expected: string): boolean {
  const left = createHash("sha256").update(presented).digest();
  const right = createHash("sha256").update(expected).digest();
  return timingSafeEqual(left, right);
}

export function bearerToken(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (!match) return null;
  const token = match[1];
  if (!token || token.length > MAX_TOKEN_LENGTH) return null;
  return token;
}

/**
 * Accept the current token and, when one is loaded, the previous token.
 * Both comparisons run whenever a previous token is configured.
 */
export function authorize(
  authorizationHeader: string | undefined,
  tokens: BearerTokens,
): boolean {
  const presented = bearerToken(authorizationHeader);
  const current = tokens.current ?? "";
  if (!presented || !current) return false;
  const currentOk = tokenMatches(presented, current);
  const previous = tokens.previous ?? "";
  const previousOk = previous ? tokenMatches(presented, previous) : false;
  return currentOk || previousOk;
}
