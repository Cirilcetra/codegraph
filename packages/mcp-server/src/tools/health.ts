import { z } from "zod";
import type { ToolDefinition } from "./types.js";
import { jsonResult } from "./util.js";

const inputSchema = {
  symbol: z.string().min(1).describe("Symbol name to assess health for."),
  path: z.string().optional().describe("Optional file path to disambiguate the symbol."),
  repoId: z.string().optional().describe("Repository ID. Omit to search across all repos."),
};

export const healthTool: ToolDefinition<typeof inputSchema> = {
  name: "health",
  config: {
    title: "Symbol Health",
    description:
      "Returns a composite health snapshot for a symbol: coverage percentage, error count in the last 7 days, commit churn (90d), hot-path flag, and caller count. Useful for risk-aware refactoring decisions.",
    inputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  handler: async ({ symbol, path, repoId }, deps) => {
    const conditions: string[] = ["s.name = $symbol", "s.kind <> 'File'", "s.kind <> 'Commit'", "s.kind <> 'Author'", "s.kind <> 'Memory'"];
    if (path) conditions.push("s.path = $path");
    if (repoId) conditions.push("s.repoId = $repoId");

    const rows = await deps.graph.query<{
      id: string;
      name: string;
      kind: string;
      filePath: string;
      coveragePct: number;
      errorCount7d: number;
      churn90d: number;
      isHotPath: boolean;
      fanIn: number;
    }>(
      `MATCH (s:Symbol)
         WHERE ${conditions.join(" AND ")}
         RETURN s.id AS id, s.name AS name, s.kind AS kind,
                s.path AS filePath, s.coveragePct AS coveragePct,
                s.errorCount7d AS errorCount7d,
                s.churn90d AS churn90d,
                s.isHotPath AS isHotPath,
                s.fanIn AS fanIn
         LIMIT 5`,
      { symbol, path: path ?? null, repoId: repoId ?? null },
    );

    if (rows.length === 0) {
      return jsonResult({ symbol, path: path ?? null, found: false });
    }

    const results = rows.map((row) => {
      const riskScore = computeRiskScore(row);
      return {
        name: row.name,
        kind: row.kind,
        path: row.filePath,
        coverage: row.coveragePct,
        errors7d: row.errorCount7d,
        churn90d: row.churn90d,
        isHotPath: row.isHotPath,
        callerCount: row.fanIn,
        riskScore,
        riskLevel: riskScore >= 70 ? "high" : riskScore >= 40 ? "medium" : "low",
      };
    });

    return jsonResult({ symbol, results });
  },
};

/**
 * Composite risk score (0–100). Higher = riskier to change.
 * Weights: low coverage (+40 max), recent errors (+30 max), high churn (+20 max), hot-path (+10).
 */
function computeRiskScore(row: {
  coveragePct: number;
  errorCount7d: number;
  churn90d: number;
  isHotPath: boolean;
  fanIn: number;
}): number {
  let score = 0;

  // Low coverage → high risk (max 40 pts)
  const covPct = Math.max(0, Math.min(100, row.coveragePct));
  score += Math.round((1 - covPct / 100) * 40);

  // Recent errors → risk (capped at 30 pts, saturates at 10 errors)
  const errScore = Math.min(row.errorCount7d, 10) * 3;
  score += errScore;

  // High churn → risk (max 20 pts, saturates at 20 commits)
  const churnScore = Math.min(row.churn90d, 20);
  score += churnScore;

  // Hot path → risk (+10 pts)
  if (row.isHotPath) score += 10;

  return Math.min(100, score);
}
