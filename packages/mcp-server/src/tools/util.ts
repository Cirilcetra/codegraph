import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { buildCacheKey, memoizeJson } from "../cache.js";
import type { ToolDeps } from "../types.js";

/** Default tool-result TTL, per the Phase-2 plan. */
export const DEFAULT_TOOL_TTL_SECONDS = 30;

/** Wrap a JSON-serializable payload into the MCP `CallToolResult` shape. */
export function jsonResult(payload: unknown, extra?: { isError?: boolean }): CallToolResult {
  const text = JSON.stringify(payload, null, 2);
  const base = {
    content: [{ type: "text" as const, text }],
    structuredContent: isStructuredContent(payload) ? payload : { result: payload },
  };
  return extra?.isError ? { ...base, isError: true } : base;
}

function isStructuredContent(value: unknown): value is { [key: string]: unknown } {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Memoized JSON result helper. */
export async function cachedJsonResult<TArgs, TResult>(
  toolName: string,
  args: TArgs,
  deps: ToolDeps,
  compute: () => Promise<TResult>,
): Promise<CallToolResult> {
  const key = buildCacheKey(toolName, args);
  const ttl = deps.cacheTtlSeconds ?? DEFAULT_TOOL_TTL_SECONDS;
  const value = await memoizeJson(deps.cache, key, ttl, compute);
  return jsonResult(value);
}
