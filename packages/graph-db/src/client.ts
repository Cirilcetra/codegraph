import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { EDGE_KINDS, NODE_KINDS, type EdgeKind } from "@codegraph/shared";
import * as kuzu from "kuzu";
import {
  DEFAULT_EMBEDDING_DIMENSION,
  EXTRA_EDGE_COLUMNS,
  SYMBOL_COLUMNS,
  buildSchemaStatements,
  defaultFor,
} from "./schema.js";
import type { QueryResult, UpsertEdgeInput, UpsertNodeInput } from "./types.js";

export interface GraphDbOptions {
  /** Directory where Kuzu stores its on-disk database files. Defaults to `~/.codegraph/graph`. */
  dbPath?: string;
  /**
   * Legacy `url` option kept for back-compat with Phase-1 callers. Ignored at runtime -
   * Kuzu is embedded - but accepted so existing call sites compile while the rest of the
   * codebase migrates to `dbPath`.
   */
  url?: string;
  /** Vector dimension for the `Symbol.embedding` column. Baked into the schema at create time. */
  embeddingDimension?: number;
}

/** Default on-disk location for the embedded graph. */
export function defaultDbPath(): string {
  return resolve(homedir(), ".codegraph", "graph");
}

/**
 * Thin, typed wrapper around the embedded Kuzu database.
 *
 * Public surface (intentionally identical to the Phase-1 FalkorDB client so callers don't
 * change): connect / close / migrate / query / upsertNodes / upsertEdges / deleteByRepo /
 * stats. Internals are pure Kuzu.
 */
export class GraphDb {
  private readonly dbPath: string;
  private readonly embeddingDimension: number;
  private db: kuzu.Database | null = null;
  private conn: kuzu.Connection | null = null;
  /**
   * Cache of `conn.prepare()` results keyed by Cypher source. Kuzu's Node SDK requires a
   * prepared statement for any parameterized query - reusing the prepared object keeps
   * UNWIND-batched upserts fast.
   */
  private preparedCache = new Map<string, kuzu.PreparedStatement>();

  constructor(opts: GraphDbOptions = {}) {
    this.dbPath = opts.dbPath ?? defaultDbPath();
    this.embeddingDimension = opts.embeddingDimension ?? DEFAULT_EMBEDDING_DIMENSION;
  }

  async connect(): Promise<void> {
    if (this.conn) return;
    await mkdir(dirname(this.dbPath), { recursive: true });
    this.db = new kuzu.Database(this.dbPath);
    this.conn = new kuzu.Connection(this.db);
  }

  async close(): Promise<void> {
    // We deliberately do NOT call `conn.close()` / `db.close()` on Kuzu's Node bindings.
    // In 0.11.x those native handles are also disposed by the binding's process-exit hook,
    // and double-disposing can SIGSEGV the worker on cleanup. Dropping references is
    // enough for the GC to release the underlying memory before the process exits.
    this.preparedCache.clear();
    this.conn = null;
    this.db = null;
  }

  private requireConn(): kuzu.Connection {
    if (!this.conn) {
      throw new Error("GraphDb not connected. Call connect() first.");
    }
    return this.conn;
  }

  /**
   * Idempotent migration: creates the `Symbol` node table and one REL table per
   * `EdgeKind`. The `embedding FLOAT[N]` column lives on `Symbol` but we deliberately
   * skip Kuzu's `CREATE_VECTOR_INDEX` - semantic search is brute-force via
   * `array_cosine_similarity` to work around kuzudb/kuzu#5965 and kuzudb/kuzu#6040.
   * See `schema.ts` for the full rationale.
   */
  async migrate(): Promise<void> {
    await this.connect();
    const schemaStmts = buildSchemaStatements({ embeddingDimension: this.embeddingDimension });
    for (const stmt of schemaStmts) {
      await this.exec(stmt);
    }
  }

  /**
   * Typed Cypher escape hatch.
   *
   * Kuzu returns BIGINT columns as native BigInt; we coerce to plain `number` when safe so
   * downstream JSON serialization (MCP responses, snapshot tests) does not need bespoke
   * handling.
   */
  async query<T = Record<string, unknown>>(
    cypher: string,
    params: Record<string, unknown> = {},
  ): Promise<QueryResult<T>> {
    const result = await this.runQuery(cypher, params);
    const raw = await collectAll(result);
    const data = raw.map((row) => normalizeRow(row)) as T[];
    const headers = raw.length > 0 ? Object.keys(raw[0] ?? {}) : [];
    return { data, headers, metadata: [] };
  }

