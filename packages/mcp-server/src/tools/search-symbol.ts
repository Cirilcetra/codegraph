import { z } from "zod";
import type { ToolDefinition } from "./types.js";
import { cachedJsonResult } from "./util.js";

const inputSchema = {
  query: z.string().min(1).describe("Substring to match against symbol names (case-insensitive)."),
  kind: z
    .enum(["File", "Function", "Class", "Interface", "Component", "Route", "Variable"])
    .optional()
    .describe("Optional filter by node kind."),
  limit: z.number().int().positive().max(200).default(25),
};

export const searchSymbolTool: ToolDefinition<typeof inputSchema> = {
  name: "search_symbol",
  config: {
    title: "Search Symbol",
    description:
      "Find functions, classes, components, routes, or variables by case-insensitive substring match on the symbol name.",
    inputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  handler: async ({ query, kind, limit }, deps) =>
    cachedJsonResult("search_symbol", { query, kind, limit }, deps, async () => {
      // Kuzu stores all symbols under a single `:Symbol` table with a `kind` discriminator
      // column, so the kind filter is a `WHERE s.kind = $kind` rather than a label.
      const cypher = kind
        ? `MATCH (s:Symbol)
           WHERE s.kind = $kind AND lower(s.name) CONTAINS lower($q)
           RETURN s.id AS id, s.name AS name, s.kind AS kind, s.path AS path,
                  s.lineStart AS line, s.signature AS signature
           ORDER BY s.name LIMIT $limit`
        : `MATCH (s:Symbol)
           WHERE s.name IS NOT NULL AND lower(s.name) CONTAINS lower($q)
           RETURN s.id AS id, s.name AS name, s.kind AS kind, s.path AS path,
                  s.lineStart AS line, s.signature AS signature
           ORDER BY s.name LIMIT $limit`;
      const rows = await deps.graph.query(cypher, { q: query, limit, kind: kind ?? null });
      return { query, kind: kind ?? null, count: rows.length, matches: rows };
    }),
};
