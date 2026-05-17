/**
 * `codegraph brain` — local SLM orchestrator management CLI.
 *
 * Subcommands:
 *   start   — start the SLM orchestrator as a background service
 *   stats   — show cost savings and escalation rate
 *   models  — list recommended models and auto-install via Ollama
 */

import { execFile, spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import {
  type CostSummary,
  allRecipes,
  detectSystemRamGb,
  getCostSummary,
  recommendModel,
} from "@codegraph/slm-orchestrator";
import kleur from "kleur";
import ora from "ora";
import { loadConfig } from "../config-store.js";
import { detectOllama } from "../ollama.js";
import { repoIdFromPath } from "../repo-id.js";

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// brain start
// ---------------------------------------------------------------------------

export interface BrainStartOptions {
  repoPath?: string;
  port?: number;
}

export async function runBrainStart(opts: BrainStartOptions = {}): Promise<void> {
  const spinner = ora("Checking local SLM status…").start();

  const ollamaStatus = await detectOllama();
  if (ollamaStatus.status === "not-installed") {
    spinner.fail(
      kleur.red("Ollama is not installed. Run `codegraph brain models` to install it."),
    );
    process.exitCode = 1;
    return;
  }

  if (ollamaStatus.status === "installed-not-running") {
    spinner.warn(kleur.yellow("Ollama is installed but not running."));
    console.log(
      kleur.dim(
        "Start Ollama with: ollama serve\nThen re-run codegraph brain start.",
      ),
    );
    process.exitCode = 1;
    return;
  }

  const config = await loadConfig();
  const hasLocalTier = config.llm.localReasoning !== undefined;

  if (!hasLocalTier) {
    spinner.warn(
      kleur.yellow(
        "No localReasoning tier configured. The brain will fall back to your primary generation model.",
      ),
    );
    console.log(kleur.dim("Set a local model with: codegraph config llm set local-ollama"));
  } else {
    spinner.succeed(
      kleur.green(
        `Local SLM ready: ${config.llm.localReasoning?.model ?? "unknown"} via ${config.llm.localReasoning?.provider ?? "unknown"}`,
      ),
    );
  }

  const ramGb = await detectSystemRamGb();
  const recommended = recommendModel(ramGb);

  console.log();
  console.log(kleur.bold("SLM Orchestrator Status"));
  console.log(kleur.dim("─".repeat(40)));
  console.log(`  Local tier:     ${hasLocalTier ? kleur.green("configured") : kleur.yellow("fallback to primary")}`);
  console.log(`  Ollama:         ${kleur.green(ollamaStatus.status)}`);
  console.log(`  System RAM:     ${ramGb} GB`);
  console.log(`  Recommended:    ${kleur.cyan(recommended.ollamaTag)} — ${recommended.description}`);

  if (ollamaStatus.status === "ready") {
    const models = "models" in ollamaStatus ? ollamaStatus.models : [];
    console.log(`  Loaded models:  ${models.length > 0 ? models.join(", ") : kleur.dim("none")}`);
  }

  console.log();
  console.log(kleur.dim("The brain runs in-process via codegraph_plan / codegraph_execute MCP tools."));
  console.log(kleur.dim("Use `codegraph serve` to start the MCP server that exposes these tools."));
}

// ---------------------------------------------------------------------------
// brain stats
// ---------------------------------------------------------------------------

export interface BrainStatsOptions {
  repoPath?: string;
}

export async function runBrainStats(opts: BrainStatsOptions = {}): Promise<void> {
  const repoPath = opts.repoPath ?? process.cwd();
  const repoId = repoIdFromPath(repoPath);
  const spinner = ora(`Loading cost log for ${repoId}…`).start();

  let summary: CostSummary;
  try {
    summary = await getCostSummary(repoId);
    spinner.stop();
  } catch (err) {
    spinner.fail("Failed to load cost log");
    console.error(err);
    process.exitCode = 1;
    return;
  }

  const total = summary.frontierCalls + summary.localCalls;
  if (total === 0) {
    console.log(kleur.dim("No cost records yet. Use codegraph_plan / codegraph_execute to generate some."));
    return;
  }

  console.log();
  console.log(kleur.bold("Brain Cost Summary"));
  console.log(kleur.dim("─".repeat(40)));
  console.log(`  Repo:              ${repoId}`);
  console.log(`  Last updated:      ${summary.lastUpdated}`);
  console.log();
  console.log(`  Total calls:       ${total}`);
  console.log(`  Local (free):      ${summary.localCalls} (${summary.localPct}%)`);
  console.log(`  Frontier (paid):   ${summary.frontierCalls}`);
  console.log();
  console.log(`  Frontier cost:     $${summary.frontierCostUsd.toFixed(4)}`);
  console.log(`  Baseline (all-frontier): $${summary.baselineCostUsd.toFixed(4)}`);
  console.log(
    `  Saved:             ${kleur.green(`$${summary.savedUsd.toFixed(4)}`)} (${summary.localPct}% of calls handled locally)`,
  );
  console.log();

  if (summary.savedUsd > 0.01) {
    console.log(
      kleur.green().bold(
        `🧠 The local SLM saved you ~$${summary.savedUsd.toFixed(2)} compared to running everything through a frontier model.`,
      ),
    );
  } else {
    console.log(kleur.dim("Run more tasks via codegraph_plan/execute to see savings accumulate."));
  }
}

// ---------------------------------------------------------------------------
// brain models
// ---------------------------------------------------------------------------

export async function runBrainModels(opts: { install?: boolean } = {}): Promise<void> {
  const ramGb = await detectSystemRamGb();
  const recommended = recommendModel(ramGb);
  const recipes = allRecipes();

  console.log();
  console.log(kleur.bold("Available SLM Models"));
  console.log(kleur.dim("─".repeat(60)));
  console.log(kleur.dim(`  Detected RAM: ${ramGb} GB`));
  console.log();

  for (const recipe of recipes) {
    const fits = recipe.minRamGb <= ramGb;
    const isRec = recipe.ollamaTag === recommended.ollamaTag;
    const prefix = isRec ? kleur.green("→") : " ";
    const tag = isRec ? kleur.green().bold(recipe.ollamaTag) : fits ? recipe.ollamaTag : kleur.dim(recipe.ollamaTag);
    console.log(`  ${prefix} ${tag.padEnd(28)} ${recipe.description}`);
  }

  console.log();
  console.log(kleur.bold(`Recommended for your machine: ${kleur.cyan(recommended.ollamaTag)}`));
  console.log();

  const ollamaStatus = await detectOllama();

  if (ollamaStatus.status === "not-installed") {
    console.log(kleur.yellow("Ollama is not installed."));
    console.log(kleur.dim("Install it from: https://ollama.com"));
    console.log(kleur.dim("Then run: codegraph brain models --install"));
    return;
  }

  if (ollamaStatus.status === "installed-not-running") {
    console.log(kleur.yellow("Ollama is installed but not running. Start it with: ollama serve"));
    return;
  }

  // Ollama is running
  if (opts.install) {
    await pullModel(recommended.ollamaTag);
    return;
  }

  const loadedModels = "models" in ollamaStatus ? ollamaStatus.models : [];
  const isLoaded = loadedModels.some((m) => m.startsWith(recommended.ollamaTag.split(":")[0]!));

  if (isLoaded) {
    console.log(kleur.green(`✓ ${recommended.ollamaTag} is already installed.`));
  } else {
    console.log(
      kleur.yellow(`${recommended.ollamaTag} is not yet pulled.`),
    );
    console.log(
      kleur.dim(`Run: codegraph brain models --install  (or: ollama pull ${recommended.ollamaTag})`),
    );
  }
}

async function pullModel(ollamaTag: string): Promise<void> {
  console.log(kleur.bold(`Pulling ${ollamaTag} via Ollama…`));
  console.log(kleur.dim("This may take several minutes depending on your connection."));
  console.log();

  return new Promise((resolve, reject) => {
    const child = spawn("ollama", ["pull", ollamaTag], { stdio: "inherit" });
    child.on("error", (err) => {
      console.error(kleur.red(`Failed to run ollama pull: ${err.message}`));
      reject(err);
    });
    child.on("exit", (code) => {
      if (code === 0) {
        console.log();
        console.log(kleur.green(`✓ ${ollamaTag} pulled successfully.`));
        console.log(
          kleur.dim(
            `Set it as your local tier: codegraph config llm set local-ollama`,
          ),
        );
        resolve();
      } else {
        reject(new Error(`ollama pull exited with code ${code}`));
      }
    });
  });
}
