import { DEFAULT_CONFIG } from "@codegraph/shared";
import { InMemoryCache } from "./cache.js";
import {
  defaultConfigPath,
  readCodegraphConfig,
  resolveDbPath,
  resolveServerConfig,
} from "./config.js";
import { createConsoleLogger } from "./logger.js";
import { SemanticCache, computeGraphContentHash } from "./semantic-cache.js";
import { type StartedSseServer, startSseServer } from "./server.js";
import type { GraphClient, GraphStats, LlmRouter, SemanticAnswerCache, ServerConfig, ToolDeps } from "./types.js";

export interface StartMcpServerOptions {
  /** Port override; defaults to the value in config or {@link MCP_PORT}. */
  port?: number;
  host?: string;
  configPath?: string;
  /** Optional override for the embedded Kuzu graph directory. */
  dbPath?: string;
  /** Custom deps for tests; if provided, skips loading Phase-1 packages. */
  deps?: Partial<ToolDeps>;
  /**
   * Absolute path to the viewer static assets directory.
   * Forwarded to {@link startSseServer}; enables /viewer and /api/* routes.
   */
  viewerDir?: string;
}

/**
 * High-level CLI-facing helper. Reads `~/.codegraph/config.json`, wires up the embedded
 * Kuzu graph client and the LLM router from the Phase-1 packages, and boots the SSE
 * server. The tool-result cache is an in-process LRU; we no longer require Redis.
 *
 * Returns the running {@link StartedSseServer} so the caller can await graceful shutdown.
 */
export async function startMcpServer(
  portOrOptions?: number | StartMcpServerOptions,
): Promise<StartedSseServer> {
  const options: StartMcpServerOptions =
    typeof portOrOptions === "number" ? { port: portOrOptions } : (portOrOptions ?? {});
  const logger = createConsoleLogger();

  const overrides: Partial<ServerConfig> = {};
  if (options.port !== undefined) overrides.port = options.port;
  if (options.host !== undefined) overrides.host = options.host;

  const { config, configPath, created } = await resolveServerConfig({
    ...(options.configPath !== undefined ? { configPath: options.configPath } : {}),
    overrides,
  });
  if (created) logger.info("generated new bearer token", { configPath });

  const fileConfig = await readCodegraphConfig(options.configPath ?? defaultConfigPath());
  const dbPath = options.dbPath ?? resolveDbPath(fileConfig);

  const cache = options.deps?.cache ?? new InMemoryCache();
  const graph = options.deps?.graph ?? (await loadGraphClient(dbPath));
  const llm = options.deps?.llm ?? (await loadLlmRouter(options.configPath ?? defaultConfigPath()));
  const semanticCache: SemanticAnswerCache =
    options.deps?.semanticCache ?? SemanticCache.forDefaultPath();

  // Lazily-computed graph stats for semantic cache invalidation. We cache the stats
  // object for 30s so repeated tool calls in the same session don't hammer the graph.
  let cachedStats: { value: GraphStats; expiresAt: number } | null = null;
  async function graphStats(): Promise<GraphStats> {
    if (cachedStats && cachedStats.expiresAt > Date.now()) return cachedStats.value;
    const rows = await graph.query<{ kind: string; count: number }>(
      "MATCH (n:Symbol) RETURN n.kind AS kind, count(n) AS count",
    );
    const edgeRows = await graph.query<{ kind: string; count: number }>(
      "MATCH ()-[r]->() RETURN type(r) AS kind, count(r) AS count",
    );
    const nodes: Record<string, number> = {};
    for (const r of rows) nodes[r.kind] = Number(r.count);
    const edges: Record<string, number> = {};
    for (const r of edgeRows) edges[r.kind] = Number(r.count);
    const value: GraphStats = { nodes, edges };
    cachedStats = { value, expiresAt: Date.now() + 30_000 };
    return value;
  }

  // Set up MCP query log path at ~/.codegraph/memory/mcp-queries.jsonl so every
  // tool call is logged for later memory distillation (codegraph memory ingest).
  const { homedir } = await import("node:os");
  const { join } = await import("node:path");
  const queryLogPath = join(homedir(), ".codegraph", "memory", "mcp-queries.jsonl");

  const deps: ToolDeps = {
    graph,
    llm,
    cache,
    cacheTtlSeconds: config.cacheTtlSeconds,
    semanticCache,
    graphStats,
    logger,
    queryLogPath,
  };
  return startSseServer({ deps, config, viewerDir: options.viewerDir });
}

