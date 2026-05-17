import type { GraphEdge, GraphNode } from "@codegraph/shared";
import { makeNodeId } from "@codegraph/shared";

/** Minimal graph-query surface so this module works from both CLI and tests. */
export interface FeatureGraph {
  /** Run a Cypher query. Returns rows as a plain array (or a QueryResult-style object). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  query(cypher: string, params?: Record<string, unknown>): Promise<any>;
}

/** Minimal LLM surface — only generation is needed for naming. */
export interface FeatureLlm {
  generate(opts: {
    messages: Array<{ role: "user" | "assistant" | "system"; content: string }>;
    maxTokens?: number;
    temperature?: number;
  }): Promise<string>;
}

export interface FeatureClusterOptions {
  repoId: string;
  graph: FeatureGraph;
  llm: FeatureLlm;
  /** Minimum cluster size to keep. Smaller communities are discarded. Default: 3. */
  minClusterSize?: number;
  onProgress?: (msg: string) => void;
}

export interface FeatureClusterResult {
  featureNodes: GraphNode[];
  edges: GraphEdge[];
  /** Total community count before size filtering. */
  rawClusterCount: number;
}

/**
 * GraphDb.query() returns `QueryResult<T>` ({ data: T[] }) while a `GraphClient` returns `T[]`
 * directly. This helper normalises both so the feature-clusterer works in either context.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function unwrapRows<T>(result: any): T[] {
  if (Array.isArray(result)) return result as T[];
  if (result && Array.isArray(result.data)) return result.data as T[];
  return [];
}

interface SymbolRow {
  id: string;
  name: string;
  kind: string;
  path: string;
  fanIn: number;
  fanOut: number;
}

/**
 * Pull the CALLS+IMPORTS subgraph from Kuzu, run Louvain community detection with
 * graphology, name each cluster with the LLM, and return Feature nodes +
 * BELONGS_TO_FEATURE edges ready for upsert.
 *
 * The Feature node ID is derived from the centroid node ID (highest-fanIn symbol in
 * the cluster), making it stable across re-indexes as long as the centroid doesn't
 * change significantly.
 */
export async function buildFeatureClusters(
  opts: FeatureClusterOptions,
): Promise<FeatureClusterResult> {
  const { repoId, graph, llm, minClusterSize = 3, onProgress } = opts;

  onProgress?.("Loading symbols from graph…");

  const symbolRows: SymbolRow[] = unwrapRows(
    await graph.query(
      `MATCH (n:Symbol)
       WHERE n.repoId = $repoId
         AND n.kind <> 'Document'
         AND n.kind <> 'Feature'
         AND n.kind <> 'File'
       RETURN n.id AS id, n.name AS name, n.kind AS kind,
              n.path AS path, n.fanIn AS fanIn, n.fanOut AS fanOut`,
      { repoId },
    ),
  );

  if (symbolRows.length < (minClusterSize ?? 3)) {
    return { featureNodes: [], edges: [], rawClusterCount: 0 };
  }

  const edgeRows: Array<{ fromId: string; toId: string }> = unwrapRows(
    await graph.query(
      `MATCH (a:Symbol)-[:CALLS|IMPORTS]->(b:Symbol)
       WHERE a.repoId = $repoId AND b.repoId = $repoId
         AND a.kind <> 'Document' AND b.kind <> 'Document'
         AND a.kind <> 'Feature'  AND b.kind <> 'Feature'
       RETURN a.id AS fromId, b.id AS toId`,
      { repoId },
    ),
  );

  onProgress?.(
    `Building in-memory graph (${symbolRows.length} nodes, ${edgeRows.length} edges)…`,
  );

  // Dynamically import graphology — use `any` cast to work around ESM/CJS declaration mismatches
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const graphologyMod = await import("graphology") as any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const louvainMod = await import("graphology-communities-louvain") as any;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const GraphClass: new (opts: Record<string, unknown>) => any =
    graphologyMod.default ?? graphologyMod.Graph ?? graphologyMod;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const louvain: (g: any) => Record<string, number> =
    louvainMod.default ?? louvainMod;

  const g = new GraphClass({ type: "undirected", allowSelfLoops: false, multi: false });

  const nodeMap = new Map<string, SymbolRow>();
  for (const row of symbolRows) {
    g.addNode(row.id, row);
    nodeMap.set(row.id, row);
  }

  for (const row of edgeRows) {
    if (
      row.fromId !== row.toId &&
      g.hasNode(row.fromId) &&
      g.hasNode(row.toId) &&
      !g.hasEdge(row.fromId, row.toId)
    ) {
      try {
        g.addEdge(row.fromId, row.toId);
      } catch {
        // Ignore any duplicate-edge errors from multi-hop paths
      }
    }
  }

  if (g.size === 0) {
    return { featureNodes: [], edges: [], rawClusterCount: 0 };
  }

  onProgress?.("Running Louvain community detection…");

  const partition = louvain(g);

  // Group node IDs by community index
  const communities = new Map<number, string[]>();
  for (const [nodeId, communityId] of Object.entries(partition)) {
    if (!communities.has(communityId)) communities.set(communityId, []);
    communities.get(communityId)!.push(nodeId);
  }

  const rawCount = communities.size;
  onProgress?.(`${rawCount} communities detected. Naming clusters with LLM…`);

  const featureNodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];

