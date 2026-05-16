import { z } from "zod";
import type { ToolDefinition } from "./types.js";
import { cachedJsonResult } from "./util.js";

const inputSchema = {
  name: z.string().min(1).describe("Component name (PascalCase)."),
  depth: z.number().int().positive().max(8).default(4),
};

export const getComponentTreeTool: ToolDefinition<typeof inputSchema> = {
  name: "get_component_tree",
  config: {
    title: "Get Component Tree",
    description:
      "Recursively walk RENDERS edges from the named component, returning the rendered descendants up to the requested depth.",
    inputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  handler: async ({ name, depth }, deps) =>
    cachedJsonResult("get_component_tree", { name, depth }, deps, async () => {
      // We accept Component OR Function as the root kind: the Phase-1 extractor only
      // tags arrow-function components as `Component`; declared functions returning JSX
      // still land as `Function`, and we don't want the tool to silently fail in that
      // case. The agent gets a `rootKind` field to disambiguate.
      const rootRows = await deps.graph.query<{
        rootId: string;
        rootName: string;
        rootPath: string;
        rootKind: string;
      }>(
        `MATCH (root:Symbol)
         WHERE root.name = $name AND (root.kind = 'Component' OR root.kind = 'Function' OR root.kind = 'Class')
         RETURN root.id AS rootId, root.name AS rootName, root.path AS rootPath, root.kind AS rootKind
         ORDER BY CASE root.kind WHEN 'Component' THEN 0 WHEN 'Function' THEN 1 ELSE 2 END
         LIMIT 1`,
        { name },
      );
      const root = rootRows[0];
      if (!root) {
        return {
          name,
          depth,
          found: false,
          root: null,
          children: [],
        };
      }
      const children = await deps.graph.query<{
        id: string;
        name: string;
        path: string;
        kind: string;
        distance: number;
      }>(
        `MATCH (root:Symbol {id: $rootId})
         OPTIONAL MATCH p = (root)-[:RENDERS*1..${depth}]->(child:Symbol)
         WITH child, min(length(p)) AS distance
         WHERE child IS NOT NULL
         RETURN child.id AS id, child.name AS name, child.kind AS kind,
                child.path AS path, distance
         ORDER BY distance ASC, child.name ASC`,
        { rootId: root.rootId },
      );
      return {
        name,
        depth,
        found: true,
        root: {
          id: root.rootId,
          name: root.rootName,
          path: root.rootPath,
          kind: root.rootKind,
        },
        children,
      };
    }),
};
