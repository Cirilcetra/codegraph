import type { GraphEdge, GraphNode } from "@codegraph/shared";

export interface DocLinkerInput {
  /** All Document nodes produced by the markdown extractor. */
  documentNodes: GraphNode[];
  /** Map from Document node id → raw code reference strings (symbol names / paths). */
  codeRefs: Map<string, string[]>;
  /** All non-Document symbol nodes to match against. */
  codeNodes: GraphNode[];
}

/**
 * Second-pass linker that creates `DOCUMENTS` edges from Document nodes to the
 * code symbols they reference.
 *
 * Strategy (in priority order for each ref string):
 *  1. Exact relative-path match against File nodes (e.g. `src/auth/session.ts`)
 *  2. Exact name match — if exactly one symbol has that name, link to it
 *  3. Moderate-ambiguity name match — if 2-5 symbols share the name, link all
 *     (the doc likely documents the concept broadly)
 *  4. Skip if >5 matches (too noisy, e.g. common names like `handler`)
 */
export function linkDocuments(input: DocLinkerInput): GraphEdge[] {
  const { codeRefs, codeNodes } = input;

  // Build lookup indices
  const byName = new Map<string, GraphNode[]>();
  const byPath = new Map<string, GraphNode>();

  for (const node of codeNodes) {
    if (node.kind === "Document" || node.kind === "Feature") continue;

    if (!byName.has(node.name)) byName.set(node.name, []);
    byName.get(node.name)!.push(node);

    if (node.kind === "File") {
      byPath.set(node.path, node);
      // Also index by filename alone so `session.ts` resolves even without the full path
      const fileName = node.path.split("/").pop();
      if (fileName) {
        if (!byName.has(fileName)) byName.set(fileName, []);
        byName.get(fileName)!.push(node);
      }
    }
  }

  const edges: GraphEdge[] = [];

  for (const [docId, refs] of codeRefs.entries()) {
    const seen = new Set<string>();

    for (const ref of refs) {
      // 1. Exact path match
      const fileNode = byPath.get(ref);
      if (fileNode && !seen.has(fileNode.id)) {
        seen.add(fileNode.id);
        edges.push({ kind: "DOCUMENTS", fromId: docId, toId: fileNode.id });
        continue;
      }

      // 2-3. Name match
      const matches = byName.get(ref) ?? [];
      if (matches.length === 0 || matches.length > 5) continue;

      for (const match of matches) {
        if (!seen.has(match.id)) {
          seen.add(match.id);
          edges.push({ kind: "DOCUMENTS", fromId: docId, toId: match.id });
        }
      }
    }
  }

  return edges;
}
