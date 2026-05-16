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

// ---------------------------------------------------------------------------
// Budgeted results — progressive disclosure
// ---------------------------------------------------------------------------

export interface BudgetedOptions {
  /**
   * Maximum number of items to include in the top results.
   * Items beyond this are hidden and accessible via `codegraph_expand`.
   * Defaults to 10.
   */
  maxItems?: number;
  /**
   * Field name to sort items by (descending) before truncation. Ranking by `fanIn`
   * ensures the most-connected / highest-impact items appear first. Optional.
   */
  sortBy?: string;
}

/**
 * Wrap a list-shaped result so the frontier model sees the most important items first
 * and receives a continuation token if there are more. This reduces the token budget
 * the client model needs to process the response.
 *
 * The full list is stored in the tool-result cache keyed by the continuation token, so
 * `codegraph_expand` can page through it without re-querying the graph.
 */
export async function budgetedJsonResult<TItem extends Record<string, unknown>>(
  toolName: string,
  args: unknown,
  items: TItem[],
  deps: ToolDeps,
  opts: BudgetedOptions = {},
): Promise<CallToolResult> {
  const maxItems = opts.maxItems ?? 10;

  // Sort by the requested field descending (highest fanIn first = most important)
  const sorted =
    opts.sortBy
      ? [...items].sort((a, b) => {
          const av = Number(a[opts.sortBy as string] ?? 0);
          const bv = Number(b[opts.sortBy as string] ?? 0);
          return bv - av;
        })
      : items;

  const topResults = sorted.slice(0, maxItems);
  const hidden = sorted.length - topResults.length;

  // Store the full list under a stable continuation key so expand can retrieve it.
  let continuationToken: string | null = null;
  if (hidden > 0) {
    continuationToken = buildCacheKey(`${toolName}:full`, args);
    const ttl = deps.cacheTtlSeconds ?? DEFAULT_TOOL_TTL_SECONDS;
    await deps.cache.set(continuationToken, JSON.stringify(sorted), ttl);
  }

  const payload = {
    topResults,
    truncated:
      hidden > 0
        ? { hidden, continuationToken }
        : null,
  };

  return jsonResult(payload);
}
