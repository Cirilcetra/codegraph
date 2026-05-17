/**
 * extract_module — move one or more symbols to a new file, updating all imports.
 *
 * Returns a structured list of changes: which symbols to move, which files
 * need their imports updated, and whether any circular imports would be
 * introduced. No LLM in the loop — uses IMPORTS/EXPORTS/CALLS edges only.
 */

import { z } from "zod";
import type { ToolDeps } from "../types.js";
import type { ToolDefinition } from "./types.js";
import { jsonResult } from "./util.js";

const inputSchema = {
  symbols: z
    .array(z.string().min(1))
    .min(1)
    .max(20)
    .describe("Names of symbols to move to the new file."),
  sourcePath: z
    .string()
    .optional()
    .describe("Current file path containing the symbols (helps disambiguate)."),
  targetFile: z
    .string()
    .min(1)
    .describe("Relative path for the new file (e.g. src/lib/auth/token.ts)."),
};

interface ImportUpdate {
  file: string;
  oldImport: string;
  newImport: string;
  affectedSymbols: string[];
}

interface CircularWarning {
  file: string;
  reason: string;
}

export const extractModuleTool: ToolDefinition<typeof inputSchema> = {
  name: "extract_module",
  config: {
    title: "Extract Module",
    description:
      "Deterministic module extraction: identifies which symbols can be moved to a new file, which imports need updating, and whether any circular dependencies would be created. Returns a structured change plan. No LLM in the loop.",
    inputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  handler: async ({ symbols, sourcePath, targetFile }, deps: ToolDeps) => {
    const symbolDetails: Array<{
      name: string;
      id: string;
      path: string;
      kind: string;
      isExported: boolean;
      lineStart: number;
    }> = [];

    // 1. Resolve all requested symbols in the graph
    for (const sym of symbols) {
      const where = sourcePath
        ? "WHERE s.name = $name AND s.path = $srcPath"
        : "WHERE s.name = $name";
      const rows = await deps.graph.query<{
        id: string;
        path: string;
        kind: string;
        isExported: boolean;
        lineStart: number;
      }>(
        `MATCH (s:Symbol) ${where}
         RETURN s.id AS id, s.path AS path, s.kind AS kind,
                s.isExported AS isExported, s.lineStart AS lineStart
         ORDER BY s.lineStart LIMIT 1`,
        { name: sym, srcPath: sourcePath ?? null },
      );

      if (rows.length > 0) {
        symbolDetails.push({ name: sym, ...rows[0]! });
      }
    }

    const notFound = symbols.filter((s) => !symbolDetails.find((d) => d.name === s));
    const sourceFiles = [...new Set(symbolDetails.map((s) => s.path))];

    // 2. Find all files that import the symbols being moved
    const importUpdates: ImportUpdate[] = [];
    const circularWarnings: CircularWarning[] = [];

    for (const src of sourceFiles) {
      // Files that import anything from this source file
      const importers = await deps.graph.query<{
        importerPath: string;
      }>(
        `MATCH (importer:Symbol)-[:IMPORTS]->(target:Symbol)
         WHERE target.path = $srcPath AND importer.path <> $srcPath
         RETURN DISTINCT importer.path AS importerPath
         ORDER BY importer.path`,
        { srcPath: src },
      );

      // For each importer, check which of the moved symbols it uses
      for (const imp of importers) {
        const usedSymbols = await deps.graph.query<{ name: string }>(
          `MATCH (importer:Symbol {path: $impPath})-[:CALLS|IMPORTS]->(s:Symbol)
           WHERE s.path = $srcPath AND s.name IN $names
           RETURN DISTINCT s.name AS name`,
          { impPath: imp.importerPath, srcPath: src, names: symbols },
        );

        if (usedSymbols.length > 0) {
          // Check for potential circular import
          const circCheck = await deps.graph.query<{ count: number }>(
            `MATCH (f:Symbol)-[:IMPORTS]->(target:Symbol)
             WHERE f.path CONTAINS $targetFile AND target.path = $impPath
             RETURN count(f) AS count`,
            { targetFile, impPath: imp.importerPath },
          );

          if ((circCheck[0]?.count ?? 0) > 0) {
            circularWarnings.push({
              file: imp.importerPath,
              reason: `${imp.importerPath} imports from ${targetFile} which would import back from ${imp.importerPath}`,
            });
          }

          importUpdates.push({
            file: imp.importerPath,
            oldImport: src,
            newImport: targetFile,
            affectedSymbols: usedSymbols.map((u) => u.name),
          });
        }
      }
    }

    // 3. Dependencies of the moved symbols that stay in the original file
    const internalDeps: Array<{ symbol: string; dependsOn: string; dependsOnPath: string }> = [];
    for (const sym of symbolDetails) {
      const deps2 = await deps.graph.query<{ depName: string; depPath: string }>(
        `MATCH (s:Symbol {id: $id})-[:CALLS|IMPORTS]->(dep:Symbol)
         WHERE dep.path = $srcPath AND NOT dep.name IN $movingNames
         RETURN DISTINCT dep.name AS depName, dep.path AS depPath
         LIMIT 10`,
        { id: sym.id, srcPath: sym.path, movingNames: symbols },
      );
      for (const d of deps2) {
        internalDeps.push({ symbol: sym.name, dependsOn: d.depName, dependsOnPath: d.depPath });
      }
    }

    return jsonResult({
      targetFile,
      symbolsToMove: symbolDetails.map((s) => ({
        name: s.name,
        kind: s.kind,
        currentFile: s.path,
        line: s.lineStart,
        isExported: s.isExported,
      })),
      notFound,
      importUpdates,
      circularWarnings,
      internalDependencies:
        internalDeps.length > 0
          ? {
              note: "These symbols remain in the source file but are used by the moved symbols — you may need to import them in the new file.",
              items: internalDeps,
            }
          : null,
      changeCount: symbolDetails.length + importUpdates.length,
      note: `Review circularWarnings before applying. Run \`codegraph index <path>\` after applying to update the graph.`,
    });
  },
};
