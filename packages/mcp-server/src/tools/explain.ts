import { z } from "zod";
import type { ToolDefinition } from "./types.js";
import { jsonResult } from "./util.js";

const inputSchema = {
  symbol: z
    .string()
    .min(1)
    .describe("Name of the symbol, file, or concept to explain (e.g. 'validateSession')."),
  path: z
    .string()
    .optional()
    .describe("Optional file path to disambiguate when multiple symbols share a name."),
};

export const explainTool: ToolDefinition<typeof inputSchema> = {
  name: "explain",
  config: {
    title: "Explain Symbol",
    description:
      "Return documentation prose linked to a code symbol via DOCUMENTS edges. " +
      "Call this before editing a function or class to surface any README / guide text " +
      "that describes its purpose, contract, or usage examples.",
    inputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  handler: async ({ symbol, path }, deps) => {
    const where = path
      ? "WHERE (sym.name = $symbol AND sym.path = $path) OR sym.path = $symbol"
      : "WHERE sym.name = $symbol OR sym.path = $symbol";

    const rows = await deps.graph.query<{
      docName: string;
      docPath: string;
      headingPath: string;
      section: string;
      docType: string;
    }>(
      `MATCH (doc:Symbol {kind: "Document"})-[:DOCUMENTS]->(sym:Symbol)
       ${where}
       RETURN doc.name AS docName, doc.path AS docPath,
              doc.headingPath AS headingPath,
              doc.section AS section,
              doc.docType AS docType
       ORDER BY doc.path, doc.lineStart
       LIMIT 10`,
      { symbol, path: path ?? null },
    );

    if (rows.length === 0) {
      return jsonResult({
        symbol,
        path: path ?? null,
        found: false,
        message: "No documentation sections are linked to this symbol. " +
          "Consider adding inline JSDoc, or run `codegraph index` after updating your README.",
        docs: [],
      });
    }

    const docs = rows.map((r) => ({
      docFile: r.docPath,
      heading: r.headingPath || r.docName,
      type: r.docType,
      prose: r.section,
    }));

    return jsonResult({ symbol, path: path ?? null, found: true, docs });
  },
};
