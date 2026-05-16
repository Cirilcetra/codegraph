#!/usr/bin/env node
// Hits every previously-broken tool against a freshly-indexed fixture graph.
//
// Tools covered:
//   - get_file_context     (fixed: ORDER BY t.path -> ORDER BY path after DISTINCT)
//   - search_symbol        (fixed: param filtering for the no-`kind` branch)
//   - blast_radius         (fixed: param filtering for the no-`path` branch)
//   - affected_by          (same fix)
//   - get_component_tree   (fixed: consistent shape, Function-fallback root)
//   - find_callers / find_file / get_dependencies / search_semantic / nl_query (smoke)

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { GraphDb } from "../packages/graph-db/dist/index.js";
import { indexRepo } from "../packages/ingestion/dist/index.js";
import { InMemoryCache } from "../packages/mcp-server/dist/index.js";
import { ALL_TOOLS } from "../packages/mcp-server/dist/tools/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtureRoot = path.resolve(here, "..", "fixtures", "sample-app");

const tmpDir = mkdtempSync(path.join(tmpdir(), "codegraph-smoke-"));
const dbPath = path.join(tmpDir, "graph");

const db = new GraphDb({ dbPath, embeddingDimension: 1536 });
await db.connect();
await db.migrate();

const indexResult = await indexRepo({
  repoId: "fixture",
  repoPath: fixtureRoot,
  graphDb: db,
  skipEmbeddings: true,
});
console.log(
  `indexed fixture: ${indexResult.nodes} nodes, ${indexResult.edges} edges, dropped=${indexResult.droppedEdges}`,
);
console.log("");

const fakeLlm = {
  embeddingNamespace: { provider: "openai", model: "text-embedding-3-small", dimension: 1536 },
  async embed(texts) {
    return texts.map(() => new Array(1536).fill(0));
  },
  async generate() {
    return "MATCH (n:Symbol) WHERE n.kind = 'File' RETURN n.path LIMIT $limit";
  },
};

// The tool layer expects `graph.query()` to return rows directly, but the GraphDb client
// returns a `QueryResult<T>` envelope. Bootstrap wraps it before handing it to the tools;
// we mirror that here so the smoke test reflects production behavior.
const graphAdapter = {
  async query(cypher, params) {
    const r = await db.query(cypher, params ?? {});
    return r.data;
  },
};

const deps = {
  graph: graphAdapter,
  llm: fakeLlm,
  cache: new InMemoryCache(),
  cacheTtlSeconds: 30,
};

function find(toolName) {
  const t = ALL_TOOLS.find((x) => x.name === toolName);
  if (!t) throw new Error(`tool not found: ${toolName}`);
  return t;
}

const cases = [
  {
    label: "get_file_context",
    run: () =>
      find("get_file_context").handler(
        { path: "src/components/Card.tsx", symbolLimit: 50 },
        deps,
      ),
  },
  {
    label: "search_symbol (no kind)",
    run: () => find("search_symbol").handler({ query: "Button", limit: 5 }, deps),
  },
  {
    label: "search_symbol (with kind)",
    run: () =>
      find("search_symbol").handler({ query: "Button", kind: "Component", limit: 5 }, deps),
  },
  {
    label: "blast_radius (no path)",
    run: () => find("blast_radius").handler({ symbol: "Button", depth: 3, sampleSize: 3 }, deps),
  },
  {
    label: "blast_radius (with path)",
    run: () =>
      find("blast_radius").handler(
        { symbol: "Button", path: "src/components/Button.tsx", depth: 3, sampleSize: 3 },
        deps,
      ),
  },
  {
    label: "affected_by (no path)",
    run: () => find("affected_by").handler({ symbol: "Button", depth: 3, limit: 5 }, deps),
  },
  {
    label: "get_component_tree (found)",
    run: () => find("get_component_tree").handler({ name: "Layout", depth: 3 }, deps),
  },
  {
    label: "get_component_tree (missing)",
    run: () => find("get_component_tree").handler({ name: "NotARealThing", depth: 3 }, deps),
  },
  {
    label: "find_file",
    run: () => find("find_file").handler({ fragment: "tsx", limit: 5 }, deps),
  },
  {
    label: "find_callers",
    run: () => find("find_callers").handler({ name: "Button", limit: 5 }, deps),
  },
  {
    label: "get_dependencies",
    run: () =>
      find("get_dependencies").handler(
        { path: "src/app/dashboard/page.tsx", depth: 3, limit: 10 },
        deps,
      ),
  },
  {
    label: "search_semantic",
    run: () => find("search_semantic").handler({ description: "render a card", k: 3 }, deps),
  },
  {
    label: "nl_query",
    run: () => find("nl_query").handler({ question: "list files", limit: 3 }, deps),
  },
];

let pass = 0;
let fail = 0;
for (const c of cases) {
  try {
    const res = await c.run();
    const first = res.content?.[0];
    if (!first) throw new Error("no content");
    const payload = JSON.parse(first.text);
    if (res.isError) {
      console.error(`FAIL  ${c.label}: ${first.text.slice(0, 200)}`);
      fail++;
      continue;
    }
    console.log(`PASS  ${c.label.padEnd(30)} ${summarize(c.label, payload)}`);
    pass++;
  } catch (err) {
    console.error(`FAIL  ${c.label}: ${err instanceof Error ? err.message : err}`);
    fail++;
  }
}

await db.close();
rmSync(tmpDir, { recursive: true, force: true });

console.log("");
console.log(`${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);

function summarize(label, p) {
  if (label === "get_file_context") {
    return `found=${p.found} defined=${p.definedSymbols?.length} importsFiles=${p.importsFiles?.length} importedBy=${p.importedBy?.length}`;
  }
  if (label.startsWith("search_symbol")) return `count=${p.count}`;
  if (label.startsWith("blast_radius"))
    return `total=${p.totalDependents} sample=${p.sample?.length}`;
  if (label === "affected_by (no path)") return `count=${p.count}`;
  if (label.startsWith("get_component_tree"))
    return `found=${p.found} rootKind=${p.root?.kind ?? "-"} children=${p.children?.length}`;
  if (label === "find_file") return `count=${p.count}`;
  if (label === "find_callers") return `count=${p.count}`;
  if (label === "get_dependencies") return `count=${p.count}`;
  if (label === "search_semantic") return `count=${p.count}`;
  if (label === "nl_query") return `accepted=${p.accepted} rows=${p.rowCount ?? "-"}`;
  return JSON.stringify(p).slice(0, 80);
}
