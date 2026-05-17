/**
 * Phase-2 dependency contracts.
 *
 * The MCP server intentionally depends on small interfaces here rather than concrete
 * `@codegraph/graph-db` / `@codegraph/llm-router` packages. The CLI wires real implementations
 * at boot; tests pass in fakes. This keeps the Phase-2 server unit-testable in isolation
 * even before Phase-1 packages have been built.
 */

/** A single result row returned by a Cypher query. */
export type GraphRow = Record<string, unknown>;

/** Minimal surface area required from the FalkorDB client. */
export interface GraphClient {
  /** Run a read-only Cypher query and return rows. */
  query<T extends GraphRow = GraphRow>(
    cypher: string,
    params?: Record<string, unknown>,
  ): Promise<T[]>;
  /** Optional disposer; the server calls this on shutdown if present. */
  close?(): Promise<void>;
}

export interface LlmMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

/** Embedding-namespace metadata for a router instance. */
export interface EmbeddingNamespace {
  provider: string;
  model: string;
  dimension: number;
}

/** Minimal surface area required from the LLM router. */
export interface LlmRouter {
  embed(texts: string[]): Promise<number[][]>;
  generate(opts: {
    system?: string;
    messages: LlmMessage[];
    maxTokens?: number;
    temperature?: number;
  }): Promise<string>;
  /**
   * Generate using the local reasoning tier (Ollama). Tool handlers call this to produce
   * summaries and verdicts without consuming frontier-model tokens. Falls back to
   * `generate()` when no local model is configured.
   */
  localGenerate(opts: {
    system?: string;
    messages: LlmMessage[];
    maxTokens?: number;
    temperature?: number;
  }): Promise<string>;
  /** True when a dedicated local Ollama model is wired up and ready. */
  hasLocalTier(): boolean;
  readonly embeddingNamespace: EmbeddingNamespace;
}

/** Generic key/value cache surface used by the tool layer. */
export interface ToolCache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  close?(): Promise<void>;
}

/** Semantic answer cache — optional, surfaced to composite tools only. */
export interface SemanticAnswerCache {
  get(questionEmbedding: number[], graphContentHash: string): Promise<string | null>;
  set(questionEmbedding: number[], answer: string, graphContentHash: string): Promise<void>;
}

/** Provides a content hash of the current graph state for cache invalidation. */
export interface GraphStats {
  nodes: Record<string, number>;
  edges: Record<string, number>;
}

/** Bundle of services passed to every tool handler. */
export interface ToolDeps {
  graph: GraphClient;
  llm: LlmRouter;
  cache: ToolCache;
  /** TTL for cached tool results, in seconds. Defaults to 30. */
  cacheTtlSeconds?: number;
  /** Optional semantic answer cache. When present, codegraph_task checks it first. */
  semanticCache?: SemanticAnswerCache;
  /** Snapshot of graph stats for content-hash cache invalidation. Fetched lazily. */
  graphStats?: () => Promise<GraphStats>;
  logger?: Logger;
  /**
   * Absolute path to a JSONL file where tool calls are appended for later
   * memory distillation. When omitted the query-log middleware is disabled.
   * Typically `~/.codegraph/memory/<repoId>/mcp-queries.jsonl`.
   */
  queryLogPath?: string;
}

export interface Logger {
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
}

/** Resolved runtime configuration for the SSE server. */
export interface ServerConfig {
  /** Port to bind; defaults to 3748. */
  port: number;
  /** Hostname to bind; defaults to 127.0.0.1 (loopback-only). */
  host: string;
  /** Bearer token required on every HTTP request. */
  bearerToken: string;
  /** TTL applied to cached tool results. */
  cacheTtlSeconds: number;
}
