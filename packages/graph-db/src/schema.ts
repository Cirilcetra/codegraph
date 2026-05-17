import { EDGE_KINDS } from "@codegraph/shared";

/**
 * Kuzu is schema-first. Unlike FalkorDB which is schema-less, every column we ever want to
 * SET on a node must exist up-front. We use ONE `Symbol` node table with a `kind` column
 * (Kuzu does not support multi-labels), and one REL table per `EdgeKind`.
 *
 * Columns are the union of every field across the `GraphNode` discriminated union in
 * `@codegraph/shared` plus the two embedding-namespace fields. Fields that are not
 * relevant to a given kind stay NULL.
 */

/**
 * Per-column metadata so the upserter can build batches with explicit typed defaults.
 *
 * Kuzu's struct parameter type inference fails when a column is null on every row in a
 * batch (it defaults to STRING and rejects assignment to a BOOL/INT64 column). Concrete
 * defaults keep inference deterministic and let us skip clunky CAST() clauses.
 *
 * Convention: optional booleans default to `false`, optional ints to `0`, optional strings
 * to `""`. We never check `WHERE n.foo IS NULL` in queries, so the lost null-distinction
 * is acceptable for v0.1.0.
 */
export const SYMBOL_COLUMN_SPEC = {
  id: "STRING",
  kind: "STRING",
  repoId: "STRING",
  name: "STRING",
  path: "STRING",
  lineStart: "INT64",
  lineEnd: "INT64",
  signature: "STRING",
  leadingComment: "STRING",
  isExported: "BOOLEAN",
  // File-specific
  language: "STRING",
  sizeBytes: "INT64",
  contentHash: "STRING",
  // Function-specific
  isAsync: "BOOLEAN",
  isArrow: "BOOLEAN",
  // Route-specific
  method: "STRING",
  routePath: "STRING",
  framework: "STRING",
  // Embedding namespace tag
  embeddingNamespace: "STRING",
  // Phase 1 — Document nodes
  docType: "STRING",
  headingPath: "STRING",
  section: "STRING",
  // Phase 1 — Feature nodes + per-symbol enrichment
  featureId: "STRING",
  featurePurpose: "STRING",
  centroidNodeId: "STRING",
  purpose: "STRING",
  // Enrichment columns (populated by enricher.ts after edge upsert)
  fanIn: "INT64",
  fanOut: "INT64",
  isTest: "BOOLEAN",
  isGenerated: "BOOLEAN",
  layer: "STRING",
  summary: "STRING",
  // Phase 2 Week 3 — git history (Commit/Author/Symbol)
  sha: "STRING",
  authorEmail: "STRING",
  committedAt: "INT64",
  churn90d: "INT64",
  lastModifiedSha: "STRING",
  // Phase 2 Week 4 — coverage + errors
  coveragePct: "INT64",
  errorCount7d: "INT64",
  isHotPath: "BOOLEAN",
  // Phase 2 Week 5 — memory
  memoryKind: "STRING",
  source: "STRING",
  content: "STRING",
  chatId: "STRING",
  createdAt: "STRING",
  supersededBy: "STRING",
} as const;

export type SymbolColumn = keyof typeof SYMBOL_COLUMN_SPEC;

export const SYMBOL_COLUMNS = Object.keys(SYMBOL_COLUMN_SPEC) as SymbolColumn[];

/** Return the typed default for an unset optional column. */
export function defaultFor(column: SymbolColumn): unknown {
  const t = SYMBOL_COLUMN_SPEC[column];
  if (t === "BOOLEAN") return false;
  if (t === "INT64") return 0;
  return "";
}

/** Optional per-edge metadata. Currently only `line`. */
export const EDGE_COLUMNS = ["line"] as const;

export type EdgeColumn = (typeof EDGE_COLUMNS)[number];

/**
 * Extra INT64 columns beyond `line` for specific edge kinds.
 * The CO_CHANGED_WITH edge carries a `strength` count of shared commits.
 */
export const EXTRA_EDGE_COLUMNS: Partial<Record<string, readonly string[]>> = {
  CO_CHANGED_WITH: ["strength"],
} as const;

