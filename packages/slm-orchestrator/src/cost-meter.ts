/**
 * Cost meter — tracks token usage and estimates cost savings from using the
 * local SLM tier instead of a frontier model.
 *
 * Storage: `~/.codegraph/memory/<repoId>/cost-log.jsonl`
 * Each line is a CostRecord. The summary is computed by replaying the log.
 */

import { appendFile, mkdir, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type Tier = "local" | "frontier";

export interface CostRecord {
  ts: number;
  tier: Tier;
  model: string;
  tokensIn: number;
  tokensOut: number;
  /** Estimated cost in USD, computed from MODEL_PRICES. */
  estimatedCostUsd: number;
  /** Optional tool/task name for grouping. */
  label?: string;
}

export interface CostSummary {
  /** Total frontier-model calls recorded. */
  frontierCalls: number;
  /** Total local-model calls recorded. */
  localCalls: number;
  /** Total tokens sent to frontier models. */
  frontierTokensIn: number;
  frontierTokensOut: number;
  /** Estimated USD spent on frontier models. */
  frontierCostUsd: number;
  /** Estimated USD that *would have been* spent if all calls used the frontier model. */
  baselineCostUsd: number;
  /** baselineCostUsd - frontierCostUsd (i.e. how much the local tier saved). */
  savedUsd: number;
  /** Percentage of calls handled locally. */
  localPct: number;
  /** ISO timestamp of the most recent record. */
  lastUpdated: string;
}

// ---------------------------------------------------------------------------
// Model price table (USD per 1M tokens, input/output)
// ---------------------------------------------------------------------------

interface ModelPrice {
  inputPer1M: number;
  outputPer1M: number;
}

const MODEL_PRICES: Record<string, ModelPrice> = {
  "gpt-4o": { inputPer1M: 5.0, outputPer1M: 15.0 },
  "gpt-4o-mini": { inputPer1M: 0.15, outputPer1M: 0.6 },
  "claude-3-5-haiku-latest": { inputPer1M: 0.8, outputPer1M: 4.0 },
  "claude-3-5-sonnet-latest": { inputPer1M: 3.0, outputPer1M: 15.0 },
  "gemini-1.5-flash-latest": { inputPer1M: 0.075, outputPer1M: 0.3 },
  "gemini-1.5-pro-latest": { inputPer1M: 1.25, outputPer1M: 5.0 },
  // Local models — zero marginal cost
  "qwen2.5-coder:1.5b": { inputPer1M: 0, outputPer1M: 0 },
  "qwen2.5-coder:7b": { inputPer1M: 0, outputPer1M: 0 },
  "qwen2.5-coder:14b": { inputPer1M: 0, outputPer1M: 0 },
  "phi3:mini": { inputPer1M: 0, outputPer1M: 0 },
} as const;

/** Baseline frontier model used for the "what-if all-frontier" calculation. */
const BASELINE_FRONTIER_MODEL = "gpt-4o-mini";

// ---------------------------------------------------------------------------
// Cost estimation
// ---------------------------------------------------------------------------

export function estimateCost(model: string, tokensIn: number, tokensOut: number): number {
  const price = MODEL_PRICES[model] ?? MODEL_PRICES[BASELINE_FRONTIER_MODEL]!;
  return (tokensIn / 1_000_000) * price.inputPer1M + (tokensOut / 1_000_000) * price.outputPer1M;
}

export function baselineCost(tokensIn: number, tokensOut: number): number {
  return estimateCost(BASELINE_FRONTIER_MODEL, tokensIn, tokensOut);
}

// ---------------------------------------------------------------------------
// Storage helpers
// ---------------------------------------------------------------------------

function costLogPath(repoId: string): string {
  return path.join(os.homedir(), ".codegraph", "memory", repoId, "cost-log.jsonl");
}

export async function appendCostRecord(repoId: string, record: CostRecord): Promise<void> {
  const logPath = costLogPath(repoId);
  await mkdir(path.dirname(logPath), { recursive: true });
  await appendFile(logPath, `${JSON.stringify(record)}\n`, "utf8");
}

export async function readCostRecords(repoId: string): Promise<CostRecord[]> {
  const logPath = costLogPath(repoId);
  try {
    const raw = await readFile(logPath, "utf8");
    return raw
      .split("\n")
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as CostRecord);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Summary computation
// ---------------------------------------------------------------------------

export function computeSummary(records: CostRecord[]): CostSummary {
  if (records.length === 0) {
    return {
      frontierCalls: 0,
      localCalls: 0,
      frontierTokensIn: 0,
      frontierTokensOut: 0,
      frontierCostUsd: 0,
      baselineCostUsd: 0,
      savedUsd: 0,
      localPct: 0,
      lastUpdated: new Date().toISOString(),
    };
  }

  let frontierCalls = 0;
  let localCalls = 0;
  let frontierTokensIn = 0;
  let frontierTokensOut = 0;
  let frontierCostUsd = 0;
  let baselineCostUsdAcc = 0;

  for (const r of records) {
    if (r.tier === "frontier") {
      frontierCalls++;
      frontierTokensIn += r.tokensIn;
      frontierTokensOut += r.tokensOut;
      frontierCostUsd += r.estimatedCostUsd;
      baselineCostUsdAcc += r.estimatedCostUsd;
    } else {
      localCalls++;
      // What would this have cost at frontier prices?
      baselineCostUsdAcc += baselineCost(r.tokensIn, r.tokensOut);
    }
  }

  const total = frontierCalls + localCalls;
  const localPct = total > 0 ? Math.round((localCalls / total) * 100) : 0;
  const savedUsd = baselineCostUsdAcc - frontierCostUsd;

  const timestamps = records.map((r) => r.ts).filter(Boolean);
  const maxTs = timestamps.length > 0 ? Math.max(...timestamps) : Date.now();

  return {
    frontierCalls,
    localCalls,
    frontierTokensIn,
    frontierTokensOut,
    frontierCostUsd: Math.round(frontierCostUsd * 10000) / 10000,
    baselineCostUsd: Math.round(baselineCostUsdAcc * 10000) / 10000,
    savedUsd: Math.round(savedUsd * 10000) / 10000,
    localPct,
    lastUpdated: new Date(maxTs).toISOString(),
  };
}

export async function getCostSummary(repoId: string): Promise<CostSummary> {
  const records = await readCostRecords(repoId);
  return computeSummary(records);
}
