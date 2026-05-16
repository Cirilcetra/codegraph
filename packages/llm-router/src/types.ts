import type { EmbeddingNamespace, LlmConfig } from "@codegraph/shared";

export interface GenerateMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface GenerateOptions {
  system?: string;
  messages: GenerateMessage[];
  temperature?: number;
  maxTokens?: number;
}

export interface ResolvedLlmConfig extends LlmConfig {
  embeddingNamespace: EmbeddingNamespace;
}

export interface LlmRouter {
  config: ResolvedLlmConfig;
  embed(texts: string[]): Promise<number[][]>;
  generate(opts: GenerateOptions): Promise<string>;
  /**
   * Generate using the local reasoning tier (Ollama qwen2.5-coder:1.5b by default).
   * Used by tool handlers to produce summaries, verdicts, and structured classification
   * without burning frontier-model tokens. Falls back to `generate()` when no local
   * tier is configured.
   */
  localGenerate(opts: GenerateOptions): Promise<string>;
  /** True when a dedicated local reasoning model is configured and reachable. */
  hasLocalTier(): boolean;
  /**
   * Round-trips a tiny generation + embedding call. Used by
   * `codegraph config llm test` to verify wire-up before indexing.
   */
  selfTest(): Promise<{
    embedDims: number;
    generationOk: boolean;
    localGenerationOk: boolean;
    embedLatencyMs: number;
    generateLatencyMs: number;
    localGenerateLatencyMs: number;
  }>;
}
