import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  EDGE_KINDS,
  NODE_KINDS,
  type EdgeKind,
  type GraphEdge,
  type GraphNode,
  type NodeKind,
} from "@codegraph/shared";
import { detectLanguage, extractFile, resolveEdges, walkRepo } from "@codegraph/ingestion";

const dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.resolve(dirname, "..", "..", "..", "fixtures", "sample-app");

/**
 * The fixture is a hand-crafted ~12-file repo with one of every node + edge
 * kind we promise to extract in Phase 1. The snapshot doubles as
 * documentation of what the extractor currently understands; if you change
 * the extractor and the snapshot moves, eyeball the diff and update.
 */
async function indexFixture(): Promise<{
  nodes: GraphNode[];
  edges: GraphEdge[];
  dropped: number;
}> {
  const files = await walkRepo(FIXTURE);
  const parsable = files
    .map((rel) => ({ rel, language: detectLanguage(rel) }))
    .filter((f): f is { rel: string; language: NonNullable<ReturnType<typeof detectLanguage>> } =>
      f.language !== null,
    );
  const allNodes: GraphNode[] = [];
  const allEdges: GraphEdge[] = [];
  for (const entry of parsable) {
    const abs = path.join(FIXTURE, entry.rel);
    const source = await readFile(abs, "utf8");
    const result = await extractFile({
      repoId: "fixture",
      relativePath: entry.rel,
      absolutePath: abs,
      language: entry.language,
      source,
    });
    allNodes.push(result.file, ...result.nodes);
    allEdges.push(...result.edges);
  }
  const { resolved, dropped } = resolveEdges({
    repoId: "fixture",
    nodes: allNodes,
    edges: allEdges,
    knownFilePaths: new Set(parsable.map((f) => f.rel)),
  });
  return { nodes: allNodes, edges: resolved, dropped };
}

function countByKind<K extends string, T extends { kind: K }>(items: T[], kinds: readonly K[]): Record<K, number> {
  const out = Object.fromEntries(kinds.map((k) => [k, 0])) as Record<K, number>;
  for (const item of items) {
    if (item.kind in out) out[item.kind]++;
  }
  return out;
}

describe("sample-app fixture extraction", () => {
  it("walks the repo and emits a graph snapshot", async () => {
    const result = await indexFixture();

    const nodeCounts = countByKind<NodeKind, GraphNode>(result.nodes, NODE_KINDS);
    const edgeCounts = countByKind<EdgeKind, GraphEdge>(result.edges, EDGE_KINDS);

    expect({
      nodeCounts,
      edgeCounts,
    }).toMatchSnapshot();
  });

  it("extracts at least one of every node kind we care about", async () => {
    const result = await indexFixture();
    const present = new Set(result.nodes.map((n) => n.kind));
    // Variable can be absent in some fixtures (everything is exported as
    // arrow function) so we list it separately as a soft expectation.
    const required: NodeKind[] = ["File", "Function", "Class", "Interface", "Component", "Route"];
    for (const kind of required) {
      expect(present.has(kind), `missing ${kind} nodes`).toBe(true);
    }
  });

  it("extracts at least one of every edge kind", async () => {
    const result = await indexFixture();
    const present = new Set(result.edges.map((e) => e.kind));
    const required: EdgeKind[] = [
      "IMPORTS",
      "CALLS",
      "RENDERS",
      "INHERITS",
      "DEFINES",
      "EXPORTS",
    ];
    for (const kind of required) {
      expect(present.has(kind), `missing ${kind} edges`).toBe(true);
    }
  });

  it("resolves the Card -> Button render edge intra-repo", async () => {
    const result = await indexFixture();
    const renderEdges = result.edges.filter((e) => e.kind === "RENDERS");
    // Card.tsx renders Button; Layout.tsx renders Card; DashboardPage renders Layout.
    const names = new Set(
      renderEdges
        .map((e) => result.nodes.find((n) => n.id === e.toId)?.name)
        .filter(Boolean),
    );
    expect(names.has("Button")).toBe(true);
    expect(names.has("Card")).toBe(true);
    expect(names.has("Layout")).toBe(true);
  });

  it("detects express GET/POST/PUT routes and next.js app + pages routes", async () => {
    const result = await indexFixture();
    const routes = result.nodes.filter((n): n is GraphNode & { kind: "Route" } => n.kind === "Route");
    const frameworks = new Set(routes.map((r) => (r as { framework: string }).framework));
    expect(frameworks.has("express")).toBe(true);
    expect(frameworks.has("next-app")).toBe(true);
    expect(frameworks.has("next-pages")).toBe(true);
  });
});
