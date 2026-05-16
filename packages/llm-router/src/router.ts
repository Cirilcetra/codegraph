import type { EmbeddingModel, LanguageModel } from "ai";
import { embedMany, generateText } from "ai";
import type { LlmConfig, LlmEmbeddingConfig, LlmProviderConfig } from "@codegraph/shared";
import { namespaceToString } from "@codegraph/shared";
import type { GenerateOptions, LlmRouter, ResolvedLlmConfig } from "./types.js";

export interface CreateRouterOptions {
  config: LlmConfig;
  env?: NodeJS.ProcessEnv;
}

export async function createLlmRouter(opts: CreateRouterOptions): Promise<LlmRouter> {
  const env = opts.env ?? process.env;
  const resolved: ResolvedLlmConfig = {
    ...opts.config,
    embeddingNamespace: {
      provider: opts.config.embeddings.provider,
      model: opts.config.embeddings.model,
      dimension: opts.config.embeddings.dimension,
    },
  };

  const generationModel = await buildGenerationModel(opts.config, env);
  const embeddingModel = await buildEmbeddingModel(opts.config.embeddings, env, opts.config.baseUrl);

  // Build a separate local reasoning model when configured. We attempt the build eagerly
  // so connectivity problems surface at startup (via selfTest) rather than mid-request.
  // On failure we fall back gracefully to the primary generation model.
  let localModel: LanguageModel | null = null;
  if (opts.config.localReasoning) {
    try {
      localModel = await buildGenerationModel(
        { ...opts.config, generation: opts.config.localReasoning },
        env,
      );
    } catch {
      // Non-fatal — local tier is optional. Tools fall back to primary generate().
      localModel = null;
    }
  }

  async function doEmbed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const { embeddings } = await embedMany({ model: embeddingModel, values: texts });
    return embeddings;
  }

  async function doGenerate(options: GenerateOptions): Promise<string> {
    const { text } = await generateText({
      model: generationModel,
      ...(options.system !== undefined ? { system: options.system } : {}),
      messages: options.messages,
      ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
      ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
    });
    return text;
  }

  async function doLocalGenerate(options: GenerateOptions): Promise<string> {
    const model = localModel ?? generationModel;
    const { text } = await generateText({
      model,
      ...(options.system !== undefined ? { system: options.system } : {}),
      messages: options.messages,
      ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
      ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
    });
    return text;
  }

  const router: LlmRouter = {
    config: resolved,
    embed: doEmbed,
    generate: doGenerate,
    localGenerate: doLocalGenerate,
    hasLocalTier: () => localModel !== null,
    async selfTest() {
      const embedStart = Date.now();
      const embeds = await doEmbed(["codegraph self-test"]);
      const embedLatencyMs = Date.now() - embedStart;

      const genStart = Date.now();
      const out = await doGenerate({
        messages: [{ role: "user", content: "Reply with the single word ok." }],
        maxTokens: 5,
        temperature: 0,
      });
      const generateLatencyMs = Date.now() - genStart;

      const localStart = Date.now();
      let localOut = "";
      try {
        localOut = await doLocalGenerate({
          messages: [{ role: "user", content: "Reply with the single word ok." }],
          maxTokens: 5,
          temperature: 0,
        });
      } catch {
        // Local tier failure is non-fatal in selfTest.
      }
      const localGenerateLatencyMs = Date.now() - localStart;

      return {
        embedDims: embeds[0]?.length ?? 0,
        generationOk: typeof out === "string" && out.length > 0,
        localGenerationOk: typeof localOut === "string" && localOut.length > 0,
        embedLatencyMs,
        generateLatencyMs,
        localGenerateLatencyMs,
      };
    },
  };
  return router;
}

/**
 * Used by the CLI's `config llm` printer; surfaces the resolved namespace
 * tag without forcing a provider import upstream.
 */
export function namespaceLabel(config: LlmConfig): string {
  return namespaceToString({
    provider: config.embeddings.provider,
    model: config.embeddings.model,
    dimension: config.embeddings.dimension,
  });
}

async function buildGenerationModel(
  config: LlmConfig,
  env: NodeJS.ProcessEnv,
): Promise<LanguageModel> {
  const provider = config.generation.provider;
  if (provider === "openai") return openaiText(config.generation, env, config.baseUrl);
  if (provider === "anthropic") return anthropicText(config.generation, env, config.baseUrl);
  if (provider === "google") return googleText(config.generation, env, config.baseUrl);
  if (provider === "ollama") return ollamaText(config.generation, env, config.baseUrl);
  throw new Error(`Unsupported generation provider: ${provider}`);
}

