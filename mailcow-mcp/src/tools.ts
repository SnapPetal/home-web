import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import type { ServerConfig } from "./config.js";
import {
  createDraft,
  listFolders,
  readMessage,
  searchMessages,
  type DraftRequest,
  type SearchQuery,
} from "./imap.js";
import type { SecretCache } from "./secrets.js";

function text(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
  };
}

function failure(error: unknown) {
  const message = error instanceof Error ? error.message : "Request failed";
  return {
    content: [{ type: "text" as const, text: message }],
    isError: true as const,
  };
}

function requireImap(cache: SecretCache) {
  const credentials = cache.imap();
  if (!credentials) throw new Error("IMAP credentials are not configured");
  return credentials;
}

export function createMcpServer(config: ServerConfig, cache: SecretCache): McpServer {
  const server = new McpServer({
    name: "mailcow-imap",
    version: "0.1.0",
  });

  server.registerTool(
    "list_folders",
    {
      title: "List folders",
      description: "List IMAP folders for the configured mailbox. Does not return message bodies.",
      inputSchema: {},
    },
    async () => {
      try {
        return text(await listFolders(config, requireImap(cache)));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "search_messages",
    {
      title: "Search messages",
      description:
        "Search one IMAP folder and return envelope fields for the newest matches. Does not return message bodies.",
      inputSchema: {
        folder: z.string().optional().describe("Folder path. Defaults to INBOX."),
        text: z.string().optional().describe("Text to match."),
        from: z.string().optional(),
        to: z.string().optional(),
        subject: z.string().optional(),
        since: z.string().optional().describe("Inclusive ISO-8601 date."),
        before: z.string().optional().describe("Exclusive ISO-8601 date."),
        seen: z.boolean().optional(),
        limit: z.number().int().min(1).max(config.searchMaxLimit).optional(),
      },
    },
    async (query: SearchQuery) => {
      try {
        return text(await searchMessages(config, requireImap(cache), query));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "read_message",
    {
      title: "Read message",
      description: "Read one message by folder and UID. Large messages are refused.",
      inputSchema: {
        folder: z.string().describe("Folder path."),
        uid: z.number().int().positive(),
      },
    },
    async ({ folder, uid }: { folder: string; uid: number }) => {
      try {
        return text(await readMessage(config, requireImap(cache), folder, uid));
      } catch (error) {
        return failure(error);
      }
    },
  );

  server.registerTool(
    "create_draft",
    {
      title: "Create draft",
      description:
        "Append a message to the Drafts folder with the \\Draft flag. Does not send it. Pass inReplyTo and references, or replyToUid, to thread a reply.",
      inputSchema: {
        to: z.array(z.string()).optional(),
        cc: z.array(z.string()).optional(),
        bcc: z.array(z.string()).optional(),
        subject: z.string().optional(),
        text: z.string().describe("Plain-text body."),
        html: z.string().optional().describe("HTML alternative body."),
        inReplyTo: z.string().optional().describe("Parent Message-ID."),
        references: z.array(z.string()).optional(),
        replyToFolder: z.string().optional(),
        replyToUid: z.number().int().positive().optional(),
      },
    },
    async (request: DraftRequest) => {
      try {
        return text(await createDraft(config, requireImap(cache), request));
      } catch (error) {
        return failure(error);
      }
    },
  );

  return server;
}
