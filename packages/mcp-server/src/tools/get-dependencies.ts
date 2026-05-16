import { z } from "zod";
import type { ToolDefinition } from "./types.js";
import { budgetedJsonResult, jsonResult } from "./util.js";

const inputSchema = {
  path: z.string().min(1).describe("Repo-relative file path."),
  depth: z.number().int().positive().max(8).default(4),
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

export const getDependenciesTool: ToolDefinition<typeof inputSchema> = {
  name: "get_dependencies",
  config: {
    title: "Get Dependencies",
    description:
      "Forward-BFS over IMPORTS edges, returning every file transitively imported by the given path. Nearest dependencies appear first; use codegraph_expand for the full list.",
    inputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  handler: async ({ path, depth, limit, maxItems, includeIds }, deps) => {
    const rows = await deps.graph.query<{ id: string; path: string; distance: number }>(
      `MATCH (root:Symbol)
       WHERE root.kind = 'File' AND root.path = $path
       OPTIONAL MATCH p = (root)-[:IMPORTS*1..${depth}]->(dep:Symbol)
       WHERE dep.kind = 'File'
       WITH DISTINCT dep, min(length(p)) AS distance
       WHERE dep IS NOT NULL
       RETURN dep.id AS id, dep.path AS path, distance
       ORDER BY distance ASC, dep.path ASC LIMIT $limit`,
      { path, limit },
    );

    if (rows.length === 0) {
      return jsonResult({ path, depth, count: 0, topResults: [], truncated: null });
    }

    const items = includeIds ? rows : rows.map(({ id: _id, ...rest }) => rest);

    const budgeted = await budgetedJsonResult(
      "get_dependencies",
      { path, depth },
      items,
      deps,
      { maxItems },
    );

    const inner = JSON.parse(
      (budgeted.content[0] as { text: string }).text,
    ) as Record<string, unknown>;
    inner.path = path;
    inner.depth = depth;
    inner.totalCount = rows.length;
    const text = JSON.stringify(inner, null, 2);
    return { content: [{ type: "text" as const, text }], structuredContent: inner };
  },
};
