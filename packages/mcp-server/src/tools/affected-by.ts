import { z } from "zod";
import type { ToolDefinition } from "./types.js";
import { budgetedJsonResult, jsonResult } from "./util.js";

const inputSchema = {
  symbol: z.string().min(1).describe("Symbol name. Use `path` for the file when ambiguous."),
  path: z.string().optional().describe("Optional file path to disambiguate the symbol."),
  depth: z.number().int().positive().max(6).default(3),
  limit: z.number().int().positive().max(500).default(200),
  maxItems: z
    .number()
    .int()
    .positive()
    .max(100)
    .default(10)
    .describe("Max items in the immediate response. Use codegraph_expand for the rest."),
  includeIds: z
    .boolean()
    .default(false)
    .describe("Include internal graph node IDs in the response."),
};

export const affectedByTool: ToolDefinition<typeof inputSchema> = {
  name: "affected_by",
  config: {
    title: "Affected By",
    description:
      "Reverse-BFS over CALLS and IMPORTS edges to surface every symbol or file affected by changing the given symbol. Results are ranked by fanIn; use codegraph_expand for the full list.",
    inputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  handler: async ({ symbol, path, depth, limit, maxItems, includeIds }, deps) => {
    const where = path
      ? "WHERE target.name = $symbol AND target.path = $path"
      : "WHERE target.name = $symbol";
    const rows = await deps.graph.query<{
      id: string; name: string; kind: string; path: string;
      distance: number; fanIn: number; layer: string;
    }>(
      `MATCH (target:Symbol) ${where}
       WITH target
       MATCH path = (affected:Symbol)-[:CALLS|IMPORTS*1..${depth}]->(target)
       WITH DISTINCT affected, min(length(path)) AS distance
       RETURN affected.id AS id, affected.name AS name, affected.kind AS kind,
              affected.path AS path, distance, affected.fanIn AS fanIn,
              affected.layer AS layer
       ORDER BY distance ASC, affected.fanIn DESC LIMIT $limit`,
      { symbol, path: path ?? null, limit },
    );

    if (rows.length === 0) {
      return jsonResult({ symbol, path: path ?? null, depth, count: 0, topResults: [], truncated: null });
    }

    const items = includeIds ? rows : rows.map(({ id: _id, ...rest }) => rest);

    const budgeted = await budgetedJsonResult(
      "affected_by",
      { symbol, path, depth },
      items,
      deps,
      { maxItems, sortBy: "fanIn" },
    );

    const inner = JSON.parse(
      (budgeted.content[0] as { text: string }).text,
    ) as Record<string, unknown>;
    inner.symbol = symbol;
    inner.path = path ?? null;
    inner.depth = depth;
    inner.totalCount = rows.length;
    const text = JSON.stringify(inner, null, 2);
    return { content: [{ type: "text" as const, text }], structuredContent: inner };
  },
};