/** Dynamic import wrapper around `@codegraph/graph-db`. */
async function loadGraphClient(dbPath: string | undefined): Promise<GraphClient> {
  let mod: Record<string, unknown>;
  try {
    mod = (await import("@codegraph/graph-db")) as Record<string, unknown>;
  } catch (err) {
    throw new Error(
      `Failed to import @codegraph/graph-db. Run \`pnpm -r build\` first. Underlying error: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  const GraphDb = mod.GraphDb as
    | (new (opts: { dbPath?: string }) => GraphDbLike)
    | undefined;
  if (typeof GraphDb !== "function") {
    throw new Error("@codegraph/graph-db has no `GraphDb` export.");
  }
  const db = new GraphDb(dbPath !== undefined ? { dbPath } : {});
  await db.connect();
  await db.migrate();
  return {
    async query<T extends Record<string, unknown>>(
      cypher: string,
      params?: Record<string, unknown>,
    ): Promise<T[]> {
      const r = await db.query<T>(cypher, params ?? {});
      return r.data;
    },
    async close() {
      await db.close();
    },
  };
}

interface GraphDbLike {
  connect(): Promise<void>;
  close(): Promise<void>;
  migrate(): Promise<void>;
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    cypher: string,
    params?: Record<string, unknown>,
  ): Promise<{ data: T[] }>;
}

/** Dynamic import wrapper around `@codegraph/llm-router`. */
async function loadLlmRouter(configPath: string): Promise<LlmRouter> {
  let mod: Record<string, unknown>;
  try {
    mod = (await import("@codegraph/llm-router")) as Record<string, unknown>;
  } catch (err) {
    throw new Error(
      `Failed to import @codegraph/llm-router. Run \`pnpm -r build\` first. Underlying error: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  const createLlmRouter = mod.createLlmRouter as
    | ((opts: {
        config?: unknown;
        configPath?: string;
      }) => Promise<RouterLike> | RouterLike)
    | undefined;
  if (typeof createLlmRouter !== "function") {
    throw new Error("@codegraph/llm-router has no `createLlmRouter` export.");
  }
  // Read the persisted llm config out of the codegraph config file. If it's missing
  // (user ran `codegraph serve` before ever calling `codegraph config llm set`), fall
  // back to the shared DEFAULT_CONFIG so we at least surface a useful "missing API key"
  // error rather than a `Cannot read properties of undefined`.
  const fileConfig = await readCodegraphConfig(configPath);
  const llmConfig =
    (fileConfig.llm as { generation?: unknown; embeddings?: unknown } | undefined) ??
    undefined;
  const effectiveConfig =
    llmConfig && llmConfig.generation && llmConfig.embeddings ? llmConfig : DEFAULT_CONFIG.llm;
  const router = await createLlmRouter({
    config: effectiveConfig as unknown,
    configPath,
  });
  return adaptLlmRouter(router);
}

interface RouterLike {
  embed(texts: string[]): Promise<number[][]>;
  generate(opts: {
    system?: string;
    messages: { role: "system" | "user" | "assistant"; content: string }[];
    maxTokens?: number;
    temperature?: number;
  }): Promise<string>;
  localGenerate?(opts: {
    system?: string;
    messages: { role: "system" | "user" | "assistant"; content: string }[];
    maxTokens?: number;
    temperature?: number;
  }): Promise<string>;
  hasLocalTier?(): boolean;
  config?: {
    embeddingNamespace?: { provider: string; model: string; dimension: number };
    embeddings?: { provider: string; model: string; dimension: number };
  };
}

function adaptLlmRouter(router: RouterLike): LlmRouter {
  const ns =
    router.config?.embeddingNamespace ??
    (router.config?.embeddings
      ? {
          provider: router.config.embeddings.provider,
          model: router.config.embeddings.model,
          dimension: router.config.embeddings.dimension,
        }
      : { provider: "unknown", model: "unknown", dimension: 0 });
  return {
    embed: (texts) => router.embed(texts),
    generate: (opts) => router.generate(opts),
    localGenerate: (opts) =>
      router.localGenerate ? router.localGenerate(opts) : router.generate(opts),
    hasLocalTier: () => router.hasLocalTier?.() ?? false,
    embeddingNamespace: ns,
  };
}
