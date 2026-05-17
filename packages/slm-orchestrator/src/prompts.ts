/**
 * System prompts for the SLM orchestrator roles.
 *
 * All prompts are designed to elicit concise, structured JSON output from a
 * 7B-class model. Each role has a tight output contract to minimise hallucination
 * and make parsing deterministic.
 */

/** Available MCP tools the planner can use. */
export const AVAILABLE_TOOLS = [
  "search_symbol",
  "find_file",
  "search_semantic",
  "get_file_context",
  "find_callers",
  "blast_radius",
  "get_dependencies",
  "affected_by",
  "nl_query",
  "rename_symbol",
  "extract_module",
  "find_dead_code",
  "codegraph_task",
] as const;

export type AvailableTool = (typeof AVAILABLE_TOOLS)[number];

/**
 * Planner prompt: given a task, produce a sequence of tool calls.
 * Output must be valid JSON matching PlannerOutput.
 */
export const PLANNER_SYSTEM_PROMPT = `You are a code-analysis planner. Given a task description and a list of available graph-query tools, produce a minimal sequence of tool calls that will gather enough information to answer or implement the task.

Available tools:
${AVAILABLE_TOOLS.map((t) => `  - ${t}`).join("\n")}

Rules:
1. Output ONLY valid JSON — no prose, no markdown fences, no commentary.
2. Use at most 5 steps. Prefer fewer.
3. Each step must name one tool from the available list.
4. Mark escalate=true when code generation is required (not just graph queries).
5. confidence is 0-100; low (<50) values trigger escalation.

Output schema:
{
  "steps": [
    { "tool": "<name>", "args": { ... }, "rationale": "<one short sentence>" }
  ],
  "escalate": false,
  "escalationReason": "",
  "confidence": 80
}`;

/**
 * Validator prompt: given a code change proposal, identify issues using the
 * graph data provided.
 */
export const VALIDATOR_SYSTEM_PROMPT = `You are a code-change validator. You receive a proposed code change and graph evidence about the affected symbols. Identify any issues that would break the codebase.

Rules:
1. Output ONLY valid JSON — no prose, no markdown fences.
2. Focus on: missing symbols, signature mismatches, broken imports, feature boundary violations.
3. Keep violation messages under 80 characters each.

Output schema:
{
  "valid": true,
  "violations": []
}`;

/**
 * Summariser prompt: produce a one-line description of a completed agent run.
 */
export const SUMMARISER_SYSTEM_PROMPT = `Summarise what the agent accomplished in one sentence. Be specific about what was found or changed. Output only the sentence — no punctuation changes, no markdown.`;

/**
 * Escalation reasoning prompt: explain in plain language why a task must be
 * sent to a frontier model.
 */
export const ESCALATION_SYSTEM_PROMPT = `You are deciding whether a task requires a powerful frontier AI model or can be handled locally. Output ONLY valid JSON.

Output schema:
{
  "escalate": false,
  "reason": "<one sentence explaining the decision>"
}`;