async function buildEmbeddingModel(
  config: LlmEmbeddingConfig,
  env: NodeJS.ProcessEnv,
  baseUrl?: string,
): Promise<EmbeddingModel<string>> {
  if (config.provider === "openai") return openaiEmbedding(config, env, baseUrl);
  if (config.provider === "google") return googleEmbedding(config, env);
  if (config.provider === "ollama") return ollamaEmbedding(config, env);
  if (config.provider === "anthropic") {
    // Anthropic has no embedding endpoint; fall back to OpenAI so the
    // pipeline keeps working when generation is anthropic.
    return openaiEmbedding(
      { provider: "openai", model: "text-embedding-3-small", dimension: 1536 },
      env,
    );
  }
  throw new Error(`Unsupported embedding provider: ${config.provider}`);
}

async function openaiText(
  config: LlmProviderConfig,
  env: NodeJS.ProcessEnv,
  baseUrl?: string,
): Promise<LanguageModel> {
  const { createOpenAI } = await import("@ai-sdk/openai");
  const openai = createOpenAI({
    ...(env.OPENAI_API_KEY ? { apiKey: env.OPENAI_API_KEY } : {}),
    ...(baseUrl ? { baseURL: baseUrl } : {}),
  });
  return openai(config.model);
}

async function openaiEmbedding(
  config: LlmEmbeddingConfig,
  env: NodeJS.ProcessEnv,
  baseUrl?: string,
): Promise<EmbeddingModel<string>> {
  const { createOpenAI } = await import("@ai-sdk/openai");
  const openai = createOpenAI({
    ...(env.OPENAI_API_KEY ? { apiKey: env.OPENAI_API_KEY } : {}),
    ...(baseUrl ? { baseURL: baseUrl } : {}),
  });
  return openai.embedding(config.model);
}

async function anthropicText(
  config: LlmProviderConfig,
  env: NodeJS.ProcessEnv,
  baseUrl?: string,
): Promise<LanguageModel> {
  const { createAnthropic } = await import("@ai-sdk/anthropic");
  const anthropic = createAnthropic({
    ...(env.ANTHROPIC_API_KEY ? { apiKey: env.ANTHROPIC_API_KEY } : {}),
    ...(baseUrl ? { baseURL: baseUrl } : {}),
  });
  return anthropic(config.model);
}

async function googleText(
  config: LlmProviderConfig,
  env: NodeJS.ProcessEnv,
  baseUrl?: string,
): Promise<LanguageModel> {
  const { createGoogleGenerativeAI } = await import("@ai-sdk/google");
  const google = createGoogleGenerativeAI({
    ...(env.GOOGLE_GENERATIVE_AI_API_KEY
      ? { apiKey: env.GOOGLE_GENERATIVE_AI_API_KEY }
      : {}),
    ...(baseUrl ? { baseURL: baseUrl } : {}),
  });
  return google(config.model);
}

async function googleEmbedding(
  config: LlmEmbeddingConfig,
  env: NodeJS.ProcessEnv,
): Promise<EmbeddingModel<string>> {
  const { createGoogleGenerativeAI } = await import("@ai-sdk/google");
  const google = createGoogleGenerativeAI(
    env.GOOGLE_GENERATIVE_AI_API_KEY
      ? { apiKey: env.GOOGLE_GENERATIVE_AI_API_KEY }
      : {},
  );
  return google.textEmbeddingModel(config.model);
}

async function ollamaText(
  config: LlmProviderConfig,
  env: NodeJS.ProcessEnv,
  baseUrl?: string,
): Promise<LanguageModel> {
  const { createOllama } = await import("ollama-ai-provider");
  const base = baseUrl ?? env.OLLAMA_BASE_URL;
  const ollama = createOllama(base ? { baseURL: `${base.replace(/\/$/, "")}/api` } : {});
  return ollama(config.model);
}

async function ollamaEmbedding(
  config: LlmEmbeddingConfig,
  env: NodeJS.ProcessEnv,
): Promise<EmbeddingModel<string>> {
  const { createOllama } = await import("ollama-ai-provider");
  const base = env.OLLAMA_BASE_URL;
  const ollama = createOllama(base ? { baseURL: `${base.replace(/\/$/, "")}/api` } : {});
  return ollama.embedding(config.model);
}
