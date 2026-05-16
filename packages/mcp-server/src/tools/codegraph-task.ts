/**
 * codegraph_task — composite tool that collapses multiple graph round-trips into a
 * single pre-digested response. The frontier model (Cursor / Claude Code) only needs to
 * narrate the verdict, not reason through raw rows.
 *
 * Each intent handler runs an internal DAG of Cypher queries, then calls
 * `deps.llm.localGenerate()` (Ollama qwen2.5-coder:1.5b) to produce a structured
 * summary. The frontier model sees one tool call and a compact JSON answer.
 *
 * Token budget:
 *   small  → summary + up to 5 evidence items  (~200 tokens)
 *   medium → summary + up to 15 items           (~500 tokens)
 *   large  → summary + up to 40 items           (~1000 tokens)
 */

import { z } from "zod";
import type { ToolDefinition } from "./types.js";
import { cachedJsonResult, jsonResult } from "./util.js";
import type { ToolDeps } from "../types.js";

const BUDGET_LIMITS = { small: 5, medium: 15, large: 40 } as const;

const inputSchema = {
  intent: z
    .enum(["explain", "impact", "trace", "review"])
    .describe(
      "explain=what does this do, impact=what breaks if I change it, trace=execution flow from entry point, review=pre-commit checklist",
    ),
  target: z
    .string()
    .min(1)
    .describe("Symbol name, file path, or natural-language anchor (e.g. 'useAuth', 'src/lib/db.ts')."),
  path: z
    .string()
    .optional()
    .describe("Optional file path to disambiguate when multiple symbols share the same name."),
  budget: z
    .enum(["small", "medium", "large"])
    .default("medium")
    .describe("Controls response size. small≈200tok, medium≈500tok, large≈1000tok."),
};

// ---------------------------------------------------------------------------
// Intent: explain
// What does this symbol/file do? Who calls it?
// ---------------------------------------------------------------------------

async function handleExplain(
  target: string,
  path: string | undefined,
  limit: number,
  deps: ToolDeps,
) {
  const where = path
    ? "WHERE s.name = $target AND s.path = $path"
    : "WHERE s.name = $target";

  const symbolRows = await deps.graph.query<{
    id: string; name: string; kind: string; path: string;
    lineStart: number; signature: string; leadingComment: string;
    fanIn: number; fanOut: number; layer: string; isTest: boolean; summary: string;
  }>(
    `MATCH (s:Symbol) ${where}
     RETURN s.id AS id, s.name AS name, s.kind AS kind, s.path AS path,
            s.lineStart AS lineStart, s.signature AS signature,
            s.leadingComment AS leadingComment, s.fanIn AS fanIn,
            s.fanOut AS fanOut, s.layer AS layer, s.isTest AS isTest,
            s.summary AS summary
     ORDER BY CASE s.kind WHEN 'Component' THEN 0 WHEN 'Function' THEN 1 ELSE 2 END
     LIMIT 1`,
    { target, path: path ?? null },
  );

  const symbol = symbolRows[0];
  if (!symbol) {
    return { target, found: false, intent: "explain" };
  }

  const callers = await deps.graph.query<{
    name: string; kind: string; path: string; line: number; fanIn: number;
  }>(
    `MATCH (caller:Symbol)-[:CALLS]->(callee:Symbol)
     WHERE callee.name = $target
     RETURN caller.name AS name, caller.kind AS kind, caller.path AS path,
            caller.lineStart AS line, caller.fanIn AS fanIn
     ORDER BY caller.fanIn DESC, caller.path
     LIMIT $limit`,
    { target, limit },
  );

  const exportedBy = await deps.graph.query<{ path: string }>(
    `MATCH (f:Symbol)-[:EXPORTS]->(s:Symbol)
     WHERE f.kind = 'File' AND s.name = $target
     RETURN f.path AS path LIMIT 3`,
    { target },
  );

  // Use stored summary if available; otherwise ask local LLM to generate one.
  let summary = symbol.summary && symbol.summary.trim().length > 0 ? symbol.summary : null;

  if (!summary) {
    const context = [
      `Kind: ${symbol.kind}`,
      symbol.signature ? `Signature: ${symbol.signature}` : null,
      symbol.leadingComment ? `Comment: ${symbol.leadingComment}` : null,
      `FanIn: ${symbol.fanIn ?? 0} (incoming calls/imports)`,
      `FanOut: ${symbol.fanOut ?? 0} (outgoing calls/imports)`,
      `Layer: ${symbol.layer ?? "unknown"}`,
      callers.length > 0
        ? `Top callers: ${callers.slice(0, 3).map((c) => c.name).join(", ")}`
        : null,
    ]
      .filter(Boolean)
      .join("\n");

    summary = await deps.llm.localGenerate({
      system:
        "You write exactly one sentence explaining what a code symbol does. Be specific and technical. Output only the sentence, no punctuation changes, no markdown.",
      messages: [{ role: "user", content: `Explain this symbol:\n${context}` }],
      maxTokens: 80,
      temperature: 0,
    });
  }

  return {
    intent: "explain",
    target,
    found: true,
    symbol: {
      name: symbol.name,
      kind: symbol.kind,
      path: symbol.path,
      line: symbol.lineStart,
      layer: symbol.layer,
      fanIn: symbol.fanIn ?? 0,
      fanOut: symbol.fanOut ?? 0,
      isTest: symbol.isTest ?? false,
    },
    summary,
    exportedFrom: exportedBy.map((e) => e.path),
    topCallers: callers.slice(0, limit),
    callerCount: callers.length,
  };
}

