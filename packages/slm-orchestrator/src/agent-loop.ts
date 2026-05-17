/**
 * SLM Agent Loop — ReAct-style planner/executor for code-graph tasks.
 *
 * Architecture:
 *   1. `createPlan()` asks the local SLM to produce a structured sequence of
 *      tool calls (a "plan") given a natural-language task.
 *   2. `executePlan()` runs each step by invoking the injected `ToolRunner`
 *      (an in-process function that bypasses the MCP network layer).
 *   3. The escalation router is consulted after planning; escalated tasks are
 *      returned with `escalated: true` so the caller can forward them to a
 *      frontier model with pre-pruned context.
 *
 * The loop never generates code — it only queries the graph and summarises.
 * Code generation is always escalated to the frontier model.
 */

import { PLANNER_SYSTEM_PROMPT, SUMMARISER_SYSTEM_PROMPT } from "./prompts.js";
import { type EscalationContext, shouldEscalate } from "./router.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface PlanStep {
  tool: string;
  args: Record<string, unknown>;
  rationale: string;
}

export interface AgentPlan {
  steps: PlanStep[];
  escalate: boolean;
  escalationReason: string;
  confidence: number;
}

export interface StepResult {
  tool: string;
  args: Record<string, unknown>;
  success: boolean;
  data: unknown;
  durationMs: number;
}

export interface AgentResult {
  task: string;
  plan: AgentPlan;
  steps: StepResult[];
  summary: string;
  escalated: boolean;
  escalationReason: string;
  totalDurationMs: number;
}

/** Thin wrapper so the agent loop can call MCP tools without a network hop. */
export interface ToolRunner {
  run(toolName: string, args: Record<string, unknown>): Promise<{ success: boolean; data: unknown }>;
}

export interface AgentLoopOptions {
  task: string;
  runner: ToolRunner;
  llm: {
    localGenerate(opts: {
      system?: string;
      messages: Array<{ role: "user" | "assistant" | "system"; content: string }>;
      maxTokens?: number;
      temperature?: number;
    }): Promise<string>;
    hasLocalTier(): boolean;
  };
  /** Maximum number of tool calls to execute (default 8). */
  maxSteps?: number;
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

/**
 * Ask the local SLM to produce a plan for the given task.
 * Returns a best-effort AgentPlan — never throws; falls back to escalation.
 */
export async function createPlan(
  task: string,
  llm: AgentLoopOptions["llm"],
): Promise<AgentPlan> {
  try {
    const raw = await llm.localGenerate({
      system: PLANNER_SYSTEM_PROMPT,
      messages: [{ role: "user", content: `Task: ${task}` }],
      maxTokens: 400,
      temperature: 0,
    });

    // Strip potential markdown fences that small models sometimes add
    const cleaned = raw
      .trim()
      .replace(/^```(?:json)?\n?/, "")
      .replace(/\n?```$/, "");

    const parsed = JSON.parse(cleaned) as {
      steps?: Array<{ tool?: string; args?: Record<string, unknown>; rationale?: string }>;
      escalate?: boolean;
      escalationReason?: string;
      confidence?: number;
    };

    return {
      steps: (parsed.steps ?? []).map((s) => ({
        tool: s.tool ?? "",
        args: s.args ?? {},
        rationale: s.rationale ?? "",
      })),
      escalate: parsed.escalate ?? false,
      escalationReason: parsed.escalationReason ?? "",
      confidence: typeof parsed.confidence === "number" ? parsed.confidence : 70,
    };
  } catch {
    // Parsing failure — escalate conservatively
    return {
      steps: [],
      escalate: true,
      escalationReason: "SLM planner returned unparseable output; escalating to frontier model",
      confidence: 0,
    };
  }
}

// ---------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------

/**
 * Execute a plan step-by-step using the provided ToolRunner.
 * Stops early if a step fails or escalation is triggered mid-run.
 */
export async function executePlan(
  task: string,
  plan: AgentPlan,
  runner: ToolRunner,
  llm: AgentLoopOptions["llm"],
  maxSteps: number,
): Promise<AgentResult> {
  const loopStart = Date.now();
  const stepResults: StepResult[] = [];

  const escalationCtx: EscalationContext = {
    task,
    stepCount: 0,
    plannerConfidence: plan.confidence,
    plannerEscalated: plan.escalate,
  };

  const { decision: initialDecision, reason: initialReason } = await shouldEscalate(
    escalationCtx,
    llm,
  );

  if (initialDecision === "frontier") {
    return {
      task,
      plan,
      steps: [],
      summary: `Task escalated before execution: ${initialReason}`,
      escalated: true,
      escalationReason: initialReason,
      totalDurationMs: Date.now() - loopStart,
    };
  }

  const stepsToRun = plan.steps.slice(0, maxSteps);

  for (const step of stepsToRun) {
    const stepStart = Date.now();

    let result: { success: boolean; data: unknown };
    try {
      result = await runner.run(step.tool, step.args);
    } catch (err) {
      result = {
        success: false,
        data: { error: err instanceof Error ? err.message : String(err) },
      };
    }

    stepResults.push({
      tool: step.tool,
      args: step.args,
      success: result.success,
      data: result.data,
      durationMs: Date.now() - stepStart,
    });

    // Re-evaluate escalation after each step
    const midCtx: EscalationContext = {
      task,
      stepCount: stepResults.length,
      plannerConfidence: plan.confidence,
      plannerEscalated: false,
    };
    const { decision: midDecision, reason: midReason } = await shouldEscalate(midCtx);
    if (midDecision === "frontier") {
      const summary = await buildSummary(task, stepResults, llm);
      return {
        task,
        plan,
        steps: stepResults,
        summary,
        escalated: true,
        escalationReason: midReason,
        totalDurationMs: Date.now() - loopStart,
      };
    }
  }

  const summary = await buildSummary(task, stepResults, llm);
  return {
    task,
    plan,
    steps: stepResults,
    summary,
    escalated: false,
    escalationReason: "",
    totalDurationMs: Date.now() - loopStart,
  };
}

/**
 * Top-level convenience: plan then execute in one call.
 */
export async function runAgentLoop(opts: AgentLoopOptions): Promise<AgentResult> {
  const maxSteps = opts.maxSteps ?? 8;
  const plan = await createPlan(opts.task, opts.llm);
  return executePlan(opts.task, plan, opts.runner, opts.llm, maxSteps);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function buildSummary(
  task: string,
  steps: StepResult[],
  llm: AgentLoopOptions["llm"],
): Promise<string> {
  if (steps.length === 0) {
    return `No steps executed for task: ${task}`;
  }

  const stepSummary = steps
    .map((s, i) => `Step ${i + 1}: ${s.tool} — ${s.success ? "ok" : "failed"}`)
    .join(", ");

  try {
    return await llm.localGenerate({
      system: SUMMARISER_SYSTEM_PROMPT,
      messages: [
        {
          role: "user",
          content: `Task: ${task}\nSteps: ${stepSummary}`,
        },
      ],
      maxTokens: 80,
      temperature: 0,
    });
  } catch {
    return `Completed ${steps.length} step(s) for: ${task}`;
  }
}
