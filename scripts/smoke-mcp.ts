/**
 * Smoke test: MCP SDK server boot.
 * Starts the MCP SSE server on a random port using stub dependencies,
 * hits /healthz, then shuts down. Exits non-zero on any error.
 */
import { startSseServer } from "@codegraph/mcp-server";
import type { ToolDeps, ServerConfig } from "@codegraph/mcp-server";

/** Minimal stub implementations for smoke-testing (no real DB or LLM). */
const stubDeps: ToolDeps = {
  graph: {
    async query() {
      return [];
    },
  },
  llm: {
    async embed(texts) {
      return texts.map(() => new Array(1536).fill(0) as number[]);
    },
    async generate() {
      return "stub";
    },
    embeddingNamespace: { provider: "stub", model: "stub", dimension: 1536 },
  },
  cache: {
    async get() {
      return null;
    },
    async set() {},
  },
};

async function run() {
  const config: ServerConfig = {
    port: 0, // OS assigns a free port
    host: "127.0.0.1",
    bearerToken: "smoke-test-token",
    cacheTtlSeconds: 30,
  };

  const server = await startSseServer({ deps: stubDeps, config });
  const { port } = server.address;

  try {
    // /healthz is unauthenticated so we can probe without a bearer token
    const res = await fetch(`http://127.0.0.1:${port}/healthz`);
    if (!res.ok) throw new Error(`/healthz returned ${res.status}`);
    const body = (await res.json()) as { ok: boolean };
    if (!body.ok) throw new Error(`/healthz body.ok is not true: ${JSON.stringify(body)}`);

    console.log(`✓ MCP SSE server booted on port ${port}`);
    console.log(`  /healthz → ${JSON.stringify(body)}`);
    console.log("✓ MCP smoke complete");
  } finally {
    await server.close();
  }
}

run().catch((err) => {
  console.error("✗ MCP smoke FAILED:", err);
  process.exit(1);
});
