import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express, {
  type NextFunction,
  type Request,
  type Response,
} from "express";
import { createAccessVerifier, type AccessVerifier } from "./auth.js";
import type { ServerConfig } from "./config.js";
import { errorName, logError, logInfo } from "./log.js";
import { clientKey, RateLimiter } from "./rate-limit.js";
import type { SecretCache } from "./secrets.js";
import { createMcpServer } from "./tools.js";

function hostnameOf(header: string): string {
  if (header.startsWith("[")) {
    const end = header.indexOf("]");
    return end === -1 ? header : header.slice(1, end);
  }
  return header.replace(/:\d+$/, "");
}

function hostAllowed(header: string | undefined, allowed: string[]): boolean {
  if (allowed.length === 0) return true;
  if (!header) return false;
  const host = hostnameOf(header).toLowerCase();
  return allowed.some((item) => item.toLowerCase() === host);
}

function bearerToken(req: Request): string | undefined {
  const header = req.header("authorization");
  if (!header) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match?.[1]?.trim() || undefined;
}

function isLoopback(req: Request): boolean {
  const ip = req.socket.remoteAddress ?? "";
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
}

function toolName(body: unknown): string | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body))
    return undefined;
  const record = body as { method?: unknown; params?: { name?: unknown } };
  if (
    record.method === "tools/call" &&
    typeof record.params?.name === "string"
  ) {
    return record.params.name;
  }
  if (typeof record.method === "string") return record.method;
  return undefined;
}

export function createApp(
  config: ServerConfig,
  cache: SecretCache,
  verifyAccess?: AccessVerifier,
): express.Express {
  const app = express();
  const verify = config.access
    ? (verifyAccess ?? createAccessVerifier(config.access))
    : undefined;
  const limiter = new RateLimiter(
    config.rateLimitPerMinute,
    config.globalRateLimitPerMinute,
  );
  app.disable("x-powered-by");
  app.use(express.json({ limit: config.maxBodyBytes }));
  app.use(
    (error: unknown, _req: Request, res: Response, next: NextFunction) => {
      const typed = error as { type?: string; status?: number };
      if (typed?.type === "entity.too.large" || typed?.status === 413) {
        res.status(413).json({ error: "request too large" });
        return;
      }
      if (error instanceof SyntaxError) {
        res.status(400).json({ error: "invalid json" });
        return;
      }
      next(error);
    },
  );

  app.get("/healthz", (req, res) => {
    if (!isLoopback(req)) {
      res.status(404).json({ error: "not found" });
      return;
    }
    res.status(200).json({ ok: true });
  });

  const handleMcp = async (req: Request, res: Response) => {
    const started = Date.now();
    const tool = toolName(req.body);
    if (!hostAllowed(req.header("host"), config.allowedHosts)) {
      logInfo({
        msg: "rejected host",
        method: req.method,
        path: req.path,
        status: 403,
      });
      res.status(403).json({ error: "forbidden" });
      return;
    }
    const key = clientKey(
      req.socket.remoteAddress,
      req.header("cf-connecting-ip"),
    );
    if (!limiter.allow(key)) {
      logInfo({
        msg: "rate limited",
        method: req.method,
        path: req.path,
        status: 429,
        tool,
      });
      res.status(429).json({ error: "rate limited" });
      return;
    }
    if (!verify) {
      logError({
        msg: "Access authentication unavailable",
        method: req.method,
        path: req.path,
        status: 503,
      });
      res.status(503).json({ error: "unavailable" });
      return;
    }
    // Accept the Access JWT as either the assertion header Cloudflare
    // injects, or an Authorization Bearer token (the form OAuth clients
    // such as Muse and ChatGPT send). A forged email header alone is
    // never accepted — verify() only trusts a signed JWT or a token
    // Access itself validates.
    const assertion = req.header("cf-access-jwt-assertion");
    const bearer = bearerToken(req);
    if (!(await verify(assertion)) && !(await verify(bearer))) {
      logInfo({
        msg: "unauthorized",
        method: req.method,
        path: req.path,
        status: 401,
        tool,
      });
      res.setHeader("WWW-Authenticate", 'Bearer realm="mcp"');
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    if (req.method === "GET" || req.method === "DELETE") {
      logInfo({
        msg: "method not allowed",
        method: req.method,
        path: req.path,
        status: 405,
      });
      res.status(405).json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method not allowed." },
        id: null,
      });
      return;
    }
    if (req.method !== "POST") {
      res.status(405).json({ error: "method not allowed" });
      return;
    }
    const mcp = createMcpServer(config, cache);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res, req.body);
      res.on("close", () => {
        void transport.close();
        void mcp.close();
      });
      logInfo({
        msg: "mcp request",
        method: req.method,
        path: req.path,
        status: res.statusCode,
        tool,
        durationMs: Date.now() - started,
      });
    } catch (error) {
      logError({
        msg: "mcp request failed",
        method: req.method,
        path: req.path,
        status: 500,
        tool,
        errorName: errorName(error),
        durationMs: Date.now() - started,
      });
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
      void transport.close();
      void mcp.close();
    }
  };

  app.all("/mcp", (req, res) => {
    void handleMcp(req, res);
  });
  return app;
}
