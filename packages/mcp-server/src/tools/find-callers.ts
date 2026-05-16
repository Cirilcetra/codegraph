import { z } from "zod";
import type { ToolDefinition } from "./types.js";
import { cachedJsonResult } from "./util.js";

const inputSchema = {
  name: z.string().min(1).describe("Exact symbol name to find callers of."),
  limit: z.number().int().positive().max(500).default(100),
};

export const findCallersTool: ToolDefinition<typeof inputSchema> = {
  name: "find_callers",
  config: {
    title: "Find Callers",
    description:
      "Return symbols that have a CALLS edge to the named target. Uses Phase-1 heuristic edges (identifier-position match).",
    inputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  handler: async ({ name, limit }, deps) =>
    cachedJsonResult("find_callers", { name, limit }, deps, async () => {
      const rows = await deps.graph.query(
        `MATCH (caller:Symbol)-[:CALLS]->(callee:Symbol)
         WHERE callee.name = $name
         RETURN caller.id AS id, caller.name AS name, caller.kind AS kind,
                caller.path AS path, caller.lineStart AS line
         ORDER BY caller.path, caller.lineStart LIMIT $limit`,
        { name, limit },
      );
      return { name, count: rows.length, callers: rows };
    }),
};
