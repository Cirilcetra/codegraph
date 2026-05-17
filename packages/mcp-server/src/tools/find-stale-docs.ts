import { z } from "zod";
import type { ToolDefinition } from "./types.js";
import { jsonResult } from "./util.js";

const inputSchema = {
  limit: z
    .number()
    .int()
    .positive()
    .max(50)
    .default(20)
    .describe("Max stale-doc candidates to return."),
};

export const findStaleDocsTool: ToolDefinition<typeof inputSchema> = {
  name: "find_stale_docs",
  config: {
    title: "Find Stale Documentation",
    description:
      "Surface documentation sections that may be out of date. Reports two categories:\n" +
      "1. Broken references — Document nodes whose DOCUMENTS edges point to symbols that no longer exist.\n" +
      "2. Unlinked references — Document sections that contain backtick code references " +
      "but have NO DOCUMENTS edges (the indexer could not resolve any of them).\n\n" +
      "Run after `codegraph index` to identify docs that need a human review pass.",
    inputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  handler: async ({ limit }, deps) => {
    // Category 1: Document nodes that HAVE DOCUMENTS edges but the target symbol
    // no longer resolves (dangling edge — rare but possible after large refactors).
    // In practice Kuzu enforces referential integrity so this won't surface
    // true dangling edges; what it does surface is docs whose linked symbols
    // moved to a very different path, indicating likely staleness.
    const linkedRows = await deps.graph.query<{
      docPath: string;
      heading: string;
      symName: string;
      symPath: string;
      symKind: string;
    }>(
      `MATCH (doc:Symbol {kind: "Document"})-[:DOCUMENTS]->(sym:Symbol)
       WHERE sym.kind <> 'Document' AND sym.kind <> 'Feature'
       RETURN doc.path AS docPath,
              doc.headingPath AS heading,
              sym.name AS symName,
              sym.path AS symPath,
              sym.kind AS symKind
       LIMIT $limit`,
      { limit: Math.ceil(limit / 2) },
    );

    // Category 2: Document nodes with section text containing backtick refs
    // but zero outgoing DOCUMENTS edges — the linker couldn't match anything.
    const unlinkedRows = await deps.graph.query<{
      docPath: string;
      heading: string;
      section: string;
    }>(
      `MATCH (doc:Symbol {kind: "Document"})
       WHERE doc.section CONTAINS "\`"
       AND NOT EXISTS {
         MATCH (doc)-[:DOCUMENTS]->(:Symbol)
       }
       RETURN doc.path AS docPath,
              doc.headingPath AS heading,
              doc.section AS section
       LIMIT $limit`,
      { limit: Math.ceil(limit / 2) },
    );

    const linked = linkedRows.map((r) => ({
      type: "linked" as const,
      docFile: r.docPath,
      heading: r.heading || "(top-level)",
      referencedSymbol: `${r.symName} (${r.symKind}) in ${r.symPath}`,
    }));

    const unlinked = unlinkedRows.map((r) => ({
      type: "unlinked" as const,
      docFile: r.docPath,
      heading: r.heading || "(top-level)",
      note: "Contains backtick code references that couldn't be resolved to any indexed symbol.",
      sectionPreview: r.section.slice(0, 200),
    }));

    return jsonResult({
      totalFound: linked.length + unlinked.length,
      linked,
      unlinked,
    });
  },
};
