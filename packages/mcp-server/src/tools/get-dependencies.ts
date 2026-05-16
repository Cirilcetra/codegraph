import { z } from "zod";
import type { ToolDefinition } from "./types.js";
import { cachedJsonResult } from "./util.js";

const inputSchema = {
  path: z.string().min(1).describe("Repo-relative file path."),
  depth: z.number().int().positive().max(8).default(4),
  limit: z.number().int().positive().max(500).default(200),
};

export const getDependenciesTool: ToolDefinition<typeof inputSchema> = {
  name: "get_dependencies",
  config: {
    title: "Get Dependencies",
    description:
      "Forward-BFS over IMPORTS edges, returning every file transitively imported by the given path, with depth.",
    inputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  handler: async ({ path, depth, limit }, deps) =>
    cachedJsonResult("get_dependencies", { path, depth, limit }, deps, async () => {
      const rows = await deps.graph.query(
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
      return { path, depth, count: rows.length, dependencies: rows };
    }),
};
