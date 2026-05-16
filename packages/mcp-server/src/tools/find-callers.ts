import { z } from "zod";
import type { ToolDefinition } from "./types.js";
import { budgetedJsonResult } from "./util.js";

const inputSchema = {
  name: z.string().min(1).describe("Exact symbol name to find callers of."),
  limit: z.number().int().positive().max(500).default(100),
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

export const findCallersTool: ToolDefinition<typeof inputSchema> = {
  name: "find_callers",
  config: {
    title: "Find Callers",
    description:
      "Return symbols that have a CALLS edge to the named target. Results are ranked by fanIn (most-connected callers first) and truncated to maxItems; use codegraph_expand for the full list.",
    inputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  handler: async ({ name, limit, maxItems, includeIds }, deps) => {
    const rows = await deps.graph.query<{
      id: string; name: string; kind: string; path: string;
      line: number; fanIn: number;
    }>(
      `MATCH (caller:Symbol)-[:CALLS]->(callee:Symbol)
       WHERE callee.name = $name
       RETURN caller.id AS id, caller.name AS name, caller.kind AS kind,
              caller.path AS path, caller.lineStart AS line, caller.fanIn AS fanIn
       ORDER BY caller.fanIn DESC, caller.path LIMIT $limit`,
      { name, limit },
    );

    const items = includeIds ? rows : rows.map(({ id: _id, ...rest }) => rest);

    return budgetedJsonResult("find_callers", { name, limit }, items, deps, {
      maxItems,
      sortBy: "fanIn",
    });
  },
};
