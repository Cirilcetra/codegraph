/**
 * codegraph_expand — retrieve a hidden page from a previously truncated tool response.
 *
 * When a budgeted tool response includes `truncated.continuationToken`, pass that token
 * here to get the full item list. The full list is retrieved from the tool-result cache,
 * so no graph re-query is needed.
 */

import { z } from "zod";
import type { ToolDefinition } from "./types.js";
import { jsonResult } from "./util.js";

const inputSchema = {
  continuationToken: z
    .string()
    .min(1)
    .describe(
      "The `truncated.continuationToken` value from a previous budgeted tool response.",
    ),
  offset: z
    .number()
    .int()
    .nonnegative()
    .default(0)
    .describe("Item offset for paging through the full list."),
  limit: z
    .number()
    .int()
    .positive()
    .max(200)
    .default(50)
    .describe("Number of items to return from the full list, starting at offset."),
};

export const codegraphExpandTool: ToolDefinition<typeof inputSchema> = {
  name: "codegraph_expand",
  config: {
    title: "Expand Truncated Results",
    description:
      "Page through the full results of a previously truncated codegraph tool call. Pass the `continuationToken` from the `truncated` field of a budgeted response.",
    inputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  handler: async ({ continuationToken, offset, limit }, deps) => {
    const cached = await deps.cache.get(continuationToken);
    if (!cached) {
      return jsonResult(
        {
          error:
            "Continuation token not found or expired. Re-run the original tool call to get a fresh token.",
          continuationToken,
        },
        { isError: true },
      );
    }

    let allItems: unknown[];
    try {
      allItems = JSON.parse(cached) as unknown[];
    } catch {
      return jsonResult(
        { error: "Failed to parse cached result.", continuationToken },
        { isError: true },
      );
    }

    const page = allItems.slice(offset, offset + limit);
    const remaining = allItems.length - offset - page.length;

    return jsonResult({
      offset,
      limit,
      pageCount: page.length,
      totalCount: allItems.length,
      remaining,
      items: page,
      nextOffset: remaining > 0 ? offset + page.length : null,
    });
  },
};
