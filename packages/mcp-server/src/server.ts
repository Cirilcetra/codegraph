import { randomUUID } from "node:crypto";
import type { Server as HttpServer } from "node:http";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import express, { type Request, type Response, type NextFunction, Router } from "express";
import { ALL_TOOLS } from "./tools/index.js";
import { registerToolsWithQueryLog } from "./middleware/query-log.js";
import { registerViewerApiRoutes } from "./viewer-routes.js";
import type { Logger, ServerConfig, ToolDeps } from "./types.js";

export interface CreateMcpServerOptions {
  deps: ToolDeps;
  /** Optional name/version override; defaults to "codegraph" / package version. */
  serverInfo?: { name: string; version: string } | undefined;
}

/** Build an MCP server, register every tool (with optional query-log middleware), and return it (unconnected). */
export function createMcpServer(opts: CreateMcpServerOptions): McpServer {
  const info = opts.serverInfo ?? { name: "codegraph", version: "0.0.0" };
  const server = new McpServer(info, {
    capabilities: { tools: {}, logging: {} },
  });
  registerToolsWithQueryLog(server, ALL_TOOLS, opts.deps);
  return server;
}

export interface StartSseServerOptions {
  deps: ToolDeps;
  config: ServerConfig;
  serverInfo?: { name: string; version: string } | undefined;
  /**
   * Absolute path to the directory containing the static viewer HTML/JS/CSS.
   * When supplied the server exposes:
   *   GET /viewer         → index.html
   *   GET /viewer/*       → other static assets
   *   GET /api/repos      → unauthenticated JSON API
   *   GET /api/graph      → unauthenticated JSON API
   * Routes are served WITHOUT bearer-auth (loopback-only server, browser client).
   */
  viewerDir?: string | undefined;
}

export interface StartedSseServer {
  /** Underlying Node HTTP server. */
  httpServer: HttpServer;
  /** Resolved listen address (handy when port=0 in tests). */
  address: { host: string; port: number };
  /** Graceful shutdown: close transports, then HTTP server, then deps. */
  close(): Promise<void>;
}

/**
 * Boot an HTTP server that exposes the MCP protocol over SSE on `${host}:${port}`.
 *
 * Endpoints (per the v1.x SDK example):
 *   GET  /mcp        - establish SSE stream
 *   POST /messages   - client -> server JSON-RPC messages
 *   GET  /healthz    - unauthenticated liveness probe
 *
 * Every authenticated request must include `Authorization: Bearer <token>`.
 */
export async function startSseServer(opts: StartSseServerOptions): Promise<StartedSseServer> {
  const { deps, config } = opts;
  const logger: Logger | undefined = deps.logger;
  const app = express();
  app.use(express.json({ limit: "2mb" }));

  app.get("/healthz", (_req, res) => {
    res.status(200).json({ ok: true });
  });

  // Viewer + public API — registered BEFORE bearer auth (browser-accessible on loopback).
  if (opts.viewerDir) {
    const viewerDir = opts.viewerDir;
    // Serve index.html directly on both /viewer and /viewer/. We avoid
    // res.redirect("/viewer/") here because Express's default non-strict
    // routing makes "/viewer" match "/viewer/" too, which would loop.
    const sendIndex = (_req: Request, res: Response, next: NextFunction): void => {
      res.sendFile(join(viewerDir, "index.html"), (err) => {
        if (err) next(err);
      });
    };
    app.get("/viewer", sendIndex);
    app.get("/viewer/", sendIndex);
    // Any additional static assets (future css/js/images) under /viewer/<file>.
    // `fallthrough: false` so a missing file returns 404 instead of cascading
    // into the bearer-auth middleware below.
    app.use(
      "/viewer",
      express.static(viewerDir, { index: false, fallthrough: false }),
    );
    // Mount the graph API routes (unauthenticated; loopback-only).
    const apiRouter = Router();
    registerViewerApiRoutes(apiRouter, deps.graph);
    app.use(apiRouter);
  }

  app.use(bearerAuthMiddleware(config.bearerToken, logger));

  const transports = new Map<string, SSEServerTransport>();

  app.get("/mcp", async (_req: Request, res: Response) => {
    let transport: SSEServerTransport;
    try {
      transport = new SSEServerTransport("/messages", res);
    } catch (err) {
      logger?.error("failed to create SSE transport", {
        error: err instanceof Error ? err.message : String(err),
      });
      if (!res.headersSent) res.status(500).send("Failed to establish SSE stream");
      return;
    }
    const sessionId = transport.sessionId;
    transports.set(sessionId, transport);
    transport.onclose = () => {
      transports.delete(sessionId);
      logger?.info("sse session closed", { sessionId });
    };

    const server = createMcpServer({ deps, serverInfo: opts.serverInfo });
    try {
      await server.connect(transport);
      logger?.info("sse session opened", { sessionId });
    } catch (err) {
      logger?.error("server.connect failed", {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      transports.delete(sessionId);
      if (!res.headersSent) res.status(500).send("MCP connect failed");
    }
  });

  app.post("/messages", async (req: Request, res: Response) => {
    const sessionId = req.query.sessionId as string | undefined;
    if (!sessionId) {
      res.status(400).json({ error: "Missing sessionId query parameter" });
      return;
    }
    const transport = transports.get(sessionId);
    if (!transport) {
      res.status(404).json({ error: "No active session for sessionId" });
      return;
    }
    try {
      await transport.handlePostMessage(req, res, req.body);
    } catch (err) {
      logger?.error("handlePostMessage failed", {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      if (!res.headersSent) res.status(500).json({ error: "Failed to handle message" });
    }
  });

  const httpServer = await new Promise<HttpServer>((resolve, reject) => {
    const srv = app.listen(config.port, config.host, () => resolve(srv)).on("error", reject);
  });

  const address = httpServer.address();
  if (address === null || typeof address === "string") {
    throw new Error("HTTP server bound to unexpected address");
  }
  logger?.info("codegraph mcp server listening", {
    host: address.address,
    port: address.port,
    tools: ALL_TOOLS.length,
  });

  const started: StartedSseServer = {
    httpServer,
    address: { host: address.address, port: address.port },
    async close() {
      for (const [id, t] of transports) {
        try {
          await t.close();
        } catch {
          // best-effort
        }
        transports.delete(id);
      }
      await new Promise<void>((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()));
      });
      await deps.cache.close?.();
      await deps.graph.close?.();
    },
  };
  return started;
}

function bearerAuthMiddleware(expectedToken: string, logger?: Logger) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const header = req.header("authorization") ?? req.header("Authorization");
    if (!header || !header.toLowerCase().startsWith("bearer ")) {
      logger?.warn("auth missing", { path: req.path });
      res.status(401).json({ error: "Missing bearer token" });
      return;
    }
    const presented = header.slice("bearer ".length).trim();
    if (!safeEqual(presented, expectedToken)) {
      logger?.warn("auth rejected", { path: req.path });
      res.status(403).json({ error: "Invalid bearer token" });
      return;
    }
    next();
  };
}

/** Constant-time string compare to avoid timing leaks on the bearer token check. */
function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/** Generate a fresh bearer token (32 hex chars). */
export function generateBearerToken(): string {
  return randomUUID().replace(/-/g, "");
}