  /** Fire-and-forget DDL/exec. */
  private async exec(cypher: string, params: Record<string, unknown> = {}): Promise<void> {
    await this.runQuery(cypher, params);
  }

  /**
   * Bridge to Kuzu's two execution paths:
   * - `conn.query(stmt)` for unparameterized statements (the second positional arg is a
   *   `progressCallback`, NOT params - mistaking that is the #1 way to confuse the API).
   * - `conn.prepare(stmt) + conn.execute(prepared, params)` for anything with `$name`
   *   placeholders. We cache the prepared statement so UNWIND batches reuse it.
   *
   * Kuzu's `execute` rejects bind maps that contain keys the prepared statement does not
   * reference (`Parameter <name> not found`). Tool authors often pass a uniform params bag
   * and let the Cypher branch internally on which placeholders to use, so we filter the
   * bind map down to the keys actually referenced by `$name` before handing it off.
   */
  private async runQuery(cypher: string, params: Record<string, unknown>): Promise<unknown> {
    const conn = this.requireConn();
    const referenced = extractParamNames(cypher);
    if (referenced.size === 0) {
      return conn.query(cypher);
    }
    const bound: Record<string, unknown> = {};
    for (const key of referenced) {
      if (key in params) bound[key] = params[key];
    }
    let prepared = this.preparedCache.get(cypher);
    if (!prepared) {
      prepared = await conn.prepare(cypher);
      if (!prepared.isSuccess()) {
        throw new Error(prepared.getErrorMessage());
      }
      this.preparedCache.set(cypher, prepared);
    }
    // Cast through `unknown`: Kuzu's bindings advertise a strict `KuzuValue` union, but
    // we can pass through any JSON-serializable value the embedded engine accepts (nested
    // structs and lists are converted at the native layer).
    return conn.execute(prepared, bound as unknown as Parameters<kuzu.Connection["execute"]>[1]);
  }

  /**
   * Inserts nodes via batched UNWIND + bare CREATE. The whole property map (including
   * `embedding` when present) is set in the CREATE clause - we deliberately avoid `SET`
   * because Kuzu rejects writes to an HNSW-indexed column even after the index is dropped
   * (kuzudb/kuzu#6040). Callers must wipe pre-existing rows with `deleteByRepo` first.
   *
   * In-batch duplicates (same `id`) are coalesced to the last occurrence to keep CREATE
   * from violating the primary-key uniqueness constraint.
   */
  async upsertNodes(nodes: UpsertNodeInput[]): Promise<void> {
    if (nodes.length === 0) return;
    await this.connect();
    const deduped = dedupeById(nodes);
    const withEmbedding: UpsertNodeInput[] = [];
    const withoutEmbedding: UpsertNodeInput[] = [];
    for (const n of deduped) {
      if (Array.isArray(n.embedding) && n.embedding.length > 0) {
        withEmbedding.push(n);
      } else {
        withoutEmbedding.push(n);
      }
    }
    await this.createSymbolBatch(withoutEmbedding, false);
    await this.createSymbolBatch(withEmbedding, true);
  }

  private async createSymbolBatch(
    nodes: UpsertNodeInput[],
    withEmbedding: boolean,
  ): Promise<void> {
    if (nodes.length === 0) return;
    const BATCH = 200;
    const columns = [...SYMBOL_COLUMNS, ...(withEmbedding ? (["embedding"] as const) : [])];
    const propMap = columns.map((c) => `${c}: r.${c}`).join(", ");
    const cypher = `UNWIND $batch AS r CREATE (n:Symbol {${propMap}})`;
    for (let i = 0; i < nodes.length; i += BATCH) {
      const slice = nodes.slice(i, i + BATCH);
      const payload = slice.map((n) => buildSymbolRow(n, withEmbedding, this.embeddingDimension));
      await this.exec(cypher, { batch: payload });
    }
  }

