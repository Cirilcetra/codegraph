# @codegraph/graph-db

Typed wrapper around the embedded [Kuzu](https://kuzudb.com) graph database for CodeGraph. Provides schema migration, typed CRUD operations, vector search, and batch upserts.

This is an internal workspace package — end users install [`@leanlabsinnov/codegraph`](../cli) instead.

---

## Overview

Kuzu is a high-performance embedded graph database (like SQLite, but for graphs). CodeGraph uses it to store the entire symbol graph — nodes, edges, and 1536-dimensional embedding vectors — in a local directory at `~/.codegraph/graph` with no server process.

---

## Schema

### Node table: `Symbol`

One unified node table covering all symbol kinds (`File`, `Function`, `Class`, `Interface`, `Component`, `Route`, `Variable`).

| Column | Type | Description |
|---|---|---|
| `id` | STRING | Primary key — deterministic hash of repo + path + name |
| `kind` | STRING | Symbol kind |
| `repoId` | STRING | Stable repo identifier (hash of absolute path) |
| `name` | STRING | Symbol name |
| `path` | STRING | Absolute file path |
| `lineStart` | INT64 | Start line (1-indexed) |
| `lineEnd` | INT64 | End line |
| `signature` | STRING | Full signature text |
| `leadingComment` | STRING | JSDoc / docstring above the symbol |
| `isExported` | BOOLEAN | Whether the symbol is exported |
| `language` | STRING | `typescript`, `javascript`, `python`, … |
| `sizeBytes` | INT64 | Source size in bytes |
| `contentHash` | STRING | SHA-256 of the symbol source |
| `isAsync` | BOOLEAN | Function-specific |
| `isArrow` | BOOLEAN | Function-specific |
| `method` | STRING | HTTP method for Route nodes |
| `routePath` | STRING | URL path for Route nodes |
| `framework` | STRING | `express`, `nextjs`, … for Route nodes |
| `embeddingNamespace` | STRING | `provider:model:dimension` tag |
| `embedding` | FLOAT[1536] | Vector embedding (nullable) |

### Relationship tables

Six edge tables, each with a `line INT64` property:

`IMPORTS`, `CALLS`, `RENDERS`, `INHERITS`, `DEFINES`, `EXPORTS`

---

## API

### Connection

```typescript
import { connect } from '@codegraph/graph-db';

const db = await connect();          // default: ~/.codegraph/graph
const db = await connect('/custom/path');

await db.migrate();   // idempotent DDL — safe to call on every startup
```

### Querying

```typescript
const rows = await db.query<{ name: string; kind: string }>(
  'MATCH (s:Symbol) WHERE s.repoId = $repoId RETURN s.name, s.kind LIMIT 10',
  { repoId: 'abc123' }
);
```

`query<T>()` coerces Kuzu `BigInt` values to `number` for JSON safety.

### Batch writes

```typescript
await db.upsertNodes(nodes);   // batches of 200
await db.upsertEdges(edges);   // batches of 500
```

Nodes are inserted with bare `CREATE` (not `MERGE`) — call `deleteByRepo(repoId)` first to avoid primary-key conflicts on re-index.

### Other operations

```typescript
await db.deleteByRepo(repoId);    // wipe all nodes and edges for a repo
const stats = await db.stats();   // { nodeCount, edgeCount, byKind, byEdgeKind }
const hasIndex = await db.hasVectorIndex();
await db.close();
```

---

## Semantic Search

Vector search uses **brute-force cosine similarity** (`array_cosine_similarity`) rather than HNSW:

```cypher
MATCH (s:Symbol)
WHERE s.embeddingNamespace = $ns AND s.embedding IS NOT NULL
RETURN s, array_cosine_similarity(s.embedding, $queryVector) AS score
ORDER BY score DESC LIMIT 10
```

> **Why no HNSW?** Kuzu 0.11.x has known bugs (#5965, #6040) that make HNSW vector indexes unreliable on mutable graphs. Brute-force is used until upstream fixes land.

---

## Development

```bash
pnpm --filter @codegraph/graph-db build
pnpm --filter @codegraph/graph-db typecheck
```

The default DB path (`~/.codegraph/graph`) is used in development. Set `CODEGRAPH_DB_PATH` to override.

---

## License

MIT
