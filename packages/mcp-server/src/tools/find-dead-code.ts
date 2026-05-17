/**
 * find_dead_code — symbols with zero incoming edges, not exported, not in test files.
 *
 * A symbol is considered dead when:
 *   - fanIn = 0 (no callers, no importers)
 *   - isExported = false (not part of a public API)
 *   - isTest = false (not a test helper/fixture)
 *   - isGenerated = false (not auto-generated)
 *   - kind is Function, Class, Interface, Variable, or Component
 *     (Files are excluded — empty files are a separate lint concern)
 *
 * Returns results sorted by path + lineStart so the output is stable and easy
 * to diff across re-runs.
 */

import { z } from "zod";
import type { ToolDeps } from "../types.js";
import type { ToolDefinition } from "./types.js";
import { budgetedJsonResult } from "./util.js";

const inputSchema = {
  path: z
    .string()
    .optional()
    .describe(
      "Restrict the search to a specific directory or file prefix (e.g. src/utils or src/lib/auth.ts).",
    ),
  kinds: z
    .array(z.enum(["Function", "Class", "Interface", "Variable", "Component"]))
    .default(["Function", "Class", "Interface", "Variable", "Component"])
    .describe("Symbol kinds to include in the dead-code report."),
  maxItems: z
    .number()
    .int()
    .positive()
    .max(200)
    .default(20)
    .describe("Maximum dead symbols to return in the top results."),
  includeIds: z
    .boolean()
    .default(false)
    .describe("Include internal graph node IDs in the response."),
};

export const findDeadCodeTool: ToolDefinition<typeof inputSchema> = {
  name: "find_dead_code",
  config: {
    title: "Find Dead Code",
    description:
      "Returns unexported symbols with zero incoming calls/imports that are not in test files. These are candidates for deletion. Sorted by file path for stable diffs.",
    inputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  handler: async ({ path, kinds, maxItems, includeIds }, deps: ToolDeps) => {
    const pathClause = path ? "AND s.path STARTS WITH $path" : "";

    const rows = await deps.graph.query<{
      id: string;
      name: string;
      kind: string;
      path: string;
      lineStart: number;
      lineEnd: number;
      fanIn: number;
      signature: string;
      leadingComment: string;
    }>(
      `MATCH (s:Symbol)
       WHERE s.kind IN $kinds
         AND (s.fanIn = 0 OR s.fanIn IS NULL)
         AND s.isExported = false
         AND s.isTest = false
         AND s.isGenerated = false
         ${pathClause}
       RETURN s.id AS id, s.name AS name, s.kind AS kind,
              s.path AS path, s.lineStart AS lineStart, s.lineEnd AS lineEnd,
              s.fanIn AS fanIn, s.signature AS signature, s.leadingComment AS leadingComment
       ORDER BY s.path, s.lineStart`,
      { kinds, path: path ?? null },
    );

    type ResultItem = {
      name: string;
      kind: string;
      path: string;
      line: number;
      lineEnd: number;
      signature: string;
      id?: string;
    };

    const items: ResultItem[] = rows.map((r) => {
      const item: ResultItem = {
        name: r.name,
        kind: r.kind,
        path: r.path,
        line: r.lineStart,
        lineEnd: r.lineEnd,
        signature: r.signature ?? "",
      };
      if (includeIds) item.id = r.id;
      return item;
    });

    return budgetedJsonResult("find_dead_code", { path, kinds }, items, deps, {
      maxItems,
    });
  },
};