  /**
   * Upserts edges. Both endpoints must already exist as `Symbol` nodes; rows where the
   * MATCH fails are silently dropped, matching Cypher semantics.
   *
   * Uses CREATE because the orchestrator wipes the repo's slice before writing, so
   * duplicates can't pre-exist within a single index pass.
   */
  async upsertEdges(edges: UpsertEdgeInput[]): Promise<void> {
    if (edges.length === 0) return;
    await this.connect();
    const byKind = new Map<EdgeKind, UpsertEdgeInput[]>();
    for (const e of edges) {
      const bucket = byKind.get(e.kind);
      if (bucket) bucket.push(e);
      else byKind.set(e.kind, [e]);
    }
    const BATCH = 500;
    for (const [kind, batch] of byKind) {
      const extraCols = EXTRA_EDGE_COLUMNS[kind] ?? [];
      const extraPropDefs =
        extraCols.length > 0 ? `, ${extraCols.map((c) => `${c}: r.${c}`).join(", ")}` : "";
      const cypher = `UNWIND $batch AS r MATCH (a:Symbol {id: r.fromId}) MATCH (b:Symbol {id: r.toId}) CREATE (a)-[e:${kind} {line: r.line${extraPropDefs}}]->(b)`;
      for (let i = 0; i < batch.length; i += BATCH) {
        const slice = batch.slice(i, i + BATCH);
        // Use 0 (not null) for missing line/int numbers so Kuzu can infer the struct
        // field as INT64 even when an entire batch has no value set.
        const payload = slice.map((e) => {
          const row: Record<string, unknown> = {
            fromId: e.fromId,
            toId: e.toId,
            line: typeof e.line === "number" ? e.line : 0,
          };
          for (const col of extraCols) {
            row[col] = typeof e[col] === "number" ? e[col] : 0;
          }
          return row;
        });
        await this.exec(cypher, { batch: payload });
      }
    }
  }

  /**
   * Batch-update a fixed set of scalar properties on existing nodes, identified by id.
   * Used by the enricher to write back fanIn/fanOut/isTest/isGenerated/layer/summary after
   * the edge upsert phase completes. Only the keys present in `patches[0]` (beyond `id`)
   * are SET; other columns are untouched.
   *
   * Kuzu's UNWIND+SET is safe here because we are not touching the `embedding` column (the
   * one that triggers kuzudb/kuzu#5965).
   */
  async patchNodes(patches: Array<{ id: string } & Record<string, unknown>>): Promise<void> {
    if (patches.length === 0) return;
    await this.connect();
    const sample = patches[0];
    if (!sample) return;
    const columns = Object.keys(sample).filter((k) => k !== "id");
    if (columns.length === 0) return;
    const setClause = columns.map((c) => `n.${c} = r.${c}`).join(", ");
    const cypher = `UNWIND $batch AS r MATCH (n:Symbol {id: r.id}) SET ${setClause}`;
    const BATCH = 500;
    for (let i = 0; i < patches.length; i += BATCH) {
      const slice = patches.slice(i, i + BATCH);
      await this.exec(cypher, { batch: slice });
    }
  }

  /**
   * Returns a map of `path -> contentHash` for every File node in the repo. Used by
   * incremental indexing to skip unchanged files.
   */
  async getFileHashes(repoId: string): Promise<Map<string, string>> {
    await this.connect();
    const result = await this.query<{ path: string; contentHash: string }>(
      "MATCH (n:Symbol) WHERE n.repoId = $repoId AND n.kind = 'File' RETURN n.path AS path, n.contentHash AS contentHash",
      { repoId },
    );
    const map = new Map<string, string>();
    for (const row of result.data) {
      if (row.path && row.contentHash) {
        map.set(row.path, row.contentHash);
      }
    }
    return map;
  }

  /**
   * Deletes all nodes (and incident edges via DETACH DELETE) for a repo. If `paths` is
   * provided, restricts the delete to nodes whose `path` is in the list - used by
   * incremental re-indexing.
   */
  async deleteByRepo(repoId: string, paths?: string[]): Promise<void> {
    await this.connect();
    if (paths && paths.length > 0) {
      await this.exec(
        "MATCH (n:Symbol) WHERE n.repoId = $repoId AND n.path IN $paths DETACH DELETE n",
        { repoId, paths },
      );
      return;
    }
    await this.exec("MATCH (n:Symbol) WHERE n.repoId = $repoId DETACH DELETE n", { repoId });
  }

  /**
   * Returns counts of nodes (per kind) and edges (per kind) for a repo, plus the share of
   * non-File nodes that carry an embedding.
   */
  async stats(repoId: string): Promise<{
    nodes: Record<string, number>;
    edges: Record<string, number>;
    embeddingCoverage: number;
  }> {
    await this.connect();
    const nodes: Record<string, number> = {};
    for (const kind of NODE_KINDS) {
      const r = await this.query<{ count: number }>(
        "MATCH (n:Symbol) WHERE n.repoId = $repoId AND n.kind = $kind RETURN count(n) AS count",
        { repoId, kind },
      );
      nodes[kind] = Number(r.data[0]?.count ?? 0);
    }
    const edges: Record<string, number> = {};
    for (const kind of EDGE_KINDS) {
      const r = await this.query<{ count: number }>(
        `MATCH (a:Symbol)-[r:${kind}]->(b:Symbol)
           WHERE a.repoId = $repoId AND b.repoId = $repoId
           RETURN count(r) AS count`,
        { repoId },
      );
      edges[kind] = Number(r.data[0]?.count ?? 0);
    }
    const cov = await this.query<{ total: number | bigint; embedded: number | bigint }>(
      `MATCH (n:Symbol)
         WHERE n.repoId = $repoId AND n.kind <> 'File'
         RETURN count(n) AS total,
                count(n.embedding) AS embedded`,
      { repoId },
    );
    const row = cov.data[0];
    const total = Number(row?.total ?? 0);
    const embedded = Number(row?.embedded ?? 0);
    const coverage = total === 0 ? 0 : embedded / total;
    return { nodes, edges, embeddingCoverage: coverage };
  }

