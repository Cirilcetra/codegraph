import { z } from "zod";
import type { ToolDefinition } from "./types.js";
import { jsonResult } from "./util.js";

const inputSchema = {
  repoId: z.string().min(1).describe("Repository ID to scope the query."),
  hours: z
    .number()
    .int()
    .positive()
    .max(720)
    .default(24)
    .describe("Look-back window in hours."),
  limit: z.number().int().positive().max(100).default(20),
};

export const recentChangesTool: ToolDefinition<typeof inputSchema> = {
  name: "recent_changes",
  config: {
    title: "Recent Changes",
    description:
      "Returns files modified within the last N hours, ordered by commit recency. Requires git history to have been ingested with `codegraph history ingest`.",
    inputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  handler: async ({ repoId, hours, limit }, deps) => {
    // committedAt is stored as unix epoch seconds
    const cutoff = Math.floor(Date.now() / 1000) - hours * 3600;

    const rows = await deps.graph.query<{
      path: string;
      sha: string;
      authorEmail: string;
      committedAt: number;
    }>(
      `MATCH (f:Symbol {kind: 'File'})
         WHERE f.repoId = $repoId
         MATCH (f)-[:MODIFIED_IN]->(c:Symbol {kind: 'Commit'})
         WHERE c.committedAt >= $cutoff
         RETURN DISTINCT f.path AS path,
                c.sha AS sha,
                c.authorEmail AS authorEmail,
                c.committedAt AS committedAt
         ORDER BY committedAt DESC
         LIMIT $limit`,
      { repoId, cutoff, limit },
    );

    return jsonResult({
      repoId,
      hours,
      count: rows.length,
      changes: rows.map((r) => ({
        path: r.path,
        sha: typeof r.sha === "string" ? r.sha.slice(0, 8) : r.sha,
        author: r.authorEmail,
        committedAt: r.committedAt,
      })),
    });
  },
};
