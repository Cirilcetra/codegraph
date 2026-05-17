import { describe, expect, it } from "vitest";
import { InMemoryCache } from "../src/cache.js";
import { affectedByTool } from "../src/tools/affected-by.js";
import { blastRadiusTool } from "../src/tools/blast-radius.js";
import { findCallersTool } from "../src/tools/find-callers.js";
import { findFileTool } from "../src/tools/find-file.js";
import { getComponentTreeTool } from "../src/tools/get-component-tree.js";
import { getDependenciesTool } from "../src/tools/get-dependencies.js";
import { getFileContextTool } from "../src/tools/get-file-context.js";
import { ALL_TOOLS, registerAllTools } from "../src/tools/index.js";
import { nlQueryTool } from "../src/tools/nl-query.js";
import { searchSemanticTool } from "../src/tools/search-semantic.js";
import { searchSymbolTool } from "../src/tools/search-symbol.js";
import type { GraphClient, GraphRow, LlmRouter, ToolDeps } from "../src/types.js";

class FakeGraph implements GraphClient {
  public calls: { cypher: string; params?: Record<string, unknown> }[] = [];
  constructor(private response: (cypher: string) => GraphRow[] = () => []) {}
  async query<T extends GraphRow>(cypher: string, params?: Record<string, unknown>): Promise<T[]> {
    this.calls.push({ cypher, params });
    return this.response(cypher) as unknown as T[];
  }
}

class FakeLlm implements LlmRouter {
  public embedCalls: string[][] = [];
  public generateCalls: Parameters<LlmRouter["generate"]>[0][] = [];
  public readonly embeddingNamespace = {
    provider: "fake",
    model: "embed-1",
    dimension: 4,
  };
  constructor(public generated = "MATCH (n:File) RETURN n.path LIMIT $limit") {}
  async embed(texts: string[]): Promise<number[][]> {
    this.embedCalls.push(texts);
    return texts.map(() => [0.1, 0.2, 0.3, 0.4]);
  }
  async generate(opts: Parameters<LlmRouter["generate"]>[0]): Promise<string> {
    this.generateCalls.push(opts);
    return this.generated;
  }
}

function makeDeps(
  opts: { graphResponse?: (cypher: string) => GraphRow[]; llm?: FakeLlm } = {},
): ToolDeps & {
  graph: FakeGraph;
  llm: FakeLlm;
} {
  const graph = new FakeGraph(opts.graphResponse);
  const llm = opts.llm ?? new FakeLlm();
  return {
    graph,
    llm,
    cache: new InMemoryCache(),
    cacheTtlSeconds: 30,
  };
}

function textPayload(result: { content: { type: string; text?: string }[] }): unknown {
  const first = result.content[0];
  if (!first || first.type !== "text" || !first.text) {
    throw new Error("expected text content");
  }
  return JSON.parse(first.text);
}

