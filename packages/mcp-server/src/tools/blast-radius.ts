import { z } from "zod";
import type { ToolDefinition } from "./types.js";
import { budgetedJsonResult, jsonResult } from "./util.js";

const inputSchema = {
  symbol: z.string().min(1).describe("Symbol name to compute the blast radius for."),
  path: z.string().optional().describe("Optional file path to disambiguate the symbol."),
  depth: z.number().int().positive().max(6).default(4),
  maxItems: z
    .number()
    .int()
    .positive()
    .max(100)
    .default(10)
    .describe("Max dependents in the immediate response. Use codegraph_expand for the rest."),
  includeIds: z
    .boolean()
    .default(false)
    .describe("Include internal graph node IDs in the response."),
};

export const blastRadiusTool: ToolDefinition<typeof inputSchema> = {
  name: "blast_radius",
  config: {
    title: "Blast Radius",
    description:
      "Reverse-BFS over CALLS, IMPORTS, and RENDERS edges to count total upstream dependents. Returns a risk-ranked sample; use codegraph_expand for the full list.",
    inputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  handler: async ({ symbol, path, depth, maxItems, includeIds }, deps) => {
    const where = path
      ? "WHERE target.name = $symbol AND target.path = $path"
      : "WHERE target.name = $symbol";

    const statsRows = await deps.graph.query<{ total: number }>(
      `MATCH (target:Symbol) ${where}
         WITH target
         MATCH (dependent:Symbol)-[:CALLS|IMPORTS|RENDERS*1..${depth}]->(target)
         RETURN count(DISTINCT dependent) AS total`,
      { symbol, path: path ?? null },
    );
    const total = Number(statsRows[0]?.total ?? 0);

    const sample = await deps.graph.query<{
      id: string; name: string; kind: string; path: string;
      distance: number; fanIn: number; layer: string; isTest: boolean;
    }>(
      `MATCH (target:Symbol) ${where}
         WITH target
         MATCH p = (dependent:Symbol)-[:CALLS|IMPORTS|RENDERS*1..${depth}]->(target)
         WITH DISTINCT dependent, min(length(p)) AS distance
         RETURN dependent.id AS id, dependent.name AS name, dependent.kind AS kind,
                dependent.path AS path, distance, dependent.fanIn AS fanIn,
                dependent.layer AS layer, dependent.isTest AS isTest
         ORDER BY distance ASC, dependent.fanIn DESC
         LIMIT 200`,
      { symbol, path: path ?? null },
    );

    if (sample.length === 0) {
      return jsonResult({ symbol, path: path ?? null, depth, totalDependents: total, topResults: [], truncated: null });
    }

    const items = includeIds ? sample : sample.map(({ id: _id, ...rest }) => rest);

    const budgeted = await budgetedJsonResult(
      "blast_radius",
      { symbol, path, depth },
      items,
      deps,
      { maxItems, sortBy: "fanIn" },
    );

    // Inject the totalDependents count into the structured response
    const inner = JSON.parse(
      (budgeted.content[0] as { text: string }).text,
    ) as Record<string, unknown>;
    inner.symbol = symbol;
    inner.path = path ?? null;
    inner.depth = depth;
    inner.totalDependents = total;
    const text = JSON.stringify(inner, null, 2);
    return {
      content: [{ type: "text" as const, text }],
      structuredContent: inner,
    };
  },
};
