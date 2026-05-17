import { z } from "zod";
import type { ToolDefinition } from "./types.js";
import { jsonResult } from "./util.js";

const inputSchema = {
  name: z
    .string()
    .min(1)
    .describe(
      "Feature name to describe (as returned by list_features, e.g. 'authentication_flow').",
    ),
  maxMembers: z
    .number()
    .int()
    .positive()
    .max(50)
    .default(15)
    .describe("Max member symbols to include in the response."),
};

export const describeFeatureTool: ToolDefinition<typeof inputSchema> = {
  name: "describe_feature",
  config: {
    title: "Describe Feature Cluster",
    description:
      "Return the purpose, entry points (highest-fanIn symbols), and member symbols " +
      "for a named feature cluster built by the Louvain community-detection pass. " +
      "Use this to understand the scope of a feature before making changes.",
    inputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  handler: async ({ name, maxMembers }, deps) => {
    // Resolve the Feature node
    const featureRows = await deps.graph.query<{
      id: string;
      purpose: string;
      centroidNodeId: string;
      path: string;
    }>(
      `MATCH (f:Symbol {kind: "Feature"})
       WHERE f.name = $name
       RETURN f.id AS id, f.featurePurpose AS purpose,
              f.centroidNodeId AS centroidNodeId, f.path AS path
       LIMIT 1`,
      { name },
    );

    if (featureRows.length === 0) {
      return jsonResult({
        name,
        found: false,
        message: `No feature named "${name}" found. Run list_features to see available features.`,
      });
    }

    const feature = featureRows[0]!;

    // Fetch member symbols ordered by fanIn descending
    const memberRows = await deps.graph.query<{
      id: string;
      memberName: string;
      kind: string;
      path: string;
      fanIn: number;
      fanOut: number;
      layer: string;
      isTest: boolean;
    }>(
      `MATCH (sym:Symbol)-[:BELONGS_TO_FEATURE]->(f:Symbol {kind: "Feature"})
       WHERE f.name = $name AND sym.kind <> 'Feature' AND sym.kind <> 'Document'
       RETURN sym.id AS id, sym.name AS memberName, sym.kind AS kind,
              sym.path AS path, sym.fanIn AS fanIn, sym.fanOut AS fanOut,
              sym.layer AS layer, sym.isTest AS isTest
       ORDER BY sym.fanIn DESC
       LIMIT $maxMembers`,
      { name, maxMembers },
    );

    // Entry points = top 5 by fanIn (most referenced / most central)
    const entryPoints = memberRows
      .filter((m) => !m.isTest)
      .slice(0, 5)
      .map((m) => ({ name: m.memberName, kind: m.kind, path: m.path, fanIn: m.fanIn }));

    const members = memberRows.map((m) => ({
      name: m.memberName,
      kind: m.kind,
      path: m.path,
      fanIn: m.fanIn,
      isTest: m.isTest,
    }));

    // Fetch any documentation linked to the feature's member symbols
    const docRows = await deps.graph.query<{
      docPath: string;
      heading: string;
    }>(
      `MATCH (doc:Symbol {kind: "Document"})-[:DOCUMENTS]->(sym:Symbol)-[:BELONGS_TO_FEATURE]->(f:Symbol {kind: "Feature"})
       WHERE f.name = $name
       RETURN DISTINCT doc.path AS docPath, doc.headingPath AS heading
       LIMIT 5`,
      { name },
    );

    return jsonResult({
      name,
      found: true,
      purpose: feature.purpose,
      centroidPath: feature.path,
      totalMembers: memberRows.length,
      entryPoints,
      members,
      relatedDocs: docRows.map((d) => ({ file: d.docPath, heading: d.heading })),
    });
  },
};
