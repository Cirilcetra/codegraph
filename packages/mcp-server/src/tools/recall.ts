import { z } from "zod";
import type { ToolDefinition } from "./types.js";
import { jsonResult } from "./util.js";

const inputSchema = {
  symbol: z.string().min(1).describe("Symbol name to recall memories for."),
  repoId: z.string().optional().describe("Repository ID. Omit to search across all repos."),
  limit: z.number().int().positive().max(20).default(5),
};

export const recallTool: ToolDefinition<typeof inputSchema> = {
  name: "recall",
  config: {
    title: "Recall",
    description:
      "Returns Memory nodes linked to a symbol via ABOUT edges, sorted by recency and kind weight (decisions > gotchas > context). Provides distilled team knowledge about a specific function or class.",
    inputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  handler: async ({ symbol, repoId, limit }, deps) => {
    const repoFilter = repoId ? "AND s.repoId = $repoId" : "";

    const rows = await deps.graph.query<{
      memId: string;
      title: string;
      memoryKind: string;
      content: string;
      source: string;
      createdAt: string;
    }>(
      `MATCH (s:Symbol)
         WHERE s.name = $symbol ${repoFilter}
         MATCH (m:Symbol {kind: 'Memory'})-[:ABOUT]->(s)
         WHERE m.supersededBy = ''
         RETURN m.id AS memId, m.name AS title, m.memoryKind AS memoryKind,
                m.content AS content, m.source AS source, m.createdAt AS createdAt
         ORDER BY
           CASE m.memoryKind WHEN 'decision' THEN 0 WHEN 'gotcha' THEN 1 ELSE 2 END ASC,
           m.createdAt DESC
         LIMIT $limit`,
      { symbol, repoId: repoId ?? null, limit },
    );

    return jsonResult({
      symbol,
      count: rows.length,
      memories: rows.map((r) => ({
        title: r.title,
        kind: r.memoryKind,
        content: r.content,
        source: r.source,
        createdAt: r.createdAt,
      })),
    });
  },
};
