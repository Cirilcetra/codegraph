import type { EdgeKind, NodeKind } from "@codegraph/shared";

/**
 * The minimal node payload accepted by `upsertNodes`. Anything beyond the
 * required fields is stored as a top-level property on the node.
 */
export interface UpsertNodeInput {
  id: string;
  kind: NodeKind;
  repoId: string;
  name: string;
  path: string;
  lineStart: number;
  lineEnd: number;
  /**
   * Optional fixed-dimension vector. When present it is written in the same CREATE that
   * inserts the node - this avoids a follow-up `SET n.embedding = ...` pass, which Kuzu
   * rejects once an HNSW index exists on the column.
   */
  embedding?: number[];
  embeddingNamespace?: string;
  [extra: string]: unknown;
}

export interface UpsertEdgeInput {
  kind: EdgeKind;
  fromId: string;
  toId: string;
  line?: number;
  [extra: string]: unknown;
}

export interface QueryResult<T = Record<string, unknown>> {
  data: T[];
  headers: string[];
  /**
   * Backend-specific metadata (Kuzu plan, stats, etc.). Kept as `unknown[]` because the
   * Phase-2 read paths only consume `data`; future tooling can attach planner output here.
   */
  metadata: unknown[];
}
