/**
 * Escalation router — decides whether a task or step should be handled by the
 * local SLM tier or escalated to a frontier model.
 *
 * Decision order (cheap → expensive):
 *   1. Heuristics (step count, task content keywords, confidence score)
 *   2. If heuristics are inconclusive, call the local SLM for a final verdict
 *
 * The local SLM is only invoked for the "borderline" case so that clear
 * escalations (code generation, very long tasks) are decided in microseconds.
 */

import { ESCALATION_SYSTEM_PROMPT } from "./prompts.js";

export type EscalationDecision = "local" | "frontier";

export interface EscalationContext {
  task: string;
  /** Number of tool calls already executed in this agent loop. */
  stepCount: number;
  /** 0–100 confidence score produced by the planner. Lower = more uncertain. */
  plannerConfidence: number;
  /** True when the planner itself requested escalation. */
  plannerEscalated: boolean;
}

/** Maximum local tool-call steps before forcing frontier escalation. */
const MAX_LOCAL_STEPS = 8;
/** Confidence below this threshold triggers escalation. */
const CONFIDENCE_THRESHOLD = 45;
/** Keywords that imply code generation, which requires a frontier model. */
const CODE_GEN_KEYWORDS = [
  "implement",
  "write",
  "generate code",
  "create function",
  "add feature",
  "build",
  "scaffold",
  "code for",
  "write a",
  "create a",
] as const;

/**
 * Cheap heuristic escalation check — O(1), no LLM calls.
 * Returns a decision if it can be made confidently, or null if ambiguous.
 */
export function heuristicEscalation(ctx: EscalationContext): EscalationDecision | null {
  if (ctx.plannerEscalated) return "frontier";
  if (ctx.stepCount >= MAX_LOCAL_STEPS) return "frontier";
  if (ctx.plannerConfidence < CONFIDENCE_THRESHOLD) return "frontier";

  const taskLower = ctx.task.toLowerCase();
  if (CODE_GEN_KEYWORDS.some((kw) => taskLower.includes(kw))) {
    return "frontier";
  }

  // High confidence lookup-style task — safe to run locally
  if (ctx.plannerConfidence >= 75 && ctx.stepCount < MAX_LOCAL_STEPS / 2) {
    return "local";
  }

  return null;
}

export interface LlmEscalationJudge {
  localGenerate(opts: {
    system?: string;
    messages: Array<{ role: "user" | "assistant" | "system"; content: string }>;
    maxTokens?: number;
    temperature?: number;
  }): Promise<string>;
}

/**
 * Full escalation decision combining heuristics with an optional SLM verdict.
 * The SLM is only consulted when heuristics are inconclusive.
 */
export async function shouldEscalate(
  ctx: EscalationContext,
  llm?: LlmEscalationJudge,
): Promise<{ decision: EscalationDecision; reason: string }> {
  const heuristic = heuristicEscalation(ctx);
  if (heuristic !== null) {
    const reason =
      heuristic === "frontier"
        ? `Heuristic: ${ctx.plannerEscalated ? "planner requested" : ctx.stepCount >= MAX_LOCAL_STEPS ? `step limit (${MAX_LOCAL_STEPS})` : ctx.plannerConfidence < CONFIDENCE_THRESHOLD ? `low confidence (${ctx.plannerConfidence})` : "code generation task"}`
        : "Heuristic: high-confidence lookup task";
    return { decision: heuristic, reason };
  }

  if (!llm) {
    return { decision: "local", reason: "No LLM available for final verdict; defaulting to local" };
  }

  try {
    const raw = await llm.localGenerate({
      system: ESCALATION_SYSTEM_PROMPT,
      messages: [
        {
          role: "user",
          content: `Task: ${ctx.task}\nSteps so far: ${ctx.stepCount}\nConfidence: ${ctx.plannerConfidence}`,
        },
      ],
      maxTokens: 80,
      temperature: 0,
    });

    const parsed = JSON.parse(raw.trim()) as { escalate?: boolean; reason?: string };
    const decision: EscalationDecision = parsed.escalate ? "frontier" : "local";
    return { decision, reason: parsed.reason ?? "SLM verdict" };
  } catch {
    return { decision: "local", reason: "SLM verdict failed; defaulting to local" };
  }
}