/**
 * DDL statements that bring an empty Kuzu database to the codegraph schema.
 * `IF NOT EXISTS` makes `migrate()` idempotent so it can run on every connect.
 *
 * `embedding` is a fixed-dimension column - dimension is configured at migrate time and
 * baked into the schema. If a user later switches to an embedding provider with a
 * different dimension they must delete the on-disk graph directory to recreate it. The
 * embedding-namespace tag ensures we never silently mix dimensions.
 */
export function buildSchemaStatements(opts: { embeddingDimension: number }): string[] {
  const columnDefs = [
    "id STRING",
    "kind STRING",
    "repoId STRING",
    "name STRING",
    "path STRING",
    "lineStart INT64",
    "lineEnd INT64",
    "signature STRING",
    "leadingComment STRING",
    "isExported BOOLEAN",
    "language STRING",
    "sizeBytes INT64",
    "contentHash STRING",
    "isAsync BOOLEAN",
    "isArrow BOOLEAN",
    "method STRING",
    "routePath STRING",
    "framework STRING",
    "embeddingNamespace STRING",
    // Phase 1 — Document nodes
    "docType STRING",
    "headingPath STRING",
    "section STRING",
    // Phase 1 — Feature nodes + per-symbol enrichment
    "featureId STRING",
    "featurePurpose STRING",
    "centroidNodeId STRING",
    "purpose STRING",
    // Enrichment columns
    "fanIn INT64",
    "fanOut INT64",
    "isTest BOOLEAN",
    "isGenerated BOOLEAN",
    "layer STRING",
    "summary STRING",
    // Phase 2 Week 3 — git history
    "sha STRING",
    "authorEmail STRING",
    "committedAt INT64",
    "churn90d INT64",
    "lastModifiedSha STRING",
    // Phase 2 Week 4 — coverage + errors
    "coveragePct INT64",
    "errorCount7d INT64",
    "isHotPath BOOLEAN",
    // Phase 2 Week 5 — memory
    "memoryKind STRING",
    "source STRING",
    "content STRING",
    "chatId STRING",
    "createdAt STRING",
    "supersededBy STRING",
    `embedding FLOAT[${opts.embeddingDimension}]`,
    "PRIMARY KEY (id)",
  ];
  const statements: string[] = [
    `CREATE NODE TABLE IF NOT EXISTS Symbol(${columnDefs.join(", ")})`,
  ];
  for (const kind of EDGE_KINDS) {
    const extra = EXTRA_EDGE_COLUMNS[kind] ?? [];
    const extraDefs = extra.length > 0 ? `, ${extra.map((c) => `${c} INT64`).join(", ")}` : "";
    statements.push(
      `CREATE REL TABLE IF NOT EXISTS ${kind}(FROM Symbol TO Symbol, line INT64${extraDefs})`,
    );
  }
  return statements;
}

/**
 * Semantic search in v0.1.x is intentionally brute-force via Kuzu's built-in
 * `array_cosine_similarity` function - we do NOT create an HNSW vector index.
 *
 * Why: Kuzu 0.11.x has two open issues that make the HNSW path unusable for a
 * mutable graph workload:
 *  - kuzudb/kuzu#5965: SET on a vector-indexed column is rejected with
 *    "Cannot set property vec in table embeddings because it is used in one or more
 *    indexes". The Kuzu team's own recommended workaround in that thread is
 *    "delay creation of the index itself".
 *  - kuzudb/kuzu#6040: DROP_VECTOR_INDEX leaves stale on-disk metadata, so once a
 *    column has ever been indexed it becomes permanently un-writable - even fresh
 *    CREATEs fail with "Catalog exception: _N_<index>_UPPER does not exist".
 *
 * `array_cosine_similarity` is a core Kuzu function (not part of the vector extension)
 * and runs in microseconds for the corpus sizes Phase 1 targets. We will switch back
 * to `CALL CREATE_VECTOR_INDEX` / `QUERY_VECTOR_INDEX` once the upstream fixes ship.
 */
export const SEMANTIC_SEARCH_MODE = "brute-force" as const;

/** Default embedding dimension when none is supplied. Matches `text-embedding-3-small`. */
export const DEFAULT_EMBEDDING_DIMENSION = 1536;
