import { randomBytes } from "node:crypto";

/** IMAP APPEND flags for a draft. This server never sets \Deleted or \Seen. */
export const DRAFT_APPEND_FLAGS = ["\\Draft"] as const;

export interface DraftMessage {
  from: string;
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  text: string;
  html?: string;
  inReplyTo?: string;
  references?: string[];
  date?: Date;
  messageId?: string;
}

const HEADER_BREAK = /[\r\n\0]/;

function assertHeader(label: string, value: string): string {
  if (HEADER_BREAK.test(value)) {
    throw new Error(`${label} contains a line break`);
  }
  return value;
}

function encodeHeader(value: string): string {
  const clean = assertHeader("header", value);
  if (/^[\t\x20-\x7e]*$/.test(clean)) return clean;
  return `=?UTF-8?B?${Buffer.from(clean, "utf8").toString("base64")}?=`;
}

function formatAddressList(label: string, values: string[] | undefined): string | undefined {
  if (!values || values.length === 0) return undefined;
  return values.map((value) => assertHeader(label, value.trim())).join(", ");
}

function angleAddr(value: string): string {
  const clean = assertHeader("message id", value.trim());
  if (!clean) throw new Error("message id is empty");
  return clean.startsWith("<") ? clean : `<${clean}>`;
}

function formatDate(date: Date): string {
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
  ];
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${days[date.getUTCDay()]}, ${pad(date.getUTCDate())} ${months[date.getUTCMonth()]} ` +
    `${date.getUTCFullYear()} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:` +
    `${pad(date.getUTCSeconds())} +0000`
  );
}

function messageIdDomain(from: string): string {
  const match = /@([A-Za-z0-9.-]+)\s*>?$/.exec(from);
  return match?.[1] || "localhost";
}

function base64Body(value: string): string {
  const encoded = Buffer.from(value, "utf8").toString("base64");
  const lines: string[] = [];
  for (let i = 0; i < encoded.length; i += 76) {
    lines.push(encoded.slice(i, i + 76));
  }
  return lines.join("\r\n");
}

function bodyPart(contentType: string, value: string): string {
  return [
    `Content-Type: ${contentType}`,
    "Content-Transfer-Encoding: base64",
    "",
    base64Body(value),
  ].join("\r\n");
}

/**
 * RFC 5322 draft. Header values cannot contain CR or LF.
 * Reply sets In-Reply-To and References. References includes In-Reply-To
 * when the caller did not pass a references list.
 */
export function buildDraftMime(input: DraftMessage): string {
  const from = assertHeader("From", input.from.trim());
  if (!from) throw new Error("From is empty");
  const date = input.date ?? new Date();
  const domain = messageIdDomain(from);
  const messageId = input.messageId
    ? angleAddr(input.messageId)
    : `<${randomBytes(16).toString("hex")}@${domain}>`;
  const inReplyTo = input.inReplyTo ? angleAddr(input.inReplyTo) : undefined;
  const references = [...(input.references ?? [])];
  if (inReplyTo && !references.some((value) => angleAddr(value) === inReplyTo)) {
    references.push(inReplyTo);
  }
  const lines = [
    `From: ${encodeHeader(from)}`,
    `Date: ${formatDate(date)}`,
    `Message-ID: ${messageId}`,
    "MIME-Version: 1.0",
  ];
  const to = formatAddressList("To", input.to);
  const cc = formatAddressList("Cc", input.cc);
  const bcc = formatAddressList("Bcc", input.bcc);
  if (to) lines.push(`To: ${to}`);
  if (cc) lines.push(`Cc: ${cc}`);
  if (bcc) lines.push(`Bcc: ${bcc}`);
  if (input.subject !== undefined) {
    lines.push(`Subject: ${encodeHeader(input.subject)}`);
  }
  if (inReplyTo) lines.push(`In-Reply-To: ${inReplyTo}`);
  if (references.length > 0) {
    lines.push(
      `References: ${references.map((value) => angleAddr(value)).join(" ")}`,
    );
  }

  const text = input.text ?? "";
  if (input.html === undefined) {
    lines.push("Content-Type: text/plain; charset=UTF-8");
    lines.push("Content-Transfer-Encoding: base64");
    lines.push("");
    lines.push(base64Body(text));
  } else {
    let boundary = `mcp_${randomBytes(12).toString("hex")}`;
    const blob = `${text}\n${input.html}`;
    while (blob.includes(boundary)) {
      boundary = `mcp_${randomBytes(12).toString("hex")}`;
    }
    lines.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
    lines.push("");
    lines.push(`--${boundary}`);
    lines.push(bodyPart("text/plain; charset=UTF-8", text));
    lines.push(`--${boundary}`);
    lines.push(bodyPart("text/html; charset=UTF-8", input.html));
    lines.push(`--${boundary}--`);
  }
  return `${lines.join("\r\n")}\r\n`;
}
