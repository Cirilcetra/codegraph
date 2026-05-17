import { z } from "zod";
import type { ToolDefinition } from "./types.js";
import { budgetedJsonResult, jsonResult } from "./util.js";

const inputSchema = {
  symbol: z.string().min(1).describe("Symbol name to compute the blast radius for."),
  path: z.string().optional().describe("Optional file path to disambiguate the symbol."),
  depth: z.number().int().positive().max(6).default(4),
  maxItems: z
    .number()
    .int()
    .positive()
    .max(100)
    .default(10)
    .describe("Max dependents in the immediate response. Use codegraph_expand for the rest."),
  includeIds: z
    .boolean()
    .default(false)
    .describe("Include internal graph node IDs in the response."),
};

export const blastRadiusTool: ToolDefinition<typeof inputSchema> = {
  name: "blast_radius",
  config: {
    title: "Blast Radius",
    description:
      "Reverse-BFS over CALLS, IMPORTS, and RENDERS edges to count total upstream dependents. Returns a risk-ranked sample; use codegraph_expand for the full list.",
    inputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  handler: async ({ symbol, path, depth, maxItems, includeIds }, deps) => {
    const where = path
      ? "WHERE target.name = $symbol AND target.path = $path"
      : "WHERE target.name = $symbol";

    const statsRows = await deps.graph.query<{ total: number }>(
      `MATCH (target:Symbol) ${where}
         WITH target
         MATCH (dependent:Symbol)-[:CALLS|IMPORTS|RENDERS*1..${depth}]->(target)
         RETURN count(DISTINCT dependent) AS total`,
      { symbol, path: path ?? null },
    );
    const total = Number(statsRows[0]?.total ?? 0);

    const sample = await deps.graph.query<{
      id: string; name: string; kind: string; path: string;
      distance: number; fanIn: number; layer: string; isTest: boolean;
      coveragePct: number; errorCount7d: number; churn90d: number;
    }>(
      `MATCH (target:Symbol) ${where}
         WITH target
         MATCH p = (dependent:Symbol)-[:CALLS|IMPORTS|RENDERS*1..${depth}]->(target)
         WITH DISTINCT dependent, min(length(p)) AS distance
         RETURN dependent.id AS id, dependent.name AS name, dependent.kind AS kind,
                dependent.path AS path, distance, dependent.fanIn AS fanIn,
                dependent.layer AS layer, dependent.isTest AS isTest,
                dependent.coveragePct AS coveragePct,
                dependent.errorCount7d AS errorCount7d,
                dependent.churn90d AS churn90d
         ORDER BY distance ASC, dependent.fanIn DESC
         LIMIT 200`,
      { symbol, path: path ?? null },
    );

    if (sample.length === 0) {
      return jsonResult({ symbol, path: path ?? null, depth, totalDependents: total, topResults: [], truncated: null });
    }

    // Add a health-weighted risk score to each dependent so unhealthy
    // nodes (low coverage + recent errors + high churn) rank higher.
    const withRisk = sample.map((row) => ({
      ...row,
      riskScore: computeHealthRisk(row),
    }));

    const items = includeIds
      ? withRisk
      : withRisk.map(({ id: _id, ...rest }) => rest);

    const budgeted = await budgetedJsonResult(
      "blast_radius",
      { symbol, path, depth },
      items,
      deps,
      { maxItems, sortBy: "fanIn" },
    );

    // Inject the totalDependents count into the structured response
    const inner = JSON.parse(
      (budgeted.content[0] as { text: string }).text,
    ) as Record<string, unknown>;
    inner.symbol = symbol;
    inner.path = path ?? null;
    inner.depth = depth;
    inner.totalDependents = total;
    const text = JSON.stringify(inner, null, 2);
    return {
      content: [{ type: "text" as const, text }],
      structuredContent: inner,
    };
  },
};

/**
 * Composite health risk score for a symbol node.
 * Combines coverage, recent errors, and churn into a 0–100 value.
 * Higher = riskier (prioritise in blast-radius ranking).
 */
function computeHealthRisk(row: {
  coveragePct?: number;
  errorCount7d?: number;
  churn90d?: number;
}): number {
  const coverage = Number(row.coveragePct ?? 100);
  const errors = Number(row.errorCount7d ?? 0);
  const churn = Number(row.churn90d ?? 0);

  // Low coverage contributes up to 40 points; scale 100% coverage = 0 points.
  const coverageRisk = Math.max(0, (100 - coverage) / 100) * 40;
  // Each error in the last 7 days adds up to 40 points (capped).
  const errorRisk = Math.min(errors * 8, 40);
  // High churn (>10 commits in 90 days) adds up to 20 points (capped).
  const churnRisk = Math.min((churn / 10) * 20, 20);

  return Math.round(coverageRisk + errorRisk + churnRisk);
}
