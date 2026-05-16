/**
 * Shape of `~/.codegraph/config.json` and the in-memory resolved config.
 *
 * The on-disk file is partial; defaults are applied on load. Keeping the
 * shape co-located with shared types so cli / ingestion / mcp-server all
 * speak the same vocabulary.
 */

export type LlmMode = "managed" | "byo" | "local";

export type LlmProvider = "openai" | "anthropic" | "google" | "ollama";

export interface LlmProviderConfig {
  provider: LlmProvider;
  model: string;
}

export interface LlmEmbeddingConfig extends LlmProviderConfig {
  dimension: number;
}

export interface LlmConfig {
  mode: LlmMode;
  generation: LlmProviderConfig;
  embeddings: LlmEmbeddingConfig;
  /**
   * Optional local reasoning tier. When set, `LlmRouter.localGenerate()` routes to this
   * model instead of the primary `generation` model. Intended for cheap, latency-tolerant
   * tasks like summarisation and classification that run inside tool handlers, so that the
   * expensive frontier model (Cursor/Claude) only sees pre-digested output.
   *
   * Defaults to `{ provider: "ollama", model: "qwen2.5-coder:1.5b" }` when unset but an
   * Ollama preset is active. Falls back to `generation` when Ollama is unavailable.
   */
  localReasoning?: LlmProviderConfig;
  /** Optional API base URL override (e.g. for self-hosted OpenAI-compatible). */
  baseUrl?: string;
}

export interface ServerConfig {
  /** SSE port for the local MCP server. */
  port: number;
  /** Single bearer token used by Claude Code / Cursor to authenticate. */
  bearerToken: string;
}

/**
 * Where the embedded Kuzu graph and any auxiliary on-disk state live. `dbPath` is
 * optional - when missing the storage layer falls back to `~/.codegraph/graph`.
 */
export interface DataConfig {
  dbPath?: string;
}

export interface CodegraphConfig {
  llm: LlmConfig;
  server: ServerConfig;
  data: DataConfig;
}

export const DEFAULT_CONFIG: CodegraphConfig = {
  llm: {
    mode: "byo",
    generation: { provider: "openai", model: "gpt-4o-mini" },
    embeddings: {
      provider: "openai",
      model: "text-embedding-3-small",
      dimension: 1536,
    },
  },
  server: {
    port: 3748,
    bearerToken: "",
  },
  data: {},
};

export const LLM_PRESETS: Record<string, Pick<LlmConfig, "mode" | "generation" | "embeddings" | "localReasoning">> = {
  "managed-stub": {
    mode: "managed",
    generation: { provider: "openai", model: "gpt-4o-mini" },
    embeddings: {
      provider: "openai",
      model: "text-embedding-3-small",
      dimension: 1536,
    },
    localReasoning: { provider: "ollama", model: "qwen2.5-coder:1.5b" },
  },
  "byo-openai": {
    mode: "byo",
    generation: { provider: "openai", model: "gpt-4o-mini" },
    embeddings: {
      provider: "openai",
      model: "text-embedding-3-small",
      dimension: 1536,
    },
    localReasoning: { provider: "ollama", model: "qwen2.5-coder:1.5b" },
  },
  "byo-anthropic": {
    mode: "byo",
    generation: { provider: "anthropic", model: "claude-3-5-haiku-latest" },
    // Anthropic has no embedding API; fall back to OpenAI for embeddings.
    embeddings: {
      provider: "openai",
      model: "text-embedding-3-small",
      dimension: 1536,
    },
    localReasoning: { provider: "ollama", model: "qwen2.5-coder:1.5b" },
  },
  "byo-google": {
    mode: "byo",
    generation: { provider: "google", model: "gemini-1.5-flash-latest" },
    embeddings: {
      provider: "google",
      model: "text-embedding-004",
      dimension: 768,
    },
    localReasoning: { provider: "ollama", model: "qwen2.5-coder:1.5b" },
  },
  "local-ollama": {
    mode: "local",
    generation: { provider: "ollama", model: "qwen2.5-coder:1.5b" },
    embeddings: {
      provider: "ollama",
      model: "nomic-embed-text",
      dimension: 768,
    },
    localReasoning: { provider: "ollama", model: "qwen2.5-coder:1.5b" },
  },
  /**
   * Any OpenAI-compatible local server (llama.cpp, LM Studio, vLLM, LocalAI).
   * `baseUrl` must be set separately in LlmConfig (e.g. http://localhost:8080/v1).
   * Model names default to common values but should be overridden to match whatever
   * the user has loaded in their server.
   */
  "local-openai-compatible": {
    mode: "local",
    generation: { provider: "openai", model: "qwen2.5-coder" },
    embeddings: {
      provider: "openai",
      model: "nomic-embed-text",
      dimension: 768,
    },
  },
};