  /**
   * v0.1.x never creates an HNSW index - semantic search is brute-force via
   * `array_cosine_similarity`. Always returns `false`. Kept on the surface so callers
   * (e.g. `codegraph doctor`) can branch on a single boolean once the upstream Kuzu
   * fixes ship and we flip the index back on.
   */
  hasVectorIndex(): boolean {
    return false;
  }
}

/**
 * Build a fully-populated row for a Kuzu UNWIND batch. Every column in `SYMBOL_COLUMNS`
 * is present (typed default when missing) so Kuzu can infer a homogeneous struct schema
 * for the batch parameter. When `withEmbedding` is true the `embedding` field is also
 * populated - we either use the provided vector or a zero-vector of the configured
 * dimension so the struct schema stays uniform across the batch.
 */
function buildSymbolRow(
  node: UpsertNodeInput,
  withEmbedding: boolean,
  embeddingDimension: number,
): Record<string, unknown> {
  const src = node as unknown as Record<string, unknown>;
  const row: Record<string, unknown> = {};
  for (const col of SYMBOL_COLUMNS) {
    const value = src[col];
    row[col] = value === undefined || value === null ? defaultFor(col) : value;
  }
  row.id = node.id;
  row.kind = node.kind;
  if (withEmbedding) {
    const vec = node.embedding;
    row.embedding =
      Array.isArray(vec) && vec.length === embeddingDimension
        ? vec
        : new Array<number>(embeddingDimension).fill(0);
  }
  return row;
}

/**
 * Pull every `$name` placeholder out of a Cypher string. Skips occurrences inside
 * single/double-quoted string literals so a literal like `"$10"` is not mistaken for a
 * parameter. Returns a `Set` so callers can membership-test cheaply.
 */
const PARAM_PATTERN = /(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\$([A-Za-z_][A-Za-z0-9_]*))/g;
function extractParamNames(cypher: string): Set<string> {
  const out = new Set<string>();
  for (const match of cypher.matchAll(PARAM_PATTERN)) {
    if (match[1]) out.add(match[1]);
  }
  return out;
}

/**
 * Coalesce same-id rows down to the last occurrence. Required because we now use bare
 * CREATE (not MERGE) for inserts and Kuzu rejects primary-key collisions inside a single
 * UNWIND batch.
 */
function dedupeById(nodes: UpsertNodeInput[]): UpsertNodeInput[] {
  const seen = new Map<string, UpsertNodeInput>();
  for (const n of nodes) {
    seen.set(n.id, n);
  }
  return Array.from(seen.values());
}

/** Convert Kuzu's row representation (Map or plain object) into a plain JSON object. */
function normalizeRow(row: unknown): Record<string, unknown> {
  if (row instanceof Map) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of row) {
      out[String(k)] = coerceValue(v);
    }
    return out;
  }
  if (row && typeof row === "object") {
    const src = row as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(src)) {
      out[k] = coerceValue(src[k]);
    }
    return out;
  }
  return { value: coerceValue(row) };
}

/**
 * Kuzu returns BIGINT columns as JS BigInt. Coerce to `number` when within Number.MAX_SAFE
 * for JSON-friendly downstream consumption.
 */
function coerceValue(value: unknown): unknown {
  if (typeof value === "bigint") {
    if (value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)) {
      return Number(value);
    }
    return value.toString();
  }
  if (Array.isArray(value)) return value.map(coerceValue);
  return value;
}

/** Drain a Kuzu QueryResult (or array of them) into an array of row objects. */
async function collectAll(result: unknown): Promise<unknown[]> {
  // Multi-statement queries return an array; we keep only the last one (matches how the
  // final statement is the one that carries a `RETURN`).
  const target = Array.isArray(result) ? result[result.length - 1] : result;
  if (!target) return [];
  const getAll = (target as { getAll?: () => Promise<unknown[]> }).getAll;
  if (typeof getAll !== "function") return [];
  return getAll.call(target);
}

