# @codegraph/shared

Single source of truth for types, schemas, constants, and ID utilities shared across all CodeGraph workspace packages.

This is an internal workspace package — end users install [`@leanlabsinnov/codegraph`](../cli) instead.

---

## Exports

### Node types (`nodes.ts`)

```typescript
import type { GraphNode, FunctionNode, FileNode, ComponentNode } from '@codegraph/shared';
```

| Type | Description |
|---|---|
| `BaseNode` | Fields common to all nodes: `id`, `kind`, `repoId`, `name`, `path`, `lineStart`, `lineEnd`, `language`, `sizeBytes`, `contentHash`, `isExported`, `embedding?`, `embeddingNamespace?` |
| `FileNode` | Extends `BaseNode` with `kind: 'File'` |
| `FunctionNode` | `isAsync`, `isArrow`, `signature`, `leadingComment` |
| `ClassNode` | `signature`, `leadingComment` |
| `InterfaceNode` | `signature`, `leadingComment` |
| `ComponentNode` | `signature`, `leadingComment` |
| `RouteNode` | `method`, `routePath`, `framework` |
| `VariableNode` | `signature`, `leadingComment` |
| `GraphNode` | Union of all node types |
| `EmbeddableSymbol` | Subset of `GraphNode` that can be embedded (non-File) |

### Edge types (`edges.ts`)

```typescript
import type { GraphEdge } from '@codegraph/shared';
```

```typescript
interface GraphEdge {
  fromId: string;
  toId: string;
  kind: EdgeKind;
  line?: number;
  unresolvedTargetName?: string;   // set during extraction, cleared after resolve
}
```

### Kind constants (`kinds.ts`)

```typescript
import { NODE_KINDS, EDGE_KINDS, SUPPORTED_LANGUAGES } from '@codegraph/shared';
import type { NodeKind, EdgeKind, SupportedLanguage } from '@codegraph/shared';

// NODE_KINDS = ['File', 'Function', 'Class', 'Interface', 'Component', 'Route', 'Variable']
// EDGE_KINDS = ['IMPORTS', 'CALLS', 'RENDERS', 'INHERITS', 'DEFINES', 'EXPORTS']
// SUPPORTED_LANGUAGES = ['typescript', 'tsx', 'javascript', 'jsx', 'python']
```

### ID utilities (`ids.ts`)

```typescript
import { makeFileId, makeNodeId } from '@codegraph/shared';

const fileId = makeFileId(repoId, absolutePath);
const nodeId = makeNodeId(repoId, absolutePath, symbolName);
```

Deterministic, stable IDs based on hashing. Same inputs always produce the same ID.

### Embedding namespace (`embedding.ts`)

```typescript
import { namespaceToString } from '@codegraph/shared';

const ns = namespaceToString({ provider: 'openai', model: 'text-embedding-3-small', dimension: 1536 });
// → "openai:text-embedding-3-small:1536"
```

### Config types (`config.ts`)

```typescript
import type { CodegraphConfig, LlmConfig, LLM_PRESETS, DEFAULT_CONFIG } from '@codegraph/shared';
```

Full typed schema for `~/.codegraph/config.json`, plus the `LLM_PRESETS` map and `DEFAULT_CONFIG` defaults.

---

## Development

```bash
pnpm --filter @codegraph/shared build
pnpm --filter @codegraph/shared typecheck
```

---

## License

MIT