// ---------------------------------------------------------------------------
// Intent: impact
// What breaks if I change this symbol? Risk verdict + evidence.
// ---------------------------------------------------------------------------

async function handleImpact(
  target: string,
  path: string | undefined,
  limit: number,
  deps: ToolDeps,
) {
  const where = path
    ? "WHERE target.name = $symbol AND target.path = $path"
    : "WHERE target.name = $symbol";

  const [statsRows, sample, testDeps] = await Promise.all([
    deps.graph.query<{ total: number; crossModule: number; testCount: number }>(
      `MATCH (target:Symbol) ${where}
       WITH target
       MATCH (dependent:Symbol)-[:CALLS|IMPORTS|RENDERS*1..4]->(target)
       RETURN
         count(DISTINCT dependent) AS total,
         count(DISTINCT CASE WHEN dependent.layer <> target.layer THEN dependent END) AS crossModule,
         count(DISTINCT CASE WHEN dependent.isTest = true THEN dependent END) AS testCount`,
      { symbol: target, path: path ?? null },
    ),
    deps.graph.query<{
      name: string; kind: string; path: string; distance: number;
      fanIn: number; layer: string; isTest: boolean;
    }>(
      `MATCH (target:Symbol) ${where}
       WITH target
       MATCH p = (dependent:Symbol)-[:CALLS|IMPORTS|RENDERS*1..4]->(target)
       WITH DISTINCT dependent, min(length(p)) AS distance
       RETURN dependent.name AS name, dependent.kind AS kind, dependent.path AS path,
              distance, dependent.fanIn AS fanIn, dependent.layer AS layer,
              dependent.isTest AS isTest
       ORDER BY distance ASC, dependent.fanIn DESC
       LIMIT $limit`,
      { symbol: target, path: path ?? null, limit },
    ),
    deps.graph.query<{ name: string; path: string }>(
      `MATCH (target:Symbol) ${where}
       WITH target
       MATCH (dep:Symbol)-[:CALLS|IMPORTS|RENDERS*1..4]->(target)
       WHERE dep.isTest = true
       RETURN dep.name AS name, dep.path AS path
       ORDER BY dep.path LIMIT 10`,
      { symbol: target, path: path ?? null },
    ),
  ]);

  const stats = statsRows[0] ?? { total: 0, crossModule: 0, testCount: 0 };
  const total = Number(stats.total);
  const crossModule = Number(stats.crossModule);
  const testCount = Number(stats.testCount);

  // Compute a risk score: high if many dependents or cross-module; low if mostly tests
  let risk: "low" | "medium" | "high";
  if (total === 0) {
    risk = "low";
  } else if (total > 20 || crossModule > 5) {
    risk = "high";
  } else if (total > 5 || crossModule > 1) {
    risk = "medium";
  } else {
    risk = "low";
  }

  const evidenceSummary = [
    `${total} total dependents`,
    crossModule > 0 ? `${crossModule} cross-module` : null,
    testCount > 0 ? `${testCount} test files affected` : "no tests cover this path",
  ]
    .filter(Boolean)
    .join(", ");

  const statement = await deps.llm.localGenerate({
    system:
      "You write a 2-3 sentence impact assessment for a code change. Be direct and actionable. Output only the sentences, no markdown.",
    messages: [
      {
        role: "user",
        content: `Symbol: ${target}\nRisk: ${risk}\nEvidence: ${evidenceSummary}\nTop dependents: ${sample
          .slice(0, 5)
          .map((s) => `${s.name} (${s.layer}, distance ${s.distance})`)
          .join(", ")}\n\nWrite the impact assessment.`,
      },
    ],
    maxTokens: 120,
    temperature: 0,
  });

  return {
    intent: "impact",
    target,
    risk,
    totalDependents: total,
    crossModuleDependents: crossModule,
    testFilesAffected: testCount,
    testFiles: testDeps,
    statement,
    topDependents: sample,
  };
}

