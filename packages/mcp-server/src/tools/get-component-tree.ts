import { z } from "zod";
import type { ToolDefinition } from "./types.js";
import { budgetedJsonResult, jsonResult } from "./util.js";

const inputSchema = {
  name: z.string().min(1).describe("Component name (PascalCase)."),
  depth: z.number().int().positive().max(8).default(4),
  maxItems: z
    .number()
    .int()
    .positive()
    .max(200)
    .default(10)
    .describe("Max children in immediate response. Use codegraph_expand for the rest."),
  includeIds: z
    .boolean()
    .default(false)
    .describe("Include internal graph node IDs in the response."),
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
  handler: async ({ name, depth, maxItems, includeIds }, deps) => {
    const rootRows = await deps.graph.query<{
      rootId: string; rootName: string; rootPath: string; rootKind: string;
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
      return jsonResult({ name, depth, found: false, root: null, children: [], truncated: null });
    }

    const children = await deps.graph.query<{
      id: string; name: string; path: string; kind: string;
      distance: number; fanIn: number;
    }>(
      `MATCH (root:Symbol {id: $rootId})
       OPTIONAL MATCH p = (root)-[:RENDERS*1..${depth}]->(child:Symbol)
       WITH child, min(length(p)) AS distance
       WHERE child IS NOT NULL
       RETURN child.id AS id, child.name AS name, child.kind AS kind,
              child.path AS path, distance, child.fanIn AS fanIn
       ORDER BY distance ASC, child.fanIn DESC, child.name ASC`,
      { rootId: root.rootId },
    );

    const items = includeIds
      ? children
      : children.map(({ id: _id, ...rest }) => rest);

    const budgeted = await budgetedJsonResult(
      "get_component_tree",
      { name, depth },
      items,
      deps,
      { maxItems, sortBy: "fanIn" },
    );

    const inner = JSON.parse(
      (budgeted.content[0] as { text: string }).text,
    ) as Record<string, unknown>;
    inner.name = name;
    inner.depth = depth;
    inner.found = true;
    inner.root = includeIds
      ? { id: root.rootId, name: root.rootName, path: root.rootPath, kind: root.rootKind }
      : { name: root.rootName, path: root.rootPath, kind: root.rootKind };
    inner.totalChildren = children.length;
    const text = JSON.stringify(inner, null, 2);
    return { content: [{ type: "text" as const, text }], structuredContent: inner };
  },
};
