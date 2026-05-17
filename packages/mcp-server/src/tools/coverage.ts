import { z } from "zod";
import type { ToolDefinition } from "./types.js";
import { jsonResult } from "./util.js";

const inputSchema = {
  symbol: z.string().min(1).describe("Symbol name to look up coverage for."),
  path: z.string().optional().describe("Optional file path to disambiguate the symbol."),
  repoId: z.string().optional().describe("Repository ID. Omit to search across all repos."),
};

export const coverageTool: ToolDefinition<typeof inputSchema> = {
  name: "coverage",
  config: {
    title: "Coverage",
    description:
      "Returns the line coverage percentage for a symbol and the test files that cover it via COVERED_BY edges. Requires coverage data to be ingested with `codegraph coverage ingest`.",
    inputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  handler: async ({ symbol, path, repoId }, deps) => {
    const conditions: string[] = ["s.name = $symbol", "s.kind <> 'File'"];
    if (path) conditions.push("s.path = $path");
    if (repoId) conditions.push("s.repoId = $repoId");

    const rows = await deps.graph.query<{
      id: string;
      name: string;
      kind: string;
      filePath: string;
      coveragePct: number;
    }>(
      `MATCH (s:Symbol)
         WHERE ${conditions.join(" AND ")}
         RETURN s.id AS id, s.name AS name, s.kind AS kind,
                s.path AS filePath, s.coveragePct AS coveragePct
         LIMIT 10`,
      { symbol, path: path ?? null, repoId: repoId ?? null },
    );

    if (rows.length === 0) {
      return jsonResult({ symbol, path: path ?? null, found: false });
    }

    // For each match, fetch covered-by test files
    const results = await Promise.all(
      rows.map(async (row) => {
        const covRows = await deps.graph.query<{ testPath: string }>(
          `MATCH (s:Symbol {id: $id})-[:COVERED_BY]->(t:Symbol {kind: 'File'})
             RETURN t.path AS testPath`,
          { id: row.id },
        );
        return {
          name: row.name,
          kind: row.kind,
          path: row.filePath,
          coveragePct: row.coveragePct,
          coveredBy: covRows.map((r) => r.testPath),
        };
      }),
    );

    return jsonResult({ symbol, results });
  },
};
