import { z } from "zod";
import type { ToolDefinition } from "./types.js";
import { jsonResult } from "./util.js";

const inputSchema = {
  path: z.string().min(1).describe("Relative file path to look up ownership for."),
  repoId: z.string().optional().describe("Repository ID. Omit to search across all repos."),
  topN: z.number().int().positive().max(10).default(3).describe("Number of top authors to return."),
};

export const whoOwnsTool: ToolDefinition<typeof inputSchema> = {
  name: "who_owns",
  config: {
    title: "Who Owns",
    description:
      "Returns the top N authors by commit count for a given file path, based on MODIFIED_IN and AUTHORED_BY edges ingested from git history.",
    inputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  handler: async ({ path, repoId, topN }, deps) => {
    const repoFilter = repoId ? "AND f.repoId = $repoId" : "";
    const rows = await deps.graph.query<{
      email: string;
      commits: number;
      lastSha: string;
    }>(
      `MATCH (f:Symbol {kind: 'File'})
         WHERE f.path = $path ${repoFilter}
         MATCH (f)-[:MODIFIED_IN]->(c:Symbol {kind: 'Commit'})
         MATCH (c)-[:AUTHORED_BY]->(a:Symbol {kind: 'Author'})
         RETURN a.authorEmail AS email,
                count(c) AS commits,
                max(c.sha) AS lastSha
         ORDER BY commits DESC
         LIMIT $topN`,
      { path, repoId: repoId ?? null, topN },
    );

    return jsonResult({
      path,
      owners: rows.map((r) => ({
        email: r.email,
        commits: r.commits,
        lastSha: typeof r.lastSha === "string" ? r.lastSha.slice(0, 8) : r.lastSha,
      })),
    });
  },
};