// ---------------------------------------------------------------------------
// Intent: trace
// Walk the execution flow from an entry point (Route / Component).
// ---------------------------------------------------------------------------

async function handleTrace(
  target: string,
  path: string | undefined,
  limit: number,
  deps: ToolDeps,
) {
  const where = path
    ? "WHERE root.name = $target AND root.path = $path"
    : "WHERE root.name = $target";

  // Find entry point — prefer Route > Component > Function
  const rootRows = await deps.graph.query<{
    id: string; name: string; kind: string; path: string; lineStart: number;
    layer: string; fanIn: number;
  }>(
    `MATCH (root:Symbol) ${where}
       AND (root.kind = 'Route' OR root.kind = 'Component' OR root.kind = 'Function')
     RETURN root.id AS id, root.name AS name, root.kind AS kind,
            root.path AS path, root.lineStart AS lineStart,
            root.layer AS layer, root.fanIn AS fanIn
     ORDER BY CASE root.kind WHEN 'Route' THEN 0 WHEN 'Component' THEN 1 ELSE 2 END
     LIMIT 1`,
    { target, path: path ?? null },
  );

  const root = rootRows[0];
  if (!root) {
    return { intent: "trace", target, found: false };
  }

  const callChain = await deps.graph.query<{
    name: string; kind: string; path: string; distance: number; layer: string;
  }>(
    `MATCH p = (root:Symbol {id: $rootId})-[:CALLS|RENDERS*1..6]->(callee:Symbol)
     WITH DISTINCT callee, min(length(p)) AS distance
     RETURN callee.name AS name, callee.kind AS kind, callee.path AS path,
            distance, callee.layer AS layer
     ORDER BY distance ASC, callee.layer, callee.name
     LIMIT $limit`,
    { rootId: root.id, limit },
  );

  const narrative = await deps.llm.localGenerate({
    system:
      "You describe an execution flow in 3-4 sentences. Focus on the key steps and layer transitions. Output only the narrative, no markdown.",
    messages: [
      {
        role: "user",
        content: `Entry point: ${root.name} (${root.kind}, layer: ${root.layer})\nCall chain: ${callChain
          .slice(0, 10)
          .map((c) => `${c.name}(${c.layer}, depth ${c.distance})`)
          .join(" → ")}\n\nDescribe the execution flow.`,
      },
    ],
    maxTokens: 150,
    temperature: 0,
  });

  return {
    intent: "trace",
    target,
    found: true,
    entryPoint: root,
    narrative,
    callChain,
    totalSteps: callChain.length,
  };
}

// ---------------------------------------------------------------------------
// Intent: review
// Pre-commit checklist for a symbol: callers, callees, test coverage, risk.
// ---------------------------------------------------------------------------

