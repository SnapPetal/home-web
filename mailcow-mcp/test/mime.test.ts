import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildDraftMime, DRAFT_APPEND_FLAGS } from "../src/mime.js";

const date = new Date("2026-10-22T09:51:00.000Z");

function decodeBase64Body(mime: string): string {
  const marker = "Content-Transfer-Encoding: base64\r\n\r\n";
  const start = mime.indexOf(marker);
  assert.notEqual(start, -1);
  const body = mime.slice(start + marker.length).replace(/\r\n--[\s\S]*$/, "").trim();
  return Buffer.from(body, "base64").toString("utf8");
}

describe("draft MIME", () => {
  it("builds a plain draft with stable headers and a base64 body", () => {
    const mime = buildDraftMime({
      from: "ada@example.com",
      to: ["beau@example.com"],
      subject: "Hello",
      text: "Plain body",
      date,
      messageId: "draft-1@example.com",
    });
    assert.match(mime, /\r\n/);
    assert.equal(mime.includes("\n\n"), false);
    assert.match(mime, /^From: ada@example.com\r\n/);
    assert.match(mime, /Date: Thu, 22 Oct 2026 09:51:00 \+0000\r\n/);
    assert.match(mime, /Message-ID: <draft-1@example.com>\r\n/);
    assert.match(mime, /MIME-Version: 1\.0\r\n/);
    assert.match(mime, /To: beau@example.com\r\n/);
    assert.match(mime, /Subject: Hello\r\n/);
    assert.match(mime, /Content-Type: text\/plain; charset=UTF-8\r\n/);
    assert.equal(decodeBase64Body(mime), "Plain body");
    assert.equal(mime.includes("In-Reply-To"), false);
    assert.equal(mime.includes("References"), false);
  });

  it("adds In-Reply-To and References for a reply", () => {
    const mime = buildDraftMime({
      from: "ada@example.com",
      to: ["beau@example.com"],
      subject: "Re: Hello",
      text: "Reply",
      inReplyTo: "parent@example.com",
      references: ["root@example.com"],
      date,
      messageId: "draft-2@example.com",
    });
    assert.match(mime, /In-Reply-To: <parent@example.com>\r\n/);
    assert.match(
      mime,
      /References: <root@example.com> <parent@example.com>\r\n/,
    );
  });

  it("copies In-Reply-To into References when references is omitted", () => {
    const mime = buildDraftMime({
      from: "ada@example.com",
      text: "Reply",
      inReplyTo: "<parent@example.com>",
      date,
      messageId: "<draft-3@example.com>",
    });
    assert.match(mime, /In-Reply-To: <parent@example.com>\r\n/);
    assert.match(mime, /References: <parent@example.com>\r\n/);
  });

  it("rejects a subject that injects a header", () => {
    assert.throws(
      () =>
        buildDraftMime({
          from: "ada@example.com",
          subject: "Hello\r\nBcc: eve@example.com",
          text: "nope",
        }),
      /line break/,
    );
  });

  it("encodes a non-ascii subject and builds multipart alternative", () => {
    const mime = buildDraftMime({
      from: "Ada <ada@example.com>",
      to: ["beau@example.com"],
      cc: ["cy@example.com"],
      bcc: ["dee@example.com"],
      subject: "Café",
      text: "Plain",
      html: "<p>HTML</p>",
      date,
      messageId: "draft-4@example.com",
    });
    assert.match(mime, /Subject: =\?UTF-8\?B\?Q2Fmw6k=\?=\r\n/);
    assert.match(mime, /Cc: cy@example.com\r\n/);
    assert.match(mime, /Bcc: dee@example.com\r\n/);
    assert.match(mime, /Content-Type: multipart\/alternative; boundary="mcp_[0-9a-f]+"\r\n/);
    assert.match(mime, /Content-Type: text\/html; charset=UTF-8\r\n/);
    assert.match(mime, /--mcp_[0-9a-f]+--\r\n$/);
  });

  it("appends only the Draft flag", () => {
    assert.deepEqual([...DRAFT_APPEND_FLAGS], ["\\Draft"]);
    assert.equal(DRAFT_APPEND_FLAGS.includes("\\Deleted" as "\\Draft"), false);
    assert.equal(DRAFT_APPEND_FLAGS.includes("\\Seen" as "\\Draft"), false);
  });
});
