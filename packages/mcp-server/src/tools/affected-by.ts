import { z } from "zod";
import type { ToolDefinition } from "./types.js";
import { cachedJsonResult } from "./util.js";

const inputSchema = {
  symbol: z.string().min(1).describe("Symbol name. Use `path` for the file when ambiguous."),
  path: z.string().optional().describe("Optional file path to disambiguate the symbol."),
  depth: z.number().int().positive().max(6).default(3),
  limit: z.number().int().positive().max(500).default(200),
};

export const affectedByTool: ToolDefinition<typeof inputSchema> = {
  name: "affected_by",
  config: {
    title: "Affected By",
    description:
      "Reverse-BFS over CALLS and IMPORTS edges to surface every symbol or file whose behaviour could be affected by changing the given symbol. Depth-limited to keep query bounded.",
    inputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  handler: async ({ symbol, path, depth, limit }, deps) =>
    cachedJsonResult("affected_by", { symbol, path, depth, limit }, deps, async () => {
      const where = path
        ? "WHERE target.name = $symbol AND target.path = $path"
        : "WHERE target.name = $symbol";
      const rows = await deps.graph.query(
        `MATCH (target:Symbol) ${where}
         WITH target
         MATCH path = (affected:Symbol)-[:CALLS|IMPORTS*1..${depth}]->(target)
         WITH DISTINCT affected, min(length(path)) AS distance
         RETURN affected.id AS id, affected.name AS name, affected.kind AS kind,
                affected.path AS path, distance
         ORDER BY distance ASC, affected.path ASC LIMIT $limit`,
        { symbol, path: path ?? null, limit },
      );
      return { symbol, path: path ?? null, depth, count: rows.length, affected: rows };
    }),
};
