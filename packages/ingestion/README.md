# @codegraph/ingestion

The parsing and embedding engine for CodeGraph. Walks a repository, parses source files with `web-tree-sitter`, extracts symbols and relationships into a typed graph model, resolves cross-file edges, and embeds every symbol for semantic search.

This is an internal workspace package — end users install [`@leanlabsinnov/codegraph`](../cli) instead.

---

## Overview

The main export is `indexRepo()`, which runs a full 6-stage pipeline:

```
Walk → Parse → Extract → Resolve → Embed → Write
```

### Stage 1: Walk

`repo-walker.ts` — gitignore-aware recursive file walk. Filters to supported extensions (`.ts`, `.tsx`, `.js`, `.jsx`, `.py`). Skips `node_modules`, `dist`, `build`, `.git`.

### Stage 2: Parse

`parser.ts` — detects language from extension, loads the appropriate tree-sitter WASM grammar lazily (cached after first load), and returns a typed CST for the file.

Supported languages: `typescript`, `tsx`, `javascript`, `jsx`, `python`.

### Stage 3: Extract

`extractors/extract.ts` / `extractors/extract-python.ts` — 5-pass AST extraction per JS/TS file:

| Pass | What it extracts |
|---|---|
| 1 — Declarations | Function, Class, Interface, Variable nodes; `DEFINES`, `EXPORTS`, `INHERITS` edges |
| 2 — Imports | `IMPORTS` edges (unresolved target name stored for Stage 4) |
| 3 — Calls | `CALLS` edges (heuristic identifier match, unresolved) |
| 4 — JSX | `RENDERS` edges for React component usage |
| 5 — Routes | Route nodes for Express (`app.get/post/put/delete`) and Next.js (App Router + Pages Router `/api/`) |

### Stage 4: Resolve

`extractors/resolve.ts` — turns `unresolvedTargetName` strings into concrete `toId` references using the full repo symbol map. Supports tsconfig path aliases (reads `tsconfig.json` `paths` via `tsconfig.ts`). Unresolvable edges are silently dropped.

### Stage 5: Embed

`embedder.ts` — batches all non-File symbols (100 per call) and calls the configured LLM provider. Embedding text format:

```
${kind} ${name}
${signature}
${leadingComment}
```

Each vector is stored inline on the node as `embedding FLOAT[1536]` (or `FLOAT[768]` for Google/Ollama presets).

### Stage 6: Write

`orchestrator.ts` — calls `deleteByRepo()` then `upsertNodes()` then `upsertEdges()` in the Kuzu graph DB. Full repo wipe-and-rewrite on every index (incremental delta planned for Phase 3).

---

## Extracted Node Types

| Kind | Description |
|---|---|
| `File` | Every parsed source file |
| `Function` | Named function declarations and arrow functions |
| `Class` | Class declarations |
| `Interface` | TypeScript interface declarations |
| `Component` | React function components (heuristic: PascalCase + JSX return) |
| `Route` | HTTP route handlers (Express / Next.js) |
| `Variable` | Top-level `const`/`let`/`var` declarations |

## Extracted Edge Types

| Kind | Description |
|---|---|
| `IMPORTS` | File/module imports |
| `CALLS` | Function call relationships |
| `RENDERS` | JSX component usage |
| `INHERITS` | Class `extends` relationships |
| `DEFINES` | File → symbol containment |
| `EXPORTS` | Named and default exports |

---

## API

### `indexRepo(repoPath, options?)`

```typescript
import { indexRepo } from '@codegraph/ingestion';

await indexRepo('/path/to/repo', {
  embed: true,           // default: true — set false to skip embeddings
  onProgress: (ev) => {  // optional progress callback
    console.log(ev);
  },
});
```

Returns `{ nodeCount, edgeCount, embeddedCount, durationMs }`.

---

## Development

```bash
# from repo root
pnpm --filter @codegraph/ingestion build

# run fixture snapshot tests
pnpm --filter @codegraph/ingestion test
```

### Adding a new language

1. Add the WASM grammar to `node_modules/tree-sitter-wasms` (or bundle it)
2. Register the extension → language mapping in `parser.ts`
3. Write an extractor in `extractors/extract-<lang>.ts` following the same `ExtractResult` interface
4. Wire it into `orchestrator.ts`

---

## License

MIT
