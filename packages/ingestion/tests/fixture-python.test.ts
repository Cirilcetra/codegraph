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
const FIXTURE = path.resolve(dirname, "..", "..", "..", "fixtures", "sample-python");

/**
 * Python counterpart to `fixture.test.ts`. The sample-python fixture is a
 * 5-file package covering function/class definitions, relative + absolute
 * imports, cross-file calls, and the "leading underscore = not exported"
 * convention. Snapshot doubles as documentation of what the Python
 * extractor currently understands.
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
      repoId: "fixture-python",
      relativePath: entry.rel,
      absolutePath: abs,
      language: entry.language,
      source,
    });
    allNodes.push(result.file, ...result.nodes);
    allEdges.push(...result.edges);
  }
  const { resolved, dropped } = resolveEdges({
    repoId: "fixture-python",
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

describe("sample-python fixture extraction", () => {
  it("walks the repo and emits a graph snapshot", async () => {
    const result = await indexFixture();

    const nodeCounts = countByKind<NodeKind, GraphNode>(result.nodes, NODE_KINDS);
    const edgeCounts = countByKind<EdgeKind, GraphEdge>(result.edges, EDGE_KINDS);

    expect({
      nodeCounts,
      edgeCounts,
    }).toMatchSnapshot();
  });

  it("classifies python files with the correct language", async () => {
    const result = await indexFixture();
    const fileNodes = result.nodes.filter(
      (n): n is GraphNode & { kind: "File" } => n.kind === "File",
    );
    expect(fileNodes.length).toBeGreaterThan(0);
    for (const f of fileNodes) {
      expect((f as { language: string }).language).toBe("python");
    }
  });

  it("extracts function, class, and variable symbols", async () => {
    const result = await indexFixture();
    const byKind = (k: NodeKind) => result.nodes.filter((n) => n.kind === k);

    const functions = byKind("Function").map((n) => n.name);
    expect(functions).toContain("add");
    expect(functions).toContain("multiply");
    expect(functions).toContain("verify_token");
    expect(functions).toContain("main");

    const classes = byKind("Class").map((n) => n.name);
    expect(classes).toContain("AuthService");

    const variables = byKind("Variable").map((n) => n.name);
    expect(variables).toContain("VERSION");
  });

  it("marks underscore-prefixed names as not exported", async () => {
    const result = await indexFixture();
    const refresh = result.nodes.find((n) => n.name === "_refresh_session");
    expect(refresh).toBeDefined();
    expect(refresh?.isExported).toBe(false);
    const internalDouble = result.nodes.find((n) => n.name === "_internal_double");
    expect(internalDouble?.isExported).toBe(false);

    const verify = result.nodes.find((n) => n.name === "verify_token");
    expect(verify?.isExported).toBe(true);
  });

  it("detects async function definitions", async () => {
    const result = await indexFixture();
    const refresh = result.nodes.find(
      (n): n is GraphNode & { kind: "Function" } =>
        n.kind === "Function" && n.name === "_refresh_session",
    );
    expect(refresh).toBeDefined();
    expect((refresh as { isAsync?: boolean }).isAsync).toBe(true);

    const add = result.nodes.find(
      (n): n is GraphNode & { kind: "Function" } =>
        n.kind === "Function" && n.name === "add",
    );
    expect((add as { isAsync?: boolean }).isAsync).toBeFalsy();
  });

  it("emits at least one of every edge kind we support for python", async () => {
    const result = await indexFixture();
    const present = new Set(result.edges.map((e) => e.kind));
    const required: EdgeKind[] = ["IMPORTS", "CALLS", "DEFINES", "EXPORTS"];
    for (const kind of required) {
      expect(present.has(kind), `missing ${kind} edges`).toBe(true);
    }
  });

  it("resolves relative imports (from .math import add)", async () => {
    const result = await indexFixture();
    const importsFromUtilsInit = result.edges.filter(
      (e) => e.kind === "IMPORTS" && e.fromPath === "utils/__init__.py",
    );
    expect(importsFromUtilsInit.length).toBeGreaterThan(0);
    // Resolver should have rewritten ./math to utils/math.py.
    const target = importsFromUtilsInit.find((e) => e.toPath === "utils/math.py");
    expect(target, "expected utils/__init__.py to import utils/math.py").toBeDefined();
  });

  it("resolves absolute imports (from services.auth import AuthService)", async () => {
    const result = await indexFixture();
    const fromMain = result.edges.filter(
      (e) => e.kind === "IMPORTS" && e.fromPath === "main.py",
    );
    const targets = new Set(fromMain.map((e) => e.toPath));
    expect(targets.has("services/auth.py")).toBe(true);
    expect(targets.has("utils/math.py")).toBe(true);
  });

  it("links cross-file calls: main -> verify_token, verify_token -> add", async () => {
    const result = await indexFixture();
    const callsByCaller = new Map<string, Set<string>>();
    for (const edge of result.edges) {
      if (edge.kind !== "CALLS") continue;
      const caller = result.nodes.find((n) => n.id === edge.fromId);
      const callee = result.nodes.find((n) => n.id === edge.toId);
      if (!caller || !callee) continue;
      if (!callsByCaller.has(caller.name)) callsByCaller.set(caller.name, new Set());
      callsByCaller.get(caller.name)?.add(callee.name);
    }
    expect(callsByCaller.get("main")?.has("verify_token")).toBe(true);
    expect(callsByCaller.get("main")?.has("multiply")).toBe(true);
    expect(callsByCaller.get("verify_token")?.has("add")).toBe(true);
  });
});
