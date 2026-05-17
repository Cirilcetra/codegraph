/**
 * codegraph_execute — executes an approved codegraph_plan in-process.
 *
 * Runs each planned tool call against the live graph without a network hop.
 * The in-process ToolRunner dispatches directly to individual tool handlers
 * using the same `deps` bundle, so every step has access to the real graph,
 * cache, and LLM router.
 *
 * Accepts either:
 *   - A serialised plan JSON string (output of codegraph_plan)
 *   - A raw task string (convenience: plans and executes in one call)
 *
 * Returns: step-by-step results, a summary sentence, and escalation metadata
 * if the agent decided a frontier model is needed.
 */

import {
  type AgentPlan,
  type ToolRunner,
  createPlan,
  executePlan,
} from "@codegraph/slm-orchestrator";
import { z } from "zod";
import type { ToolDeps } from "../types.js";
import type { ToolDefinition } from "./types.js";
import { jsonResult } from "./util.js";
import { affectedByTool } from "./affected-by.js";
import { blastRadiusTool } from "./blast-radius.js";
import { findCallersTool } from "./find-callers.js";
import { findFileTool } from "./find-file.js";
import { getDependenciesTool } from "./get-dependencies.js";
import { getFileContextTool } from "./get-file-context.js";
import { nlQueryTool } from "./nl-query.js";
import { searchSemanticTool } from "./search-semantic.js";
import { searchSymbolTool } from "./search-symbol.js";
import { codegraphTaskTool } from "./codegraph-task.js";
import { findDeadCodeTool } from "./find-dead-code.js";
import { renameSymbolTool } from "./rename-symbol.js";
import { extractModuleTool } from "./extract-module.js";

const inputSchema = {
  plan: z
    .string()
    .optional()
    .describe(
      "Serialised plan JSON from codegraph_plan. If omitted, provide `task` and a new plan will be created.",
    ),
  task: z
    .string()
    .optional()
    .describe(
      "Natural-language task. Required when `plan` is not provided. A plan is created automatically before execution.",
    ),
  maxSteps: z
    .number()
    .int()
    .positive()
    .max(10)
    .default(8)
    .describe("Maximum tool calls to execute (default 8)."),
};

/** Build an in-process ToolRunner from the given ToolDeps. */
function buildRunner(deps: ToolDeps): ToolRunner {
  // All read/deterministic tools the agent loop may call
  const TOOL_MAP: Map<string, { handler: (args: never, deps: ToolDeps) => Promise<{ isError?: boolean; content: Array<{ type: string; text: string }> }> }> = new Map([
    [searchSymbolTool.name, searchSymbolTool as never],
    [findFileTool.name, findFileTool as never],
    [searchSemanticTool.name, searchSemanticTool as never],
    [getFileContextTool.name, getFileContextTool as never],
    [findCallersTool.name, findCallersTool as never],
    [blastRadiusTool.name, blastRadiusTool as never],
    [getDependenciesTool.name, getDependenciesTool as never],
    [affectedByTool.name, affectedByTool as never],
    [nlQueryTool.name, nlQueryTool as never],
    [codegraphTaskTool.name, codegraphTaskTool as never],
    [findDeadCodeTool.name, findDeadCodeTool as never],
    [renameSymbolTool.name, renameSymbolTool as never],
    [extractModuleTool.name, extractModuleTool as never],
  ]);

  return {
    async run(toolName: string, args: Record<string, unknown>) {
      const tool = TOOL_MAP.get(toolName as never);
      if (!tool) {
        return { success: false, data: { error: `Unknown tool: ${toolName}` } };
      }
      try {
        const result = await tool.handler(args as never, deps);
        const text = result.content[0];
        const data =
          text?.type === "text"
            ? (() => { try { return JSON.parse(text.text) as unknown; } catch { return text.text; } })()
            : null;
        return { success: !result.isError, data };
      } catch (err) {
        return {
          success: false,
          data: { error: err instanceof Error ? err.message : String(err) },
        };
      }
    },
  };
}

export const codegraphExecuteTool: ToolDefinition<typeof inputSchema> = {
  name: "codegraph_execute",
  config: {
    title: "CodeGraph Execute",
    description:
      "Execute a codegraph_plan in-process against the live graph. Each step calls a real MCP tool handler without a network hop. Returns step-by-step results, a natural-language summary, and an escalation flag when the agent determines a frontier model is needed for the remaining work. Accepts either a plan JSON (from codegraph_plan) or a raw task string.",
    inputSchema,
    annotations: { readOnlyHint: false, idempotentHint: false },
  },
  handler: async ({ plan: planJson, task, maxSteps }, deps: ToolDeps) => {
    // Resolve plan
    let agentPlan: AgentPlan;
    let resolvedTask: string;

    if (planJson) {
      try {
        const parsed = JSON.parse(planJson) as { task?: string; plan?: AgentPlan };
        agentPlan = parsed.plan ?? (parsed as unknown as AgentPlan);
        resolvedTask = parsed.task ?? "execute plan";
      } catch {
        return jsonResult(
          { error: "Invalid plan JSON — pass the raw output from codegraph_plan." },
          { isError: true },
        );
      }
    } else if (task) {
      resolvedTask = task;
      agentPlan = await createPlan(task, deps.llm);
    } else {
      return jsonResult(
        { error: "Provide either `plan` (from codegraph_plan) or `task`." },
        { isError: true },
      );
    }

    const runner = buildRunner(deps);
    const result = await executePlan(resolvedTask, agentPlan, runner, deps.llm, maxSteps);

    return jsonResult({
      task: result.task,
      summary: result.summary,
      escalated: result.escalated,
      escalationReason: result.escalationReason,
      steps: result.steps,
      totalDurationMs: result.totalDurationMs,
      plan: result.plan,
      usage: {
        tier: deps.llm.hasLocalTier() ? "local" : "frontier-fallback",
        stepCount: result.steps.length,
      },
    });
  },
};
