import { z } from "zod";
import type { ToolDefinition } from "./types.js";
import { cachedJsonResult } from "./util.js";

const inputSchema = {
  symbol: z.string().min(1).describe("Symbol name to compute the blast radius for."),
  path: z.string().optional().describe("Optional file path to disambiguate the symbol."),
  depth: z.number().int().positive().max(6).default(4),
  sampleSize: z.number().int().positive().max(50).default(10),
};

export const blastRadiusTool: ToolDefinition<typeof inputSchema> = {
  name: "blast_radius",
  config: {
    title: "Blast Radius",
    description:
      "Reverse-BFS over CALLS, IMPORTS, and RENDERS edges to count the total number of upstream dependents, plus a small sample to give the agent context.",
    inputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  handler: async ({ symbol, path, depth, sampleSize }, deps) =>
    cachedJsonResult("blast_radius", { symbol, path, depth, sampleSize }, deps, async () => {
      const where = path
        ? "WHERE target.name = $symbol AND target.path = $path"
        : "WHERE target.name = $symbol";
      const [stats] = await deps.graph.query<{ total: number }>(
        `MATCH (target:Symbol) ${where}
           WITH target
           MATCH (dependent:Symbol)-[:CALLS|IMPORTS|RENDERS*1..${depth}]->(target)
           RETURN count(DISTINCT dependent) AS total`,
        { symbol, path: path ?? null },
      );
      const sample = await deps.graph.query(
        `MATCH (target:Symbol) ${where}
           WITH target
           MATCH p = (dependent:Symbol)-[:CALLS|IMPORTS|RENDERS*1..${depth}]->(target)
           WITH DISTINCT dependent, min(length(p)) AS distance
           RETURN dependent.id AS id, dependent.name AS name, dependent.kind AS kind,
                  dependent.path AS path, distance
           ORDER BY distance ASC, dependent.path ASC LIMIT $sampleSize`,
        { symbol, path: path ?? null, sampleSize },
      );
      return {
        symbol,
        path: path ?? null,
        depth,
        totalDependents: stats?.total ?? 0,
        sample,
      };
    }),
};
