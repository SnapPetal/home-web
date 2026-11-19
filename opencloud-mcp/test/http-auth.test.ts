import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { describe, it } from "node:test";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { createAccessVerifier } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { createApp } from "../src/http.js";
import { SecretCache } from "../src/secrets.js";

async function fixture(configured = true) {
  const config = loadConfig(
    configured
      ? {
          CF_ACCESS_ISSUER: "https://test.cloudflareaccess.com",
          CF_ACCESS_AUDIENCE: "a".repeat(64),
          CF_ACCESS_ALLOWED_EMAILS: "owner@example.com",
        }
      : {},
  );
  const pair = await generateKeyPair("RS256");
  const jwk = await exportJWK(pair.publicKey);
  const verify = config.access
    ? createAccessVerifier(
        config.access,
        createLocalJWKSet({ keys: [{ ...jwk, kid: "test" }] }),
      )
    : undefined;
  const client = new SecretsManagerClient({ region: "us-east-1" });
  const app = createApp(config, new SecretCache(config, client), verify);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const now = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({ email: "owner@example.com", type: "app" })
    .setProtectedHeader({ alg: "RS256", kid: "test" })
    .setIssuer("https://test.cloudflareaccess.com")
    .setAudience("a".repeat(64))
    .setSubject("owner")
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(pair.privateKey);
  return {
    url,
    token,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      client.destroy();
    },
  };
}

describe("MCP HTTP authentication boundary", () => {
  it("rejects an old bearer token and forged identity headers, while accepting a signed assertion or a Bearer JWT", async () => {
    const f = await fixture();
    try {
      const rejectedHeaders: Record<string, string>[] = [
        {},
        { Authorization: "Bearer old-token" },
        { "Cf-Access-Authenticated-User-Email": "owner@example.com" },
        { "Cf-Access-Jwt-Assertion": "forged-jwt" },
      ];
      for (const headers of rejectedHeaders) {
        const response = await fetch(f.url + "/mcp", { headers });
        assert.equal(response.status, 401);
        await response.body?.cancel();
      }
      // A valid identity can reach the MCP method check; GET is unsupported.
      const response = await fetch(f.url + "/mcp", {
        headers: { "Cf-Access-Jwt-Assertion": f.token },
      });
      assert.equal(response.status, 405);
      await response.body?.cancel();
      // The same signed JWT as an Authorization Bearer token (the form
      // OAuth clients send) must also reach the MCP method check.
      const bearer = await fetch(f.url + "/mcp", {
        headers: { Authorization: `Bearer ${f.token}` },
      });
      assert.equal(bearer.status, 405);
      await bearer.body?.cancel();
      const tools = await fetch(f.url + "/mcp", {
        method: "POST",
        headers: {
          "Cf-Access-Jwt-Assertion": f.token,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      assert.equal(tools.status, 200);
      const body = (await tools.json()) as {
        result: { tools: { name: string }[] };
      };
      assert.deepEqual(body.result.tools.map((tool) => tool.name).sort(), [
        "create_event",
        "delete_event",
        "list_calendars",
        "list_files",
        "list_spaces",
        "read_event",
        "read_file",
        "search_events",
        "update_event",
      ]);
    } finally {
      await f.close();
    }
  });

  it("fails closed when Access settings are absent but keeps loopback health available", async () => {
    const f = await fixture(false);
    try {
      const response = await fetch(f.url + "/mcp", {
        headers: { "Cf-Access-Jwt-Assertion": f.token },
      });
      assert.equal(response.status, 503);
      await response.body?.cancel();
      assert.equal((await fetch(f.url + "/healthz")).status, 200);
    } finally {
      await f.close();
    }
  });
});
