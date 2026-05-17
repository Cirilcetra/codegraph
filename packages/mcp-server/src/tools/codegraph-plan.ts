/**
 * codegraph_plan — primary SLM entrypoint.
 *
 * Takes a natural-language task description and returns a structured plan of
 * graph-tool calls the local SLM thinks will answer or implement the task,
 * plus an escalation verdict. The plan can then be passed to `codegraph_execute`
 * for in-process execution.
 *
 * This is the "thinking" step — no graph queries or file changes happen here.
 * Token usage: local SLM only (≈400 tokens). Frontier model is only involved
 * if the SLM returns escalate=true.
 */

import { createPlan } from "@codegraph/slm-orchestrator";
import { z } from "zod";
import type { ToolDeps } from "../types.js";
import type { ToolDefinition } from "./types.js";
import { jsonResult } from "./util.js";

const inputSchema = {
  task: z
    .string()
    .min(1)
    .max(500)
    .describe(
      "Natural-language task description. Examples: 'Find all callers of validateSession', 'What is the blast radius of changing UserService?', 'Identify dead code in src/utils'.",
    ),
  context: z
    .string()
    .optional()
    .describe(
      "Optional extra context (e.g. file path, symbol name) to help the planner narrow the scope.",
    ),
};

export const codegraphPlanTool: ToolDefinition<typeof inputSchema> = {
  name: "codegraph_plan",
  config: {
    title: "CodeGraph Plan",
    description:
      "Ask the local SLM to produce a structured plan for a code-graph task. Returns a list of tool calls to execute, an escalation flag, and a confidence score. Pass the result to codegraph_execute to run the plan, or inspect it directly to understand what the agent will do. Uses only the local reasoning tier — no frontier model tokens consumed.",
    inputSchema,
    annotations: { readOnlyHint: true, idempotentHint: false },
  },
  handler: async ({ task, context }, deps: ToolDeps) => {
    const fullTask = context ? `${task}\nContext: ${context}` : task;

    const plan = await createPlan(fullTask, deps.llm);

    return jsonResult({
      task: fullTask,
      plan,
      usage: {
        tier: deps.llm.hasLocalTier() ? "local" : "frontier-fallback",
        note: deps.llm.hasLocalTier()
          ? "Plan produced by local SLM — no frontier tokens used."
          : "No local SLM configured; plan produced by primary model.",
      },
    });
  },
};
