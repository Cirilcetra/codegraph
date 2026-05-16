/**
 * Index-time enrichment pass.
 *
 * Runs after nodes and edges have been written to the graph. Computes deterministic
 * derived properties (fanIn, fanOut, isTest, isGenerated, layer) and writes them back
 * via batched Cypher SET statements. The `summary` column is left empty here; it will be
 * filled by the local LLM in Phase 2 when `codegraph_task` is invoked.
 *
 * All operations are read-then-write on the already-inserted data, so they are safe to
 * re-run (idempotent overwrite).
 */

import type { GraphDb } from "@codegraph/graph-db";
import type { GraphNode } from "@codegraph/shared";

export type Layer = "route" | "component" | "service" | "util" | "type" | "test" | "unknown";

export interface EnrichmentOptions {
  repoId: string;
  nodes: GraphNode[];
  graphDb: GraphDb;
  onProgress?: (info: { enriched: number; total: number }) => void;
}

export interface EnrichmentResult {
  enriched: number;
  durationMs: number;
}

/**
 * Classify a node's architectural layer from its file path and kind.
 * Rule-based — no LLM required.
 */
export function classifyLayer(path: string, kind: string): Layer {
  const lower = path.toLowerCase();

  // Test files first — highest precedence
  if (
    lower.includes("/test/") ||
    lower.includes("/tests/") ||
    lower.includes("/__tests__/") ||
    lower.includes(".test.") ||
    lower.includes(".spec.") ||
    lower.endsWith(".test.ts") ||
    lower.endsWith(".spec.ts") ||
    lower.endsWith(".test.tsx") ||
    lower.endsWith(".spec.tsx") ||
    lower.endsWith(".test.js") ||
    lower.endsWith(".spec.js")
  ) {
    return "test";
  }

  if (kind === "Route") return "route";

  if (
    kind === "Component" ||
    lower.includes("/components/") ||
    lower.includes("/views/") ||
    lower.includes("/pages/") ||
    lower.includes("/screens/")
  ) {
    return "component";
  }

  if (kind === "Interface" || kind === "Class" && lower.includes("/types/")) return "type";

  if (
    lower.includes("/services/") ||
    lower.includes("/service/") ||
    lower.includes("/controllers/") ||
    lower.includes("/handlers/") ||
    lower.includes("/api/")
  ) {
    return "service";
  }

  if (kind === "Interface" || lower.includes("/types/") || lower.includes("/interfaces/")) {
    return "type";
  }

  if (
    lower.includes("/utils/") ||
    lower.includes("/util/") ||
    lower.includes("/helpers/") ||
    lower.includes("/lib/") ||
    lower.includes("/shared/")
  ) {
    return "util";
  }

  return "unknown";
}

/** True when a file path looks like a test file. */
export function detectIsTest(path: string): boolean {
  const lower = path.toLowerCase();
  return (
    lower.includes("/test/") ||
    lower.includes("/tests/") ||
    lower.includes("/__tests__/") ||
    lower.includes(".test.") ||
    lower.includes(".spec.")
  );
}

/** True when a file path looks auto-generated. */
export function detectIsGenerated(path: string): boolean {
  const lower = path.toLowerCase();
  return (
    lower.includes("/generated/") ||
    lower.includes("/auto-gen/") ||
    lower.includes("/.gen/") ||
    lower.endsWith(".generated.ts") ||
    lower.endsWith(".generated.js") ||
    lower.endsWith(".gen.ts") ||
    lower.endsWith(".gen.js") ||
    lower.includes("node_modules")
  );
}

/**
 * Compute fanIn and fanOut for every non-File node in a repo via two aggregate Cypher
 * queries, then merge them with the deterministic path-based properties and batch-SET
 * everything back onto the graph.
 */
export async function enrichNodes(opts: EnrichmentOptions): Promise<EnrichmentResult> {
  const start = Date.now();
  const { repoId, nodes, graphDb } = opts;

  // Only enrich non-File symbols — File nodes don't have meaningful fanIn/fanOut for the
  // purposes of the composite tool.
  const symbols = nodes.filter((n) => n.kind !== "File");
  const total = symbols.length;

  if (total === 0) {
    return { enriched: 0, durationMs: Date.now() - start };
  }

  // Query fanIn: count of distinct incoming CALLS | IMPORTS | RENDERS edges per node.
  const fanInRows = await graphDb.query<{ id: string; fanIn: number }>(
    `MATCH (target:Symbol)
     WHERE target.repoId = $repoId AND target.kind <> 'File'
     OPTIONAL MATCH (src:Symbol)-[:CALLS|IMPORTS|RENDERS]->(target)
     RETURN target.id AS id, count(DISTINCT src) AS fanIn`,
    { repoId },
  );

  // Query fanOut: count of distinct outgoing edges per node.
  const fanOutRows = await graphDb.query<{ id: string; fanOut: number }>(
    `MATCH (src:Symbol)
     WHERE src.repoId = $repoId AND src.kind <> 'File'
     OPTIONAL MATCH (src)-[r]->(target:Symbol)
     RETURN src.id AS id, count(DISTINCT target) AS fanOut`,
    { repoId },
  );

  const fanInMap = new Map<string, number>();
  for (const row of fanInRows.data) {
    fanInMap.set(row.id, Number(row.fanIn));
  }

  const fanOutMap = new Map<string, number>();
  for (const row of fanOutRows.data) {
    fanOutMap.set(row.id, Number(row.fanOut));
  }

  const patches = symbols.map((n) => ({
    id: n.id,
    fanIn: fanInMap.get(n.id) ?? 0,
    fanOut: fanOutMap.get(n.id) ?? 0,
    isTest: detectIsTest(n.path),
    isGenerated: detectIsGenerated(n.path),
    layer: classifyLayer(n.path, n.kind),
    summary: "",
  }));

  await graphDb.patchNodes(patches);
  opts.onProgress?.({ enriched: total, total });

  return { enriched: total, durationMs: Date.now() - start };
}
