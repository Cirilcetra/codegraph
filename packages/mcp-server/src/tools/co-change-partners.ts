import { z } from "zod";
import type { ToolDefinition } from "./types.js";
import { jsonResult } from "./util.js";

const inputSchema = {
  path: z.string().min(1).describe("Relative file path to find co-change partners for."),
  repoId: z.string().optional().describe("Repository ID. Omit to search across all repos."),
  limit: z
    .number()
    .int()
    .positive()
    .max(50)
    .default(10)
    .describe("Maximum number of co-change partners to return."),
  minStrength: z
    .number()
    .int()
    .positive()
    .default(3)
    .describe("Minimum number of shared commits to consider a co-change relationship."),
};

export const coChangePartnersTool: ToolDefinition<typeof inputSchema> = {
  name: "co_change_partners",
  config: {
    title: "Co-Change Partners",
    description:
      "Returns files that are commonly modified together with the given file, ranked by co-change strength (number of shared commits). Useful for predicting which files to review when editing a given file.",
    inputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  handler: async ({ path, repoId, limit, minStrength }, deps) => {
    const repoFilter = repoId ? "AND f.repoId = $repoId" : "";

    const rows = await deps.graph.query<{
      partnerPath: string;
      strength: number;
    }>(
      `MATCH (f:Symbol {kind: 'File'})
         WHERE f.path = $path ${repoFilter}
         MATCH (f)-[r:CO_CHANGED_WITH]-(partner:Symbol {kind: 'File'})
         WHERE r.strength >= $minStrength
         RETURN partner.path AS partnerPath, r.strength AS strength
         ORDER BY strength DESC
         LIMIT $limit`,
      { path, repoId: repoId ?? null, limit, minStrength },
    );

    return jsonResult({
      path,
      partners: rows.map((r) => ({
        path: r.partnerPath,
        sharedCommits: r.strength,
      })),
      tip: rows.length > 0
        ? "These files are often changed together — consider reviewing them when editing the target file."
        : "No co-change partners found. Either git history hasn't been ingested or this file changes in isolation.",
    });
  },
};
