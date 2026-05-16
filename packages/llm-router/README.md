# @codegraph/llm-router

Multi-provider LLM abstraction for CodeGraph. Wraps the [Vercel AI SDK](https://sdk.vercel.ai) to expose a unified `embed()` and `generate()` interface across OpenAI, Anthropic, Google, and Ollama.

This is an internal workspace package — end users install [`@leanlabsinnov/codegraph`](../cli) instead.

---

## Overview

The router resolves the active LLM preset from `~/.codegraph/config.json` and routes calls to the correct provider. Switching presets via `codegraph config llm set` updates the config; the router picks it up on the next call.

---

## Supported Presets

| Preset | Generation | Embeddings | Dimensions | Required |
|---|---|---|---|---|
| `byo-openai` | `gpt-4o-mini` | `text-embedding-3-small` | 1536 | `OPENAI_API_KEY` |
| `byo-anthropic` | `claude-3-5-haiku-latest` | `text-embedding-3-small` (OpenAI) | 1536 | `ANTHROPIC_API_KEY` + `OPENAI_API_KEY` |
| `byo-google` | `gemini-1.5-flash-latest` | `text-embedding-004` | 768 | `GOOGLE_GENERATIVE_AI_API_KEY` |
| `local-ollama` | `qwen2.5-coder:14b` | `nomic-embed-text` | 768 | Ollama at `OLLAMA_BASE_URL` |
| `managed-stub` | `gpt-4o-mini` | `text-embedding-3-small` | 1536 | Managed service |

---

## API

### `embed(texts)`

```typescript
import { embed } from '@codegraph/llm-router';

const vectors: number[][] = await embed([
  'function useAuth(): AuthState',
  'class UserService extends BaseService',
]);
```

Returns one vector per input text. Batch size is determined by the provider (the router does not chunk internally — the caller is responsible for batching).

### `generate(options)`

```typescript
import { generate } from '@codegraph/llm-router';

const cypher = await generate({
  system: 'You are a Cypher query generator.',
  prompt: 'Find all functions that call useAuth',
  maxTokens: 512,
});
```

Returns the generated text string.

### `selfTest()`

```typescript
import { selfTest } from '@codegraph/llm-router';

const result = await selfTest();
// {
//   embedLatencyMs: 342,
//   generateLatencyMs: 891,
//   embeddingDimensions: 1536,
//   provider: 'openai',
// }
```

Used by `codegraph config llm test` to verify the configured provider is reachable.

---

## Embedding Namespace Tagging

Every provider/model combination produces a different vector space. To prevent silent retrieval drift when the provider is switched, **every vector is tagged** with `"provider:model:dimension"` (stored as `embeddingNamespace` on the graph node).

At query time, `search_semantic` filters by the current namespace tag — so if you switch from OpenAI to Google, you get zero semantic results (rather than garbage) until the repo is re-indexed:

```bash
codegraph config llm set byo-google
codegraph index ~/my-project   # re-embeds everything with the new provider
```

---

## Configuration

The router reads from `~/.codegraph/config.json`:

```json
{
  "llm": {
    "mode": "byo",
    "generation": { "provider": "openai", "model": "gpt-4o-mini" },
    "embeddings": { "provider": "openai", "model": "text-embedding-3-small", "dimension": 1536 }
  }
}
```

Provider credentials are read from environment variables — never stored in the config file.

---

## Development

```bash
pnpm --filter @codegraph/llm-router build
pnpm --filter @codegraph/llm-router typecheck
```

---

## License

MIT
