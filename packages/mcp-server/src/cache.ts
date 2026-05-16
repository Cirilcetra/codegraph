import { createHash } from "node:crypto";
import type { ToolCache } from "./types.js";

/** Build a stable cache key from a tool name and arguments. */
export function buildCacheKey(toolName: string, args: unknown, namespace = "v1"): string {
  const serialized = stableStringify(args);
  const hash = createHash("sha1").update(serialized).digest("hex");
  return `codegraph:${namespace}:tool:${toolName}:${hash}`;
}

/** Deterministic JSON.stringify that sorts object keys. */
function stableStringify(value: unknown): string {
  return JSON.stringify(value, (_key, v) => {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(v as Record<string, unknown>).sort()) {
        sorted[key] = (v as Record<string, unknown>)[key];
      }
      return sorted;
    }
    return v;
  });
}

/**
 * In-memory TTL cache. Used everywhere now that we no longer run a separate Redis service.
 *
 * Per-process is fine for the single-user local tool: every MCP server boot starts with a
 * cold cache, which trades a few extra Cypher queries for one fewer process to manage.
 */
export class InMemoryCache implements ToolCache {
  private store = new Map<string, { value: string; expiresAt: number }>();

  async get(key: string): Promise<string | null> {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.store.delete(key);
      return null;
    }
    return entry.value;
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    this.store.set(key, { value, expiresAt: Date.now() + ttlSeconds * 1000 });
  }

  async close(): Promise<void> {
    this.store.clear();
  }
}

/**
 * Returns a cached value or computes it via `compute`, storing the result with the given TTL.
 * Errors from the cache layer are swallowed - compute is still called, just uncached.
 */
export async function memoizeJson<T>(
  cache: ToolCache,
  key: string,
  ttlSeconds: number,
  compute: () => Promise<T>,
): Promise<T> {
  const cached = await cache.get(key);
  if (cached !== null) {
    try {
      return JSON.parse(cached) as T;
    } catch {
      // corrupt cache entry; fall through and recompute
    }
  }
  const value = await compute();
  await cache.set(key, JSON.stringify(value), ttlSeconds);
  return value;
}
