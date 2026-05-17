import { z } from "zod";
import type { ToolDefinition } from "./types.js";
import { cachedJsonResult, jsonResult } from "./util.js";

const inputSchema = {
  query: z.string().min(1).describe("Natural-language query to search memory for."),
  repoId: z.string().optional().describe("Repository ID. Omit to search across all repos."),
  k: z.number().int().positive().max(20).default(5).describe("Number of nearest memories to return."),
};

export const searchMemoryTool: ToolDefinition<typeof inputSchema> = {
  name: "search_memory",
  config: {
    title: "Search Memory",
    description:
      "Semantic search over Memory nodes. Embeds the query and returns the nearest memories by cosine similarity. Falls back to keyword matching when embeddings are unavailable.",
    inputSchema,
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  handler: async ({ query, repoId, k }, deps) => {
    // Attempt semantic search via embeddings
    try {
      const [embedding] = await deps.llm.embed([query]);
      if (embedding) {
        const ns = `${deps.llm.embeddingNamespace.provider}:${deps.llm.embeddingNamespace.model}:${deps.llm.embeddingNamespace.dimension}`;
        const dim = deps.llm.embeddingNamespace.dimension;

        return cachedJsonResult("search_memory", { query, repoId, k, ns }, deps, async () => {
          const repoFilter = repoId ? "AND m.repoId = $repoId" : "";
          const rows = await deps.graph.query<{
            title: string;
            memoryKind: string;
            content: string;
            createdAt: string;
            score: number;
          }>(
            `MATCH (m:Symbol)
               WHERE m.kind = 'Memory' AND m.embeddingNamespace = $ns
               AND m.supersededBy = '' ${repoFilter}
               RETURN m.name AS title, m.memoryKind AS memoryKind,
                      m.content AS content, m.createdAt AS createdAt,
                      array_cosine_similarity(m.embedding, CAST($vec AS FLOAT[${dim}])) AS score
               ORDER BY score DESC
               LIMIT $k`,
            { ns, vec: embedding, repoId: repoId ?? null, k },
          );
          return { query, k, matches: rows };
        });
      }
    } catch {
      // Fall through to keyword search
    }

    // Keyword fallback: simple CONTAINS search over content and title
    const repoFilter = repoId ? "AND m.repoId = $repoId" : "";
    const rows = await deps.graph.query<{
      title: string;
      memoryKind: string;
      content: string;
      createdAt: string;
    }>(
      `MATCH (m:Symbol)
         WHERE m.kind = 'Memory' AND m.supersededBy = '' ${repoFilter}
         AND (m.content CONTAINS $query OR m.name CONTAINS $query)
         RETURN m.name AS title, m.memoryKind AS memoryKind,
                m.content AS content, m.createdAt AS createdAt
         ORDER BY m.createdAt DESC
         LIMIT $k`,
      { query, repoId: repoId ?? null, k },
    );

    return jsonResult({ query, k, method: "keyword", matches: rows });
  },
};
