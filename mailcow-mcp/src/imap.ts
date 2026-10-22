import { ImapFlow, type FetchMessageObject, type ListResponse } from "imapflow";
import { simpleParser } from "mailparser";
import type { ServerConfig } from "./config.js";
import { buildDraftMime, DRAFT_APPEND_FLAGS, type DraftMessage } from "./mime.js";
import type { ImapCredentials } from "./secrets.js";

export interface FolderInfo {
  path: string;
  name: string;
  specialUse?: string;
}

export interface MessageSummary {
  uid: number;
  subject: string;
  from: string;
  to: string;
  date?: string;
  flags: string[];
  size?: number;
}

export interface MessageBody {
  folder: string;
  uid: number;
  subject: string;
  from: string;
  to: string;
  cc: string;
  date?: string;
  messageId?: string;
  inReplyTo?: string;
  references: string[];
  text: string;
  truncated: boolean;
}

export interface SearchQuery {
  folder?: string;
  text?: string;
  from?: string;
  to?: string;
  subject?: string;
  since?: string;
  before?: string;
  seen?: boolean;
  limit?: number;
}

export interface DraftRequest extends Omit<DraftMessage, "from"> {
  replyToFolder?: string;
  replyToUid?: number;
}

export interface DraftResult {
  folder: string;
  uid?: number;
  flags: string[];
}

const TEXT_CAP = 100_000;

function assertFolder(folder: string): string {
  const value = folder.trim();
  if (!value || value.length > 200 || /[\r\n\0]/.test(value)) {
    throw new Error("Invalid folder name");
  }
  return value;
}

function safeMessage(message: string): boolean {
  return (
    message.endsWith("contains a line break") ||
    message === "Invalid folder name" ||
    message === "Drafts folder was not found" ||
    message === "Message was not found" ||
    message === "Message is larger than the read limit" ||
    message === "since is not a date" ||
    message === "before is not a date" ||
    message === "From is empty" ||
    message === "message id is empty" ||
    message === "IMAP authentication failed" ||
    message === "IMAP connection failed" ||
    message === "IMAP request failed" ||
    message === "IMAP credentials are not configured"
  );
}

function safeImapError(error: unknown): Error {
  const message = error instanceof Error ? error.message : "";
  if (/auth/i.test(message)) return new Error("IMAP authentication failed");
  if (/connect|timeout|ECONN|greeting|ENOTFOUND/i.test(message)) {
    return new Error("IMAP connection failed");
  }
  return new Error("IMAP request failed");
}

function addresses(
  value: Array<{ address?: string; name?: string }> | undefined,
): string {
  if (!value) return "";
  return value
    .map((entry) => entry.address || entry.name || "")
    .filter((entry) => entry.length > 0)
    .join(", ");
}

function headerMap(raw: Buffer | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!raw) return map;
  const unfolded = raw.toString("utf8").replace(/\r?\n[ \t]+/g, " ");
  for (const line of unfolded.split(/\r?\n/)) {
    const index = line.indexOf(":");
    if (index <= 0) continue;
    map.set(line.slice(0, index).trim().toLowerCase(), line.slice(index + 1).trim());
  }
  return map;
}

function splitIds(value: string | undefined): string[] {
  if (!value) return [];
  return value.split(/\s+/).filter((part) => part.length > 0);
}

async function withClient<T>(
  config: ServerConfig,
  credentials: ImapCredentials,
  fn: (client: ImapFlow) => Promise<T>,
): Promise<T> {
  const client = new ImapFlow({
    host: config.imapHost,
    port: config.imapPort,
    secure: config.imapSecure,
    auth: { user: credentials.username, pass: credentials.password },
    tls: {
      servername: config.imapTlsServername,
      rejectUnauthorized: config.imapTlsRejectUnauthorized,
    },
    logger: false,
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 30000,
  });
  try {
    await client.connect();
    return await fn(client);
  } catch (error) {
    if (error instanceof Error && safeMessage(error.message)) throw error;
    throw safeImapError(error);
  } finally {
    try {
      await client.logout();
    } catch {
      client.close();
    }
  }
}

async function draftsFolder(client: ImapFlow, config: ServerConfig): Promise<string> {
  if (config.draftsFolder) return assertFolder(config.draftsFolder);
  const boxes = await client.list();
  const special = boxes.find((box) => box.specialUse === "\\Drafts");
  if (special) return special.path;
  const named = boxes.find(
    (box) => box.path === "Drafts" || box.name === "Drafts" || box.path === "INBOX.Drafts",
  );
  if (named) return named.path;
  throw new Error("Drafts folder was not found");
}

export async function listFolders(
  config: ServerConfig,
  credentials: ImapCredentials,
): Promise<FolderInfo[]> {
  return withClient(config, credentials, async (client) => {
    const boxes = await client.list();
    return boxes.map((box: ListResponse) => ({
      path: box.path,
      name: box.name,
      specialUse: box.specialUse || undefined,
    }));
  });
}