async function handleReview(
  target: string,
  path: string | undefined,
  limit: number,
  deps: ToolDeps,
) {
  const where = path
    ? "WHERE s.name = $target AND s.path = $path"
    : "WHERE s.name = $target";

  const [symbolRows, callers, callees, testCoverage] = await Promise.all([
    deps.graph.query<{
      name: string; kind: string; path: string; lineStart: number;
      fanIn: number; fanOut: number; layer: string; isExported: boolean;
    }>(
      `MATCH (s:Symbol) ${where}
       RETURN s.name AS name, s.kind AS kind, s.path AS path,
              s.lineStart AS lineStart, s.fanIn AS fanIn, s.fanOut AS fanOut,
              s.layer AS layer, s.isExported AS isExported
       ORDER BY CASE s.kind WHEN 'Component' THEN 0 WHEN 'Function' THEN 1 ELSE 2 END
       LIMIT 1`,
      { target, path: path ?? null },
    ),
    deps.graph.query<{ name: string; path: string; kind: string }>(
      `MATCH (caller:Symbol)-[:CALLS]->(callee:Symbol)
       WHERE callee.name = $target
       RETURN caller.name AS name, caller.path AS path, caller.kind AS kind
       ORDER BY caller.fanIn DESC LIMIT $limit`,
      { target, limit },
    ),
    deps.graph.query<{ name: string; path: string; kind: string }>(
      `MATCH (s:Symbol)-[:CALLS]->(callee:Symbol)
       WHERE s.name = $target
       RETURN callee.name AS name, callee.path AS path, callee.kind AS kind
       ORDER BY callee.fanIn DESC LIMIT $limit`,
      { target, limit },
    ),
    deps.graph.query<{ name: string; path: string }>(
      `MATCH (caller:Symbol)-[:CALLS|IMPORTS*1..3]->(s:Symbol)
       WHERE s.name = $target AND caller.isTest = true
       RETURN DISTINCT caller.name AS name, caller.path AS path
       ORDER BY caller.path LIMIT 10`,
      { target },
    ),
  ]);

  const symbol = symbolRows[0];
  if (!symbol) {
    return { intent: "review", target, found: false };
  }

  const hasTests = testCoverage.length > 0;
  const isPublicApi = symbol.isExported && (symbol.fanIn ?? 0) > 0;

  const checklist = await deps.llm.localGenerate({
    system: `You write a short pre-commit review checklist (3-5 bullet points) for a code change.
Each bullet starts with "[ ] ". Focus on regression risk, test coverage, and API contract.
Output only the bullets, no prose.`,
    messages: [
      {
        role: "user",
        content: [
          `Symbol: ${symbol.name} (${symbol.kind}, ${symbol.layer})`,
          `Public API: ${isPublicApi}`,
          `Callers: ${callers.length} (e.g. ${callers.slice(0, 3).map((c) => c.name).join(", ")})`,
          `Callees: ${callees.length}`,
          `Test coverage: ${hasTests ? `${testCoverage.length} test file(s) — ${testCoverage.slice(0, 2).map((t) => t.name).join(", ")}` : "NONE"}`,
          `FanIn: ${symbol.fanIn ?? 0}`,
          `\nGenerate the review checklist.`,
        ].join("\n"),
      },
    ],
    maxTokens: 200,
    temperature: 0,
  });

  return {
    intent: "review",
    target,
    found: true,
    symbol: {
      name: symbol.name,
      kind: symbol.kind,
      path: symbol.path,
      line: symbol.lineStart,
      layer: symbol.layer,
      fanIn: symbol.fanIn ?? 0,
      isPublicApi,
    },
    callerCount: callers.length,
    calleeCount: callees.length,
    testFiles: testCoverage,
    hasTestCoverage: hasTests,
    checklist,
    topCallers: callers,
    topCallees: callees,
  };
}

// ---------------------------------------------------------------------------
// Tool definition
// ---------------------------------------------------------------------------

export const codegraphTaskTool: ToolDefinition<typeof inputSchema> = {
  name: "codegraph_task",
  config: {
    title: "CodeGraph Task",
    description:
      "High-level composite tool. Runs an internal graph + local-LLM reasoning pipeline and returns a pre-digested answer. Use this instead of calling multiple atomic tools. Intents: explain (what does this do), impact (blast radius + risk), trace (execution flow), review (pre-commit checklist).",
    inputSchema,
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  handler: async ({ intent, target, path, budget }, deps) => {
    const limit = BUDGET_LIMITS[budget];

    // --- Semantic cache check ---
    // Try to serve the answer from the semantic cache before running any graph queries or
    // local LLM calls. A hit requires both a similar question embedding and a matching
    // graph content hash (so stale answers are never returned after re-indexing).
    if (deps.semanticCache && deps.graphStats) {
      try {
        const question = `${intent}:${target}${path ? `:${path}` : ""}`;
        const [embedding] = await deps.llm.embed([question]);
        if (embedding) {
          const graphStats = await deps.graphStats();
          const { computeGraphContentHash } = await import("../semantic-cache.js");
          const graphHash = computeGraphContentHash(graphStats);
          const cached = await deps.semanticCache.get(embedding, graphHash);
          if (cached !== null) {
            const parsed = JSON.parse(cached) as unknown;
            return jsonResult({ ...((parsed as Record<string, unknown>) ?? {}), _fromSemanticCache: true });
          }

          // Cache miss — run the intent DAG and store the result
          return cachedJsonResult(
            "codegraph_task",
            { intent, target, path, budget },
            deps,
            async () => {
              let result: unknown;
              switch (intent) {
                case "explain": result = await handleExplain(target, path, limit, deps); break;
                case "impact":  result = await handleImpact(target, path, limit, deps);  break;
                case "trace":   result = await handleTrace(target, path, limit, deps);   break;
                case "review":  result = await handleReview(target, path, limit, deps);  break;
              }
              // Store in semantic cache asynchronously — don't block the response
              void deps.semanticCache!.set(embedding, JSON.stringify(result), graphHash);
              return result;
            },
          );
        }
      } catch {
        // Semantic cache errors are non-fatal — fall through to normal execution
      }
    }

    return cachedJsonResult(
      "codegraph_task",
      { intent, target, path, budget },
      deps,
      async () => {
        switch (intent) {
          case "explain":
            return handleExplain(target, path, limit, deps);
          case "impact":
            return handleImpact(target, path, limit, deps);
          case "trace":
            return handleTrace(target, path, limit, deps);
          case "review":
            return handleReview(target, path, limit, deps);
        }
      },
    );
  },
};
