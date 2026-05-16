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
   * Round-trips a tiny generation + embedding call. Used by
   * `codegraph config llm test` to verify wire-up before indexing.
   */
  selfTest(): Promise<{
    embedDims: number;
    generationOk: boolean;
    embedLatencyMs: number;
    generateLatencyMs: number;
  }>;
}
