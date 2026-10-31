import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeSmtpSettings, smtpSettings } from "./settings.ts";

test("switching SMTP preserves every unrelated field, including nested data", () => {
  const current = {
    dbPassword: "keep-db",
    jwtSecret: "keep-jwt",
    keyEncryption: "keep-encryption",
    keyHash: "keep-hash",
    adminToken: "$argon2id$keep",
    originKey: "keep-origin",
    nested: { keep: true },
    cutoverReady: "yes",
    smtpPassword: "old-google-password",
  };
  const next = mergeSmtpSettings(
    current,
    smtpSettings(
      "EXAMPLEKEY",
      "example-secret",
      "us-east-1",
      "photos@thonbecker.biz",
    ),
  );
  for (const [key, value] of Object.entries(current)) {
    if (!key.startsWith("smtp"))
      assert.deepEqual(next[key as keyof typeof next], value);
  }
  assert.equal(current.smtpPassword, "old-google-password");
  assert.equal(next.smtpFrom, "photos@thonbecker.biz");
  assert.equal(next.smtpUsername, "EXAMPLEKEY");
  assert.equal(next.smtpHost, "email-smtp.us-east-1.amazonaws.com");
  assert.notEqual(next.smtpPassword, "example-secret");
});

test("reapplying identical SMTP configuration is idempotent", () => {
  const settings = smtpSettings(
    "EXAMPLEKEY",
    "example-secret",
    "us-east-1",
    "vault@thonbecker.biz",
  );
  const first = mergeSmtpSettings({ adminToken: "keep" }, settings);
  assert.equal(
    JSON.stringify(mergeSmtpSettings(first, settings)),
    JSON.stringify(first),
  );
});

test("invalid runtime values are rejected rather than overwritten", () => {
  const settings = smtpSettings(
    "EXAMPLEKEY",
    "example-secret",
    "us-east-1",
    "vault@thonbecker.biz",
  );
  for (const value of [null, [], "invalid", 42])
    assert.throws(() => mergeSmtpSettings(value, settings));
});