describe("Phase-2 tools", () => {
  it("registers all tools including Phase-2 additions", () => {
    const names = ALL_TOOLS.map((t) => t.name).sort();
    // Phase-2 Week 3 tools must be present
    expect(names).toContain("who_owns");
    expect(names).toContain("recent_changes");
    expect(names).toContain("co_change_partners");
    // Phase-2 Week 4 tools must be present
    expect(names).toContain("coverage");
    expect(names).toContain("health");
    // Phase-2 Week 5 tools must be present
    expect(names).toContain("recall");
    expect(names).toContain("recent_decisions");
    expect(names).toContain("search_memory");
    // Original atomic tools still present
    expect(names).toContain("blast_radius");
    expect(names).toContain("search_symbol");
    expect(names).toContain("nl_query");
  });

  it("registers every tool against the MCP server without throwing", () => {
    const registrations: { name: string }[] = [];
    const fakeServer = {
      registerTool: (name: string) => {
        registrations.push({ name });
      },
    };
    registerAllTools(fakeServer as never, makeDeps());
    expect(registrations.map((r) => r.name).sort()).toEqual(ALL_TOOLS.map((t) => t.name).sort());
  });

  it("search_symbol queries by lowercase substring", async () => {
    const deps = makeDeps({
      graphResponse: () => [{ id: "1", name: "useAuth", kind: "Function" }],
    });
    const res = await searchSymbolTool.handler({ query: "auth", limit: 25 }, deps);
    expect(textPayload(res)).toMatchObject({ query: "auth", count: 1 });
    // Kuzu uses lower() (not toLower()) for case-folding; assert the query is
    // case-insensitive without pinning the exact function name.
    expect(deps.graph.calls[0]?.cypher).toMatch(/lower\(/i);
  });

  it("find_file filters Symbol nodes by kind='File'", async () => {
    const deps = makeDeps({
      graphResponse: () => [{ path: "src/app.ts", name: "app.ts", id: "1" }],
    });
    const res = await findFileTool.handler({ fragment: "app", limit: 50 }, deps);
    expect(textPayload(res)).toMatchObject({ count: 1 });
    expect(deps.graph.calls[0]?.cypher).toMatch(/:Symbol/);
    expect(deps.graph.calls[0]?.cypher).toMatch(/kind = 'File'/);
  });

  it("search_semantic embeds the description and runs brute-force cosine similarity", async () => {
    const deps = makeDeps({
      graphResponse: () => [{ id: "x", name: "foo", score: 0.1 }],
    });
    const res = await searchSemanticTool.handler({ description: "the auth helper", k: 5 }, deps);
    expect(deps.llm.embedCalls).toEqual([["the auth helper"]]);
    expect(deps.graph.calls[0]?.cypher).toMatch(/array_cosine_similarity/);
    expect(textPayload(res)).toMatchObject({ count: 1, namespace: "fake:embed-1:4" });
  });

  it("get_file_context returns found=false when no file row exists", async () => {
    const deps = makeDeps({ graphResponse: () => [] });
    const res = await getFileContextTool.handler({ path: "missing.ts", symbolLimit: 100 }, deps);
    expect(textPayload(res)).toMatchObject({ found: false });
  });

  it("find_callers builds a CALLS reverse query", async () => {
    const deps = makeDeps({
      graphResponse: () => [{ id: "c1", name: "callerA" }],
    });
    await findCallersTool.handler({ name: "useAuth", limit: 100 }, deps);
    expect(deps.graph.calls[0]?.cypher).toMatch(/\[:CALLS\]->/);
  });

  it("get_component_tree wraps depth into the children RENDERS query", async () => {
    // get_component_tree now runs two queries: a root lookup that tolerates Component
    // OR Function (Phase-1 extractor classifies declared components as Function), and a
    // children walk along RENDERS edges. We assert depth lands in the children walk.
    const responses: GraphRow[][] = [
      [{ rootId: "r1", rootName: "App", rootPath: "src/App.tsx", rootKind: "Component" }],
      [],
    ];
    const deps = makeDeps({ graphResponse: () => responses.shift() ?? [] });
    await getComponentTreeTool.handler({ name: "App", depth: 3 }, deps);
    const renderCall = deps.graph.calls.find((c) => /RENDERS\*1\.\.3/.test(c.cypher));
    expect(renderCall, "expected a children query referencing :RENDERS*1..3").toBeTruthy();
  });

  it("get_component_tree returns an empty shape when the component is not found", async () => {
    const deps = makeDeps({ graphResponse: () => [] });
    const res = await getComponentTreeTool.handler({ name: "Missing", depth: 3 }, deps);
    expect(textPayload(res)).toMatchObject({
      name: "Missing",
      found: false,
      root: null,
      children: [],
    });
  });

  it("affected_by accepts an optional path", async () => {
    const deps = makeDeps({ graphResponse: () => [] });
    await affectedByTool.handler(
      { symbol: "useAuth", path: "src/hooks/useAuth.ts", depth: 2, limit: 50 },
      deps,
    );
    expect(deps.graph.calls[0]?.cypher).toMatch(/target\.path/);
  });

  it("get_dependencies walks forward IMPORTS", async () => {
    const deps = makeDeps({ graphResponse: () => [] });
    await getDependenciesTool.handler({ path: "src/app.ts", depth: 2, limit: 50 }, deps);
    expect(deps.graph.calls[0]?.cypher).toMatch(/\[:IMPORTS\*1\.\.2\]/);
  });

  it("blast_radius returns total + sample", async () => {
    const responses: GraphRow[][] = [
      [{ total: 42 }],
      [{ id: "s1", name: "consumer", distance: 1 }],
    ];
    const deps = makeDeps({ graphResponse: () => responses.shift() ?? [] });
    const res = await blastRadiusTool.handler({ symbol: "useAuth", depth: 3, sampleSize: 5 }, deps);
    expect(textPayload(res)).toMatchObject({ totalDependents: 42 });
  });

  it("nl_query rejects mutating Cypher and never reaches the graph", async () => {
    const llm = new FakeLlm("CREATE (n:File {path:'x'}) RETURN n");
    const deps = makeDeps({ llm });
    const res = await nlQueryTool.handler({ question: "delete a file", limit: 50 }, deps);
    expect(textPayload(res)).toMatchObject({ accepted: false });
    expect(deps.graph.calls).toHaveLength(0);
  });

  it("nl_query accepts a read-only query and executes it with $limit", async () => {
    const llm = new FakeLlm("MATCH (n:File) RETURN n.path LIMIT $limit");
    const deps = makeDeps({
      llm,
      graphResponse: () => [{ path: "src/app.ts" }],
    });
    const res = await nlQueryTool.handler({ question: "list files", limit: 5 }, deps);
    expect(textPayload(res)).toMatchObject({
      accepted: true,
      rowCount: 1,
    });
    expect(deps.graph.calls[0]?.params).toMatchObject({ limit: 5 });
  });

  it("nl_query strips ``` fences from LLM output", async () => {
    const llm = new FakeLlm("```cypher\nMATCH (n:File) RETURN n.path LIMIT $limit\n```");
    const deps = makeDeps({ llm });
    const res = await nlQueryTool.handler({ question: "list files", limit: 5 }, deps);
    expect(textPayload(res)).toMatchObject({ accepted: true });
  });

  it("caches identical tool calls", async () => {
    const deps = makeDeps({
      graphResponse: () => [{ id: "1", name: "foo" }],
    });
    await searchSymbolTool.handler({ query: "foo", limit: 25 }, deps);
    await searchSymbolTool.handler({ query: "foo", limit: 25 }, deps);
    expect(deps.graph.calls).toHaveLength(1);
  });
});
