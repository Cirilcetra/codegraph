import { z } from "zod";
import type { ToolDefinition } from "./types.js";
import { jsonResult } from "./util.js";

const inputSchema = {
  limit: z
    .number()
    .int()
    .positive()
    .max(100)
    .default(20)
    .describe("Max features to return, ordered by member count descending."),
};

export const listFeaturesTool: ToolDefinition<typeof inputSchema> = {
  name: "list_features",
  config: {
    title: "List Feature Clusters",
    description:
      "Return all named feature clusters created by the Louvain community-detection pass. " +
      "Each entry includes the feature name, its one-sentence purpose, and the count of " +
      "member symbols. Use describe_feature(name) to drill into a specific cluster.",
    inputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  handler: async ({ limit }, deps) => {
    const featureRows = await deps.graph.query<{
      name: string;
      purpose: string;
      centroidPath: string;
    }>(
      `MATCH (f:Symbol {kind: "Feature"})
       RETURN f.name AS name, f.featurePurpose AS purpose, f.path AS centroidPath
       ORDER BY f.name
       LIMIT $limit`,
      { limit },
    );

    if (featureRows.length === 0) {
      return jsonResult({
        found: false,
        message:
          "No feature clusters found. Run `codegraph features build <path>` or re-index " +
          "with `--with-features` to build them.",
        features: [],
      });
    }

    // Fetch member counts in a single query
    const countRows = await deps.graph.query<{ featureName: string; memberCount: number }>(
      `MATCH (sym:Symbol)-[:BELONGS_TO_FEATURE]->(f:Symbol {kind: "Feature"})
       WHERE sym.kind <> 'Feature' AND sym.kind <> 'Document'
       RETURN f.name AS featureName, count(sym) AS memberCount
       ORDER BY memberCount DESC`,
      {},
    );

    const countMap = new Map<string, number>(
      countRows.map((r) => [r.featureName, Number(r.memberCount)]),
    );

    const features = featureRows
      .map((f) => ({
        name: f.name,
        purpose: f.purpose,
        memberCount: countMap.get(f.name) ?? 0,
        centroidPath: f.centroidPath,
      }))
      .sort((a, b) => b.memberCount - a.memberCount);

    return jsonResult({
      found: true,
      total: features.length,
      features,
    });
  },
};
