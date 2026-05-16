/**
 * End-to-end smoke check for the Phase-2 MCP server.
 *
 * Boots the SSE server with fake Phase-1 deps so this script can run without FalkorDB,
 * Redis, or any LLM provider being available. Exercises:
 *   1. Health probe.
 *   2. Auth rejection (missing + wrong token).
 *   3. Authenticated SSE handshake via the MCP SDK client.
 *   4. `tools/list` returns all 10 Phase-2 tools.
 *   5. `tools/call` against `search_symbol` with mocked graph rows.
 *
 * Run from the workspace root: `pnpm --filter @codegraph/mcp-server smoke:e2e`
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import {
  type GraphRow,
  InMemoryCache,
  type LlmRouter,
  type ToolDeps,
  generateBearerToken,
  startSseServer,
} from "../src/index.js";

const TOKEN = generateBearerToken();

class FakeGraph {
  async query<T extends GraphRow>(cypher: string): Promise<T[]> {
    if (cypher.includes("toLower(s.name)")) {
      return [
        {
          id: "n1",
          name: "useAuth",
          kind: "Function",
          path: "src/hooks/useAuth.ts",
          line: 7,
        } as unknown as T,
      ];
    }
    return [];
  }
}

const fakeLlm: LlmRouter = {
  async embed(texts) {
    return texts.map(() => [0, 0, 0, 0]);
  },
  async generate() {
    return "MATCH (n:File) RETURN n.path LIMIT $limit";
  },
  embeddingNamespace: { provider: "fake", model: "embed-1", dimension: 4 },
};

const EXPECTED = [
  "affected_by",
  "blast_radius",
  "find_callers",
  "find_file",
  "get_component_tree",
  "get_dependencies",
  "get_file_context",
  "nl_query",
  "search_semantic",
  "search_symbol",
] as const;

async function main(): Promise<void> {
  const deps: ToolDeps = {
    graph: new FakeGraph(),
    llm: fakeLlm,
    cache: new InMemoryCache(),
    cacheTtlSeconds: 30,
  };
  const started = await startSseServer({
    deps,
    config: { host: "127.0.0.1", port: 0, bearerToken: TOKEN, cacheTtlSeconds: 30 },
  });
  const base = `http://127.0.0.1:${started.address.port}`;
  console.log(`[smoke] server bound to ${base}`);

  try {
    const health = (await fetch(`${base}/healthz`).then((r) => r.json())) as { ok: boolean };
    assert(health.ok === true, "healthz did not return ok=true");
    console.log("[smoke] /healthz ok");

    const noAuth = await fetch(`${base}/mcp`);
    assert(noAuth.status === 401, `expected 401 without auth, got ${noAuth.status}`);
    const wrongAuth = await fetch(`${base}/mcp`, {
      headers: { authorization: "Bearer nope" },
    });
    assert(wrongAuth.status === 403, `expected 403 with wrong token, got ${wrongAuth.status}`);
    console.log("[smoke] auth rejection ok");

    const fetchWithAuth = ((url: URL | string, init?: RequestInit) =>
      fetch(url, {
        ...(init ?? {}),
        headers: { ...(init?.headers ?? {}), Authorization: `Bearer ${TOKEN}` },
      })) as typeof fetch;

    const transport = new SSEClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
      eventSourceInit: { fetch: fetchWithAuth },
    });
    const client = new Client({ name: "codegraph-smoke", version: "0.0.0" });
    await client.connect(transport);
    console.log("[smoke] MCP client connected");

    const list = await client.listTools();
    const names = list.tools.map((t) => t.name).sort();
    console.log(`[smoke] tools/list -> ${names.length} tools`);
    assert(names.length === 10, `expected 10 tools, got ${names.length}`);
    for (const expected of EXPECTED) {
      assert(names.includes(expected), `missing tool ${expected}`);
    }

    const call = await client.callTool({
      name: "search_symbol",
      arguments: { query: "useAuth" },
    });
    const content = (call.content as { type: string; text: string }[]) ?? [];
    const first = content[0];
    assert(
      first?.type === "text" && typeof first.text === "string" && first.text.length > 0,
      "search_symbol returned empty content",
    );
    const parsed = JSON.parse(first.text) as { count: number };
    assert(parsed.count === 1, `expected count=1, got ${parsed.count}`);
    console.log("[smoke] tools/call search_symbol -> 1 match");

    await client.close();
    await transport.close();
  } finally {
    await started.close();
  }
  console.log("[smoke] OK");
}

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}

main().catch((err) => {
  console.error("[smoke] FAILED", err);
  process.exit(1);
});
