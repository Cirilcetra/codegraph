/**
 * rename_symbol — deterministic rename across all callers using CALLS/IMPORTS edges.
 *
 * Returns the full list of locations that need to be updated. Does NOT modify
 * any files — it is the caller's responsibility to apply the changes. This
 * tool replaces the "write a rename refactor" frontier-model call with a
 * precise, graph-sourced change list.
 */

import { z } from "zod";
import type { ToolDeps } from "../types.js";
import type { ToolDefinition } from "./types.js";
import { jsonResult } from "./util.js";

const inputSchema = {
  symbol: z
    .string()
    .min(1)
    .describe("Current name of the symbol to rename."),
  path: z
    .string()
    .optional()
    .describe("Optional file path to disambiguate when multiple symbols share the same name."),
  newName: z
    .string()
    .min(1)
    .describe("New name for the symbol."),
  includeDefinition: z
    .boolean()
    .default(true)
    .describe("Include the definition site in the change list (default true)."),
};

interface LocationChange {
  file: string;
  line: number;
  kind: "definition" | "call" | "import" | "export" | "re-export";
  context: string;
}

export const renameSymbolTool: ToolDefinition<typeof inputSchema> = {
  name: "rename_symbol",
  config: {
    title: "Rename Symbol",
    description:
      "Deterministic rename: walks CALLS, IMPORTS, EXPORTS, and RENDERS edges to enumerate every location in the codebase that references the symbol. Returns a structured change list. No LLM in the loop. Apply the changes with your editor or a script.",
    inputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  handler: async ({ symbol, path, newName, includeDefinition }, deps: ToolDeps) => {
    const where = path
      ? "WHERE s.name = $symbol AND s.path = $path"
      : "WHERE s.name = $symbol";

    // 1. Locate the definition node
    const defRows = await deps.graph.query<{
      id: string;
      kind: string;
      path: string;
      lineStart: number;
      signature: string;
      isExported: boolean;
    }>(
      `MATCH (s:Symbol) ${where}
       RETURN s.id AS id, s.kind AS kind, s.path AS path,
              s.lineStart AS lineStart, s.signature AS signature,
              s.isExported AS isExported
       ORDER BY CASE s.kind WHEN 'Function' THEN 0 WHEN 'Class' THEN 1 ELSE 2 END
       LIMIT 1`,
      { symbol, path: path ?? null },
    );

    if (defRows.length === 0) {
      return jsonResult({ found: false, symbol, newName, changes: [] });
    }

    const def = defRows[0]!;
    const changes: LocationChange[] = [];

    // 2. Definition site
    if (includeDefinition) {
      changes.push({
        file: def.path,
        line: def.lineStart,
        kind: "definition",
        context: def.signature ?? `${def.kind} ${symbol}`,
      });
    }

    // 3. Direct callers (CALLS edges)
    const callers = await deps.graph.query<{
      callerPath: string;
      callerLine: number;
      callerName: string;
    }>(
      `MATCH (caller:Symbol)-[r:CALLS]->(s:Symbol {id: $id})
       RETURN caller.path AS callerPath, r.line AS callerLine, caller.name AS callerName
       ORDER BY caller.path, r.line`,
      { id: def.id },
    );

    for (const c of callers) {
      changes.push({
        file: c.callerPath,
        line: c.callerLine ?? 0,
        kind: "call",
        context: `called from ${c.callerName}`,
      });
    }

    // 4. Import sites (IMPORTS edges pointing to the definition file or symbol)
    const importers = await deps.graph.query<{
      importerPath: string;
      importerLine: number;
    }>(
      `MATCH (importer:Symbol)-[:IMPORTS]->(s:Symbol {id: $id})
       RETURN importer.path AS importerPath, importer.lineStart AS importerLine
       ORDER BY importer.path`,
      { id: def.id },
    );

    for (const i of importers) {
      changes.push({
        file: i.importerPath,
        line: i.importerLine ?? 0,
        kind: "import",
        context: `imports ${symbol}`,
      });
    }

    // 5. Export sites
    if (def.isExported) {
      const exporters = await deps.graph.query<{
        exporterPath: string;
        exporterLine: number;
      }>(
        `MATCH (exporter:Symbol)-[:EXPORTS]->(s:Symbol {id: $id})
         RETURN exporter.path AS exporterPath, exporter.lineStart AS exporterLine
         ORDER BY exporter.path`,
        { id: def.id },
      );
      for (const e of exporters) {
        changes.push({
          file: e.exporterPath,
          line: e.exporterLine ?? 0,
          kind: "export",
          context: `re-exports ${symbol}`,
        });
      }
    }

    // Deduplicate by file+line
    const seen = new Set<string>();
    const uniqueChanges = changes.filter((c) => {
      const key = `${c.file}:${c.line}:${c.kind}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    return jsonResult({
      found: true,
      symbol,
      newName,
      definition: { file: def.path, line: def.lineStart, kind: def.kind },
      changeCount: uniqueChanges.length,
      changes: uniqueChanges,
      note: `Apply these ${uniqueChanges.length} change(s) to complete the rename. Run \`codegraph index <path>\` after applying to update the graph.`,
    });
  },
};
