import { z } from "zod";
import type { ToolDefinition } from "./types.js";
import { cachedJsonResult } from "./util.js";

const inputSchema = {
  path: z.string().min(1).describe("Repo-relative file path."),
  symbolLimit: z.number().int().positive().max(500).default(100),
};

export const getFileContextTool: ToolDefinition<typeof inputSchema> = {
  name: "get_file_context",
  config: {
    title: "Get File Context",
    description:
      "Return the file's defined symbols, imported files, exported symbols, and the files that import it.",
    inputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  handler: async ({ path, symbolLimit }, deps) =>
    cachedJsonResult("get_file_context", { path, symbolLimit }, deps, async () => {
      const fileRows = await deps.graph.query(
        `MATCH (f:Symbol)
         WHERE f.kind = 'File' AND f.path = $path
         RETURN f.id AS id, f.path AS path, f.name AS name LIMIT 1`,
        { path },
      );
      if (fileRows.length === 0) {
        return { path, found: false };
      }
      const [defined, imports, exports, importers] = await Promise.all([
        deps.graph.query(
          `MATCH (f:Symbol)-[:DEFINES]->(s:Symbol)
           WHERE f.kind = 'File' AND f.path = $path
           RETURN s.id AS id, s.name AS name, s.kind AS kind, s.lineStart AS line, s.signature AS signature
           ORDER BY s.lineStart LIMIT $limit`,
          { path, limit: symbolLimit },
        ),
        deps.graph.query(
          // Kuzu drops the node variable `t` from scope after `RETURN DISTINCT`, so the
          // ORDER BY references the projection alias instead - using `t.path` here
          // raises a "Variable t is not in scope" binder exception.
          `MATCH (f:Symbol)-[:IMPORTS]->(t:Symbol)
           WHERE f.kind = 'File' AND t.kind = 'File' AND f.path = $path
           RETURN DISTINCT t.path AS path ORDER BY path`,
          { path },
        ),
        deps.graph.query(
          `MATCH (f:Symbol)-[:EXPORTS]->(s:Symbol)
           WHERE f.kind = 'File' AND f.path = $path
           RETURN s.id AS id, s.name AS name, s.kind AS kind, s.lineStart AS line
           ORDER BY s.name`,
          { path },
        ),
        deps.graph.query(
          `MATCH (other:Symbol)-[:IMPORTS]->(f:Symbol)
           WHERE other.kind = 'File' AND f.kind = 'File' AND f.path = $path
           RETURN DISTINCT other.path AS path ORDER BY path`,
          { path },
        ),
      ]);
      return {
        path,
        found: true,
        file: fileRows[0],
        definedSymbols: defined,
        importsFiles: imports,
        exportedSymbols: exports,
        importedBy: importers,
      };
    }),
};
