import { describe, expect, it } from "vitest";
import { InMemoryCache, buildCacheKey, memoizeJson } from "../src/cache.js";

describe("buildCacheKey", () => {
  it("is stable across argument key ordering", () => {
    const a = buildCacheKey("search_symbol", { query: "useAuth", limit: 25 });
    const b = buildCacheKey("search_symbol", { limit: 25, query: "useAuth" });
    expect(a).toBe(b);
  });

  it("differs across tool names", () => {
    const a = buildCacheKey("search_symbol", { query: "x" });
    const b = buildCacheKey("find_file", { query: "x" });
    expect(a).not.toBe(b);
  });
});

describe("InMemoryCache", () => {
  it("respects TTL", async () => {
    const cache = new InMemoryCache();
    await cache.set("k", "v", 1);
    expect(await cache.get("k")).toBe("v");
    const now = Date.now;
    Date.now = () => now() + 2_000;
    expect(await cache.get("k")).toBeNull();
    Date.now = now;
  });
});

describe("memoizeJson", () => {
  it("only calls compute once for cache hits", async () => {
    const cache = new InMemoryCache();
    let calls = 0;
    const fn = async () => {
      calls++;
      return { value: calls };
    };
    const a = await memoizeJson(cache, "key", 30, fn);
    const b = await memoizeJson(cache, "key", 30, fn);
    expect(a).toEqual({ value: 1 });
    expect(b).toEqual({ value: 1 });
    expect(calls).toBe(1);
  });

  it("recomputes on cache miss", async () => {
    const cache = new InMemoryCache();
    let calls = 0;
    const fn = async () => ({ n: ++calls });
    await memoizeJson(cache, "k1", 30, fn);
    await memoizeJson(cache, "k2", 30, fn);
    expect(calls).toBe(2);
  });
});
