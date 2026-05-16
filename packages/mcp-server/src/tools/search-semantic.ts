import { z } from "zod";
import type { ToolDefinition } from "./types.js";
import { cachedJsonResult, jsonResult } from "./util.js";

const inputSchema = {
  description: z
    .string()
    .min(1)
    .describe("Natural-language description of the symbol you are looking for."),
  k: z.number().int().positive().max(50).default(10).describe("Number of nearest neighbours."),
};

export const searchSemanticTool: ToolDefinition<typeof inputSchema> = {
  name: "search_semantic",
  config: {
    title: "Semantic Symbol Search",
    description:
      "Embed the supplied description via the configured LLM router, then run a vector KNN over indexed symbol embeddings.",
    inputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  handler: async ({ description, k }, deps) => {
    const [embedding] = await deps.llm.embed([description]);
    if (!embedding) {
      return jsonResult(
        { error: "LLM router returned no embedding for the query." },
        { isError: true },
      );
    }
    const namespace = `${deps.llm.embeddingNamespace.provider}:${deps.llm.embeddingNamespace.model}:${deps.llm.embeddingNamespace.dimension}`;
    const dim = deps.llm.embeddingNamespace.dimension;
    return cachedJsonResult("search_semantic", { description, k, namespace }, deps, async () => {
      // Brute-force cosine similarity over `Symbol.embedding`. v0.1.x deliberately skips
      // Kuzu's HNSW index because kuzudb/kuzu#5965 / #6040 make vector-indexed columns
      // unwritable. `array_cosine_similarity` is a core Kuzu function (no extension), and
      // for Phase 1 corpus sizes (tens of thousands of symbols) it returns in <10ms. The
      // namespace filter prevents cross-provider drift from poisoning results.
      //
      // The query vector arrives as a plain JS array; Kuzu won't auto-infer FLOAT[N], so
      // we CAST it inline to match the column's fixed-dimension type.
      const rows = await deps.graph.query(
        `MATCH (s:Symbol)
           WHERE s.embeddingNamespace = $ns
           RETURN s.id AS id, s.name AS name, s.kind AS kind, s.path AS path,
                  s.lineStart AS line, s.signature AS signature,
                  array_cosine_similarity(s.embedding, CAST($vec AS FLOAT[${dim}])) AS score
           ORDER BY score DESC
           LIMIT $k`,
        { vec: embedding, k, ns: namespace },
      );
      return { description, k, namespace, count: rows.length, matches: rows };
    });
  },
};
