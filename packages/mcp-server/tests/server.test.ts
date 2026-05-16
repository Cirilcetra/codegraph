import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { InMemoryCache } from "../src/cache.js";
import { type StartedSseServer, generateBearerToken, startSseServer } from "../src/server.js";
import type { GraphClient, GraphRow, LlmRouter, ToolDeps } from "../src/types.js";

const TOKEN = generateBearerToken();

class FakeGraph implements GraphClient {
  async query<T extends GraphRow>(): Promise<T[]> {
    return [];
  }
}
class FakeLlm implements LlmRouter {
  readonly embeddingNamespace = { provider: "fake", model: "x", dimension: 1 };
  async embed(t: string[]): Promise<number[][]> {
    return t.map(() => [0]);
  }
  async generate(): Promise<string> {
    return "MATCH (n) RETURN n LIMIT $limit";
  }
}

describe("startSseServer", () => {
  let started: StartedSseServer;
  let baseUrl: string;

  beforeAll(async () => {
    const deps: ToolDeps = {
      graph: new FakeGraph(),
      llm: new FakeLlm(),
      cache: new InMemoryCache(),
      cacheTtlSeconds: 30,
    };
    started = await startSseServer({
      deps,
      config: { host: "127.0.0.1", port: 0, bearerToken: TOKEN, cacheTtlSeconds: 30 },
    });
    baseUrl = `http://127.0.0.1:${started.address.port}`;
  });

  afterAll(async () => {
    await started.close();
  });

  it("exposes an unauthenticated /healthz", async () => {
    const res = await fetch(`${baseUrl}/healthz`);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true });
  });

  it("rejects /mcp without bearer header", async () => {
    const res = await fetch(`${baseUrl}/mcp`);
    expect(res.status).toBe(401);
  });

  it("rejects /mcp with the wrong token", async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      headers: { authorization: "Bearer not-the-real-token" },
    });
    expect(res.status).toBe(403);
  });

  it("rejects /messages without a sessionId", async () => {
    const res = await fetch(`${baseUrl}/messages`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(res.status).toBe(400);
  });

  it("accepts a bearer-authenticated SSE handshake", async () => {
    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/mcp`, {
      headers: { authorization: `Bearer ${TOKEN}`, accept: "text/event-stream" },
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type") ?? "").toMatch(/text\/event-stream/);
    controller.abort();
    // Drain to avoid unhandled body errors in some Node versions
    try {
      await res.body?.cancel();
    } catch {
      // ignored
    }
  });
});
