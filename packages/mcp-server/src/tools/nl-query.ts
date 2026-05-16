import { z } from "zod";
import { validateReadOnlyCypher } from "../cypher-guard.js";
import type { ToolDefinition } from "./types.js";
import { cachedJsonResult, jsonResult } from "./util.js";

const inputSchema = {
  question: z.string().min(1).describe("Natural-language question about the codebase."),
  limit: z
    .number()
    .int()
    .positive()
    .max(200)
    .default(50)
    .describe("Row cap injected into the generated query as $limit."),
};

const SYSTEM_PROMPT = `You translate natural-language questions about a code graph into a single Cypher query.

Schema (Kuzu):
- Single node table: \`Symbol\`. Distinguish kinds via the \`kind\` STRING column.
  Valid kinds: File, Function, Class, Interface, Component, Route, Variable.
- Edge tables (each FROM Symbol TO Symbol): IMPORTS, CALLS, RENDERS, INHERITS, DEFINES, EXPORTS.
- Useful Symbol columns: id, kind, repoId, name, path, lineStart, lineEnd, signature, leadingComment.

Examples:
  // All files imported by app.ts:
  MATCH (a:Symbol)-[:IMPORTS]->(b:Symbol)
  WHERE a.kind = 'File' AND a.path = 'app.ts' AND b.kind = 'File'
  RETURN b.path LIMIT $limit

  // What calls useAuth?
  MATCH (caller:Symbol)-[:CALLS]->(callee:Symbol)
  WHERE callee.name = 'useAuth'
  RETURN caller.name, caller.path, caller.kind LIMIT $limit

Constraints you MUST follow:
- Produce exactly ONE statement.
- It must be read-only: only MATCH / OPTIONAL MATCH / WITH / UNWIND / RETURN clauses.
- Do not use CREATE, MERGE, DELETE, SET, REMOVE, DROP, FOREACH, CALL { ... }, or procedure CALLs.
- Always include a LIMIT (use the $limit parameter that will be passed in).
- Use \`s.kind = 'File'\` style filters - do NOT use multi-label syntax like \`(s:File)\`.
- Return useful columns named clearly (id, name, kind, path, line, score, etc.).
- Output ONLY the Cypher query. No prose, no markdown fences.`;

export const nlQueryTool: ToolDefinition<typeof inputSchema> = {
  name: "nl_query",
  config: {
    title: "Natural-Language Cypher Query",
    description:
      "Translate a natural-language question into Cypher via the configured LLM, validate it against a read-only allowlist, then execute it on the graph.",
    inputSchema,
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  handler: async ({ question, limit }, deps) => {
    const rawCypher = await deps.llm.generate({
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: question }],
      temperature: 0,
      maxTokens: 400,
    });
    const cypher = stripCodeFence(rawCypher).trim();
    const guard = validateReadOnlyCypher(cypher);
    if (!guard.ok) {
      return jsonResult(
        {
          question,
          accepted: false,
          rejectedCypher: cypher,
          reason: guard.reason,
        },
        { isError: false },
      );
    }
    return cachedJsonResult(
      "nl_query",
      { question, limit, cypher: guard.normalized },
      deps,
      async () => {
        try {
          const rows = await deps.graph.query(guard.normalized ?? cypher, { limit });
          return {
            question,
            accepted: true,
            cypher: guard.normalized ?? cypher,
            rowCount: rows.length,
            rows,
          };
        } catch (err) {
          return {
            question,
            accepted: true,
            cypher: guard.normalized ?? cypher,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      },
    );
  },
};

function stripCodeFence(text: string): string {
  const fenced = text.match(/```(?:cypher)?\n([\s\S]*?)```/i);
  if (fenced?.[1]) return fenced[1];
  return text;
}
