import { z } from "zod";
import type { ToolDefinition } from "./types.js";
import { jsonResult } from "./util.js";

const inputSchema = {
  repoId: z.string().optional().describe("Repository ID. Omit to search across all repos."),
  limit: z.number().int().positive().max(50).default(10),
  kind: z
    .enum(["decision", "gotcha", "context", "all"])
    .default("all")
    .describe("Filter by memory kind. Use 'all' to return every kind."),
};

export const recentDecisionsTool: ToolDefinition<typeof inputSchema> = {
  name: "recent_decisions",
  config: {
    title: "Recent Decisions",
    description:
      "Returns the most recent Memory nodes (decisions, gotchas, context) across the repo, sorted by creation time. Useful for onboarding or resuming a long session.",
    inputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  handler: async ({ repoId, limit, kind }, deps) => {
    const conditions: string[] = ["m.kind = 'Memory'", "m.supersededBy = ''"];
    if (repoId) conditions.push("m.repoId = $repoId");
    if (kind !== "all") conditions.push("m.memoryKind = $kind");

    const rows = await deps.graph.query<{
      title: string;
      memoryKind: string;
      content: string;
      source: string;
      createdAt: string;
      symbolName: string | null;
    }>(
      `MATCH (m:Symbol)
         WHERE ${conditions.join(" AND ")}
         OPTIONAL MATCH (m)-[:ABOUT]->(s:Symbol)
         RETURN m.name AS title, m.memoryKind AS memoryKind,
                m.content AS content, m.source AS source,
                m.createdAt AS createdAt,
                s.name AS symbolName
         ORDER BY m.createdAt DESC
         LIMIT $limit`,
      { repoId: repoId ?? null, kind: kind === "all" ? null : kind, limit },
    );

    return jsonResult({
      repoId: repoId ?? null,
      kind,
      count: rows.length,
      decisions: rows.map((r) => ({
        title: r.title,
        kind: r.memoryKind,
        content: r.content,
        source: r.source,
        createdAt: r.createdAt,
        ...(r.symbolName ? { symbol: r.symbolName } : {}),
      })),
    });
  },
};
