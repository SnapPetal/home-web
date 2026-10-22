import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { authorize, bearerToken, tokenMatches } from "../src/auth.js";

describe("bearer auth", () => {
  const tokens = { current: "current-token-value", previous: "previous-token-value" };

  it("accepts the current token", () => {
    assert.equal(authorize("Bearer current-token-value", tokens), true);
  });

  it("accepts the previous token", () => {
    assert.equal(authorize("Bearer previous-token-value", tokens), true);
  });

  it("accepts a case-insensitive scheme", () => {
    assert.equal(authorize("bearer current-token-value", tokens), true);
  });

  it("rejects a wrong token", () => {
    assert.equal(authorize("Bearer not-the-token", tokens), false);
  });

  it("rejects a missing header", () => {
    assert.equal(authorize(undefined, tokens), false);
  });

  it("rejects a non-bearer scheme", () => {
    assert.equal(authorize("Basic current-token-value", tokens), false);
  });

  it("rejects an empty bearer", () => {
    assert.equal(authorize("Bearer ", tokens), false);
    assert.equal(bearerToken("Bearer "), null);
  });

  it("rejects a different-length token without throwing", () => {
    assert.equal(tokenMatches("short", "a-much-longer-expected-token"), false);
    assert.equal(authorize("Bearer x", tokens), false);
  });

  it("rejects when no current token is loaded", () => {
    assert.equal(authorize("Bearer previous-token-value", { previous: "previous-token-value" }), false);
  });

  it("does not treat an empty previous token as a match", () => {
    assert.equal(authorize("Bearer ", { current: "current-token-value", previous: "" }), false);
    assert.equal(authorize("Bearer current-token-value", { current: "current-token-value" }), true);
  });
});