  for (const [, memberIds] of communities.entries()) {
    if (memberIds.length < minClusterSize) continue;

    // Find centroid: highest-fanIn node in this community
    let centroidId = memberIds[0]!;
    let maxFanIn = -1;
    for (const id of memberIds) {
      const n = nodeMap.get(id);
      if (n && n.fanIn > maxFanIn) {
        maxFanIn = n.fanIn;
        centroidId = id;
      }
    }

    const centroid = nodeMap.get(centroidId);
    if (!centroid) continue;

    // Top members by fanIn for naming
    const topMembers = memberIds
      .map((id) => nodeMap.get(id))
      .filter((n): n is SymbolRow => n !== undefined)
      .sort((a, b) => b.fanIn - a.fanIn)
      .slice(0, 8);

    const memberList = topMembers
      .map((m) => `${m.name} (${m.kind}, ${m.path})`)
      .join("\n- ");

    let clusterName = centroid.name.toLowerCase().replace(/[^a-z0-9_-]/g, "_");
    let clusterPurpose = "";

    try {
      const raw = await llm.generate({
        messages: [
          {
            role: "user",
            content: [
              "You are naming a software feature cluster.",
              "Given these top symbols in the cluster, provide:",
              "1. A concise feature name (2-4 words, snake_case, no numbers)",
              "2. A one-sentence description of what this feature does",
              "",
              "Symbols:",
              `- ${memberList}`,
              "",
              'Respond with ONLY valid JSON: {"name": "feature_name", "purpose": "One sentence."}',
            ].join("\n"),
          },
        ],
        maxTokens: 120,
        temperature: 0.2,
      });

      const jsonMatch = raw.match(/\{[\s\S]*?\}/);
      if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]) as { name?: string; purpose?: string };
        if (typeof parsed.name === "string" && parsed.name.length > 0) {
          clusterName = parsed.name.toLowerCase().replace(/[^a-z0-9_-]/g, "_");
        }
        if (typeof parsed.purpose === "string") {
          clusterPurpose = parsed.purpose;
        }
      }
    } catch {
      // LLM naming is best-effort; fall back to centroid name
    }

    const featureId = makeNodeId({
      repoId,
      kind: "Feature",
      path: centroid.path,
      name: clusterName,
    });

    featureNodes.push({
      id: featureId,
      kind: "Feature",
      repoId,
      name: clusterName,
      path: centroid.path,
      lineStart: 0,
      lineEnd: 0,
      featurePurpose: clusterPurpose,
      centroidNodeId: centroidId,
      isExported: false,
    } as unknown as GraphNode);

    for (const memberId of memberIds) {
      edges.push({
        kind: "BELONGS_TO_FEATURE",
        fromId: memberId,
        toId: featureId,
      });
    }
  }

  return { featureNodes, edges, rawClusterCount: rawCount };
}