export async function searchMessages(
  config: ServerConfig,
  credentials: ImapCredentials,
  query: SearchQuery,
): Promise<MessageSummary[]> {
  const folder = assertFolder(query.folder || "INBOX");
  const limit = Math.min(
    query.limit ?? config.searchDefaultLimit,
    config.searchMaxLimit,
  );
  return withClient(config, credentials, async (client) => {
    const lock = await client.getMailboxLock(folder);
    try {
      const criteria: Record<string, unknown> = {};
      if (query.text) criteria.text = query.text;
      if (query.from) criteria.from = query.from;
      if (query.to) criteria.to = query.to;
      if (query.subject) criteria.subject = query.subject;
      if (query.since) {
        const since = new Date(query.since);
        if (Number.isNaN(since.getTime())) throw new Error("since is not a date");
        criteria.since = since;
      }
      if (query.before) {
        const before = new Date(query.before);
        if (Number.isNaN(before.getTime())) throw new Error("before is not a date");
        criteria.before = before;
      }
      if (query.seen === true) criteria.seen = true;
      if (query.seen === false) criteria.unseen = true;
      if (Object.keys(criteria).length === 0) criteria.all = true;
      const uids = await client.search(criteria, { uid: true });
      const selected = (uids || []).slice(-limit);
      if (selected.length === 0) return [];
      const summaries: MessageSummary[] = [];
      for await (const msg of client.fetch(
        selected.join(","),
        { envelope: true, flags: true, uid: true, internalDate: true, size: true },
        { uid: true },
      )) {
        summaries.push(summaryOf(msg));
      }
      return summaries;
    } finally {
      lock.release();
    }
  });
}

function isoDate(value: Date | string | undefined): string | undefined {
  if (!value) return undefined;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toISOString();
}

function summaryOf(msg: FetchMessageObject): MessageSummary {
  return {
    uid: msg.uid,
    subject: msg.envelope?.subject ?? "",
    from: addresses(msg.envelope?.from),
    to: addresses(msg.envelope?.to),
    date: isoDate(msg.envelope?.date) ?? isoDate(msg.internalDate),
    flags: msg.flags ? [...msg.flags] : [],
    size: msg.size,
  };
}

export async function readMessage(
  config: ServerConfig,
  credentials: ImapCredentials,
  folder: string,
  uid: number,
): Promise<MessageBody> {
  const mailbox = assertFolder(folder);
  return withClient(config, credentials, async (client) => {
    const lock = await client.getMailboxLock(mailbox);
    try {
      const sized = await client.fetchOne(
        String(uid),
        { size: true, uid: true },
        { uid: true },
      );
      if (!sized) throw new Error("Message was not found");
      if ((sized.size ?? 0) > config.maxMessageBytes) {
        throw new Error("Message is larger than the read limit");
      }
      const msg = await client.fetchOne(
        String(uid),
        { source: true, uid: true },
        { uid: true },
      );
      if (!msg || !msg.source) throw new Error("Message was not found");
      const parsed = await simpleParser(msg.source);
      const text = parsed.text ?? "";
      const html = typeof parsed.html === "string" ? parsed.html : "";
      const body = text || html;
      const references = Array.isArray(parsed.references)
        ? parsed.references
        : splitIds(parsed.references);
      return {
        folder: mailbox,
        uid,
        subject: parsed.subject ?? "",
        from: parsed.from?.text ?? "",
        to: parsed.to ? (Array.isArray(parsed.to) ? parsed.to.map((item) => item.text).join(", ") : parsed.to.text) : "",
        cc: parsed.cc ? (Array.isArray(parsed.cc) ? parsed.cc.map((item) => item.text).join(", ") : parsed.cc.text) : "",
        date: parsed.date?.toISOString(),
        messageId: parsed.messageId,
        inReplyTo: parsed.inReplyTo,
        references,
        text: body.length > TEXT_CAP ? body.slice(0, TEXT_CAP) : body,
        truncated: body.length > TEXT_CAP,
      };
    } finally {
      lock.release();
    }
  });
}

export async function createDraft(
  config: ServerConfig,
  credentials: ImapCredentials,
  request: DraftRequest,
): Promise<DraftResult> {
  return withClient(config, credentials, async (client) => {
    let subject = request.subject;
    let inReplyTo = request.inReplyTo;
    let references = request.references ? [...request.references] : undefined;
    if (request.replyToUid) {
      const folder = assertFolder(request.replyToFolder || "INBOX");
      const lock = await client.getMailboxLock(folder);
      try {
        const msg = await client.fetchOne(
          String(request.replyToUid),
          { envelope: true, headers: ["references", "message-id", "subject"] },
          { uid: true },
        );
        if (!msg) throw new Error("Message was not found");
        const headers = headerMap(msg.headers);
        const parentId = msg.envelope?.messageId || headers.get("message-id");
        if (!inReplyTo && parentId) inReplyTo = parentId;
        if (!references) references = splitIds(headers.get("references"));
        if (subject === undefined) {
          const original = msg.envelope?.subject || headers.get("subject") || "";
          subject = /^re:/i.test(original) || !original ? original : `Re: ${original}`;
        }
      } finally {
        lock.release();
      }
    }
    const folder = await draftsFolder(client, config);
    const mime = buildDraftMime({
      from: credentials.username,
      to: request.to,
      cc: request.cc,
      bcc: request.bcc,
      subject,
      text: request.text,
      html: request.html,
      inReplyTo,
      references,
    });
    const appended = await client.append(
      folder,
      Buffer.from(mime),
      [...DRAFT_APPEND_FLAGS],
      new Date(),
    );
    if (!appended) throw new Error("IMAP request failed");
    return {
      folder,
      uid: appended.uid,
      flags: [...DRAFT_APPEND_FLAGS],
    };
  });
}
