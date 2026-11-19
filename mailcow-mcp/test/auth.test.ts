import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { createAccessVerifier } from "../src/auth.js";
import { loadConfig, type AccessConfig } from "../src/config.js";

const issuer = "https://example.cloudflareaccess.com";
const audience = "a".repeat(64);
const access: AccessConfig = {
  issuer,
  audiences: [audience],
  allowedEmails: ["owner@example.com"],
};
let privateKey: CryptoKey;
let jwks: ReturnType<typeof createLocalJWKSet>;
let verify: ReturnType<typeof createAccessVerifier>;

before(async () => {
  const pair = await generateKeyPair("RS256");
  privateKey = pair.privateKey;
  const jwk = await exportJWK(pair.publicKey);
  jwks = createLocalJWKSet({
    keys: [{ ...jwk, kid: "test-key", alg: "RS256" }],
  });
  verify = createAccessVerifier(access, jwks);
});

async function signed(
  overrides: Record<string, unknown> = {},
  key = privateKey,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: issuer,
    aud: audience,
    sub: "user-id",
    iat: now,
    exp: now + 300,
    type: "app",
    email: "owner@example.com",
    ...overrides,
  })
    .setProtectedHeader({ alg: "RS256", kid: "test-key" })
    .sign(key);
}

describe("Cloudflare Access JWT authorization", () => {
  it("accepts a valid signed user assertion", async () => {
    assert.equal(await verify(await signed()), true);
    assert.equal(
      await verify(await signed({ email: "Owner@Example.com" })),
      true,
    );
  });

  it("accepts a JWT for any configured audience", async () => {
    const second = "b".repeat(64);
    const multi = createAccessVerifier(
      { ...access, audiences: [audience, second] },
      jwks,
    );
    assert.equal(await multi(await signed({ aud: second })), true);
    assert.equal(await multi(await signed({ aud: "c".repeat(64) })), false);
  });

  it("accepts an opaque OAuth token only when Access reports an allowed email", async () => {
    let calls = 0;
    const fetchUserInfo = async (
      url: string,
      init: { headers: Record<string, string>; signal: AbortSignal },
    ): Promise<Response> => {
      calls += 1;
      assert.equal(
        url,
        "https://example.cloudflareaccess.com/cdn-cgi/access/oauth/userinfo",
      );
      assert.equal(init.headers.Authorization, "Bearer oauth:test-token");
      return new Response(
        JSON.stringify({ email: "Owner@Example.com" }),
        { status: 200 },
      );
    };
    const oauthVerify = createAccessVerifier(access, undefined, fetchUserInfo);
    // createAccessVerifier with an undefined key uses the remote JWKS;
    // opaque tokens never touch the JWKS, so this is safe in tests.
    assert.equal(await oauthVerify("oauth:test-token"), true);
    assert.equal(calls, 1);
    const denied = createAccessVerifier(
      access,
      undefined,
      async () =>
        new Response(JSON.stringify({ email: "attacker@example.com" }), {
          status: 200,
        }),
    );
    assert.equal(await denied("oauth:test-token"), false);
    const failing = createAccessVerifier(
      access,
      undefined,
      async () => new Response("nope", { status: 401 }),
    );
    assert.equal(await failing("oauth:test-token"), false);
  });

  it("does not call userinfo for non-OAuth tokens", async () => {
    let calls = 0;
    const counting = createAccessVerifier(access, undefined, async () => {
      calls += 1;
      return new Response(JSON.stringify({ email: "owner@example.com" }), {
        status: 200,
      });
    });
    assert.equal(await counting("old-shared-token"), false);
    assert.equal(await counting("Bearer <redacted>"), false);
    assert.equal(calls, 0);
  });

  it("rejects missing, malformed, and old shared tokens", async () => {
    for (const token of [
      undefined,
      "",
      "old-shared-token",
      "Bearer token",
      "x".repeat(20_000),
    ]) {
      assert.equal(await verify(token), false);
    }
  });

  it("rejects a valid signature from another signing key", async () => {
    const other = await generateKeyPair("RS256");
    assert.equal(await verify(await signed({}, other.privateKey)), false);
  });

  it("rejects tampered claims and an unsigned JWT", async () => {
    const parts = (await signed()).split(".");
    parts[1] = Buffer.from(
      JSON.stringify({ email: "attacker@example.com" }),
    ).toString("base64url");
    assert.equal(await verify(parts.join(".")), false);
    assert.equal(
      await verify(
        Buffer.from('{"alg":"none"}').toString("base64url") +
          "." +
          parts[1] +
          ".",
      ),
      false,
    );
  });

  it("rejects a different issuer, audience, identity, and service token", async () => {
    for (const claims of [
      { iss: "https://other.cloudflareaccess.com" },
      { aud: "b".repeat(64) },
      { email: "attacker@example.com" },
      { email: undefined },
      { type: "service" },
      { sub: "" },
    ]) {
      assert.equal(await verify(await signed(claims)), false);
    }
  });

  it("requires expiry, issue time, and user-token type; rejects expired and future tokens", async () => {
    const now = Math.floor(Date.now() / 1000);
    for (const claims of [
      { exp: now - 1 },
      { nbf: now + 300 },
      { exp: undefined },
      { iat: undefined },
      { type: undefined },
    ]) {
      assert.equal(await verify(await signed(claims)), false);
    }
  });
});

describe("Access configuration", () => {
  const env = {
    CF_ACCESS_ISSUER: issuer,
    CF_ACCESS_AUDIENCE: audience,
    CF_ACCESS_ALLOWED_EMAILS: "Owner@Example.com",
  };

  it("normalizes the team origin and explicit email allowlist", () => {
    assert.deepEqual(
      loadConfig({ ...env, CF_ACCESS_ISSUER: issuer + "/" }).access,
      access,
    );
  });

  it("accepts a comma-separated list of audiences", () => {
    assert.deepEqual(
      loadConfig({
        ...env,
        CF_ACCESS_AUDIENCE: `${audience},${"b".repeat(64)}`,
      }).access,
      { ...access, audiences: [audience, "b".repeat(64)] },
    );
    assert.throws(() =>
      loadConfig({ ...env, CF_ACCESS_AUDIENCE: `${audience},not-an-audience` }),
    );
  });

  it("does not enable legacy token authentication", () => {
    assert.equal(
      loadConfig({ TOKEN_CURRENT: "old-shared-token" }).access,
      undefined,
    );
  });

  it("rejects partial settings, arbitrary JWKS hosts, bad audiences, and broad emails", () => {
    for (const overrides of [
      { CF_ACCESS_AUDIENCE: "" },
      { CF_ACCESS_ALLOWED_EMAILS: "" },
      { CF_ACCESS_ISSUER: "http://example.cloudflareaccess.com" },
      { CF_ACCESS_ISSUER: "https://example.com" },
      { CF_ACCESS_ISSUER: issuer + "/untrusted" },
      {
        CF_ACCESS_ISSUER: "https://user:password@example.cloudflareaccess.com",
      },
      { CF_ACCESS_AUDIENCE: "not-an-audience" },
      { CF_ACCESS_ALLOWED_EMAILS: "*" },
    ]) {
      assert.throws(() => loadConfig({ ...env, ...overrides }));
    }
  });
});
