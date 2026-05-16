import { z } from "zod";
import type { ToolDefinition } from "./types.js";
import { cachedJsonResult } from "./util.js";

const inputSchema = {
  fragment: z.string().min(1).describe("Substring to match against file paths."),
  limit: z.number().int().positive().max(200).default(50),
};

export const findFileTool: ToolDefinition<typeof inputSchema> = {
  name: "find_file",
  config: {
    title: "Find File",
    description: "Locate files in the indexed repo by a substring of their path.",
    inputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  handler: async ({ fragment, limit }, deps) =>
    cachedJsonResult("find_file", { fragment, limit }, deps, async () => {
      const rows = await deps.graph.query(
        `MATCH (f:Symbol)
         WHERE f.kind = 'File' AND lower(f.path) CONTAINS lower($q)
         RETURN f.id AS id, f.path AS path, f.name AS name
         ORDER BY f.path LIMIT $limit`,
        { q: fragment, limit },
      );
      return { fragment, count: rows.length, matches: rows };
    }),
};
