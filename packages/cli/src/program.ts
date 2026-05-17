import { Command } from "commander";
import { runBrainModels, runBrainStart, runBrainStats } from "./commands/brain.js";
import { runCacheClear, runCacheStats } from "./commands/cache.js";
import { runConfigLlmSet, runConfigLlmTest, runConfigShow } from "./commands/config.js";
import { runCoverageIngestCommand } from "./commands/coverage.js";
import { runDoctorCommand } from "./commands/doctor.js";
import { runErrorsIngestCommand } from "./commands/errors.js";
import { runFeaturesBuildCommand, runFeaturesListCommand } from "./commands/features.js";
import { runGenerateAgentsMdCommand } from "./commands/generate-agents-md.js";
import { runHistoryIngestCommand } from "./commands/history.js";
import { runIndexCommand, runStatusCommand, runWipeCommand } from "./commands/index.js";
import { runInitCommand } from "./commands/init.js";
import { runRunCommand } from "./commands/run.js";
import {
  runMemoryExportCommand,
  runMemoryIngestCommand,
  runMemoryPromoteCommand,
  runMemoryShowCommand,
} from "./commands/memory.js";
import { runRememberCommand } from "./commands/remember.js";
import { runServeCommand } from "./commands/serve.js";
import { runUpdateCommand } from "./commands/update.js";
import { runViewCommand } from "./commands/view.js";
import { printBanner } from "./ui.js";
import { PACKAGE_VERSION } from "./version.js";

export function buildProgram(): Command {
  const program = new Command();
  program
    .name("codegraph")
    .description("Live, queryable knowledge graph for your codebase")
    .version(PACKAGE_VERSION)
    .option("--verbose", "Print full stack traces on error")
    .hook("preAction", (thisCommand) => {
      // Promote `--verbose` to an env var so the top-level error handler in bin.ts can
      // pick it up without threading it through every command.
      const opts = thisCommand.optsWithGlobals();
      if (opts.verbose) process.env.CODEGRAPH_VERBOSE = "1";
    });

  // Print the banner on bare `codegraph` (no subcommand) and on `--help`.
  program.on("--help", () => {
    printBanner();
  });

  program
    .command("init")
    .description("Interactive setup wizard — LLM, credentials, index, MCP, client connect")
    .action(async () => {
      await runInitCommand();
    });

  program
    .command("run")
    .description("All-in-one: setup, index, serve, and optionally watch for changes")
    .argument("<path>", "Path to the repo root")
    .option("--watch", "Watch for file changes and re-index automatically")
    .option("--no-embed", "Skip embeddings (faster, no semantic search)")
    .option("--port <port>", "MCP server port (default 3748)", (v) => Number(v))
    .action(async (repoPath: string, opts: { watch?: boolean; embed?: boolean; port?: number }) => {
      await runRunCommand({
        repoPath,
        watch: opts.watch,
        noEmbed: opts.embed === false,
        ...(opts.port !== undefined ? { port: opts.port } : {}),
      });
    });

  program
    .command("index")
    .description("Parse a JS/TS repo into the local embedded graph")
    .argument("<path>", "Path to the repo root")
    .option("--no-embed", "Skip the embedding pass (faster, no LLM calls)")
    .option("--incremental", "Only re-index files that changed since last run")
    .action(async (repoPath: string, opts: { embed?: boolean; incremental?: boolean }) => {
      await runIndexCommand({ repoPath, noEmbed: opts.embed === false, incremental: opts.incremental });
    });

  program
    .command("status")
    .description("Show node/edge counts and embedding coverage for a repo")
    .argument("<path>", "Path to the repo root")
    .action(async (repoPath: string) => {
      await runStatusCommand({ repoPath });
    });

  program
    .command("serve")
    .description("Boot the local MCP server (default port 3748)")
    .option("--port <port>", "TCP port to bind", (v) => Number(v))
    .option("--host <host>", "Host to bind (default 127.0.0.1)")
    .option("--db-path <path>", "Override the embedded Kuzu graph directory")
    .action(async (opts: { port?: number; host?: string; dbPath?: string }) => {
      await runServeCommand({
        ...(opts.port !== undefined ? { port: opts.port } : {}),
        ...(opts.host !== undefined ? { host: opts.host } : {}),
        ...(opts.dbPath !== undefined ? { dbPath: opts.dbPath } : {}),
      });
    });

  program
    .command("view")
    .description("Open the graph viewer in the browser (requires codegraph serve to be running)")
    .option("--port <port>", "MCP server port to check (default 3748)", (v) => Number(v))
    .option("--host <host>", "MCP server host (default 127.0.0.1)")
    .action(async (opts: { port?: number; host?: string }) => {
      await runViewCommand({
        ...(opts.port !== undefined ? { port: opts.port } : {}),
        ...(opts.host !== undefined ? { host: opts.host } : {}),
      });
    });

  program
    .command("doctor")
    .description("Check environment, config, LLM credentials, and Kuzu DB health")
    .action(async () => {
      await runDoctorCommand();
    });

  program
    .command("update")
    .description("Check npm for a newer release and upgrade the global CLI")
    .option("--check", "Only show installed vs latest version; do not install")
    .option("--yes", "Skip confirmation and run npm install -g immediately")
    .option("--tag <tag>", "npm dist-tag to install (default: latest)", "latest")
    .action(async (opts: { check?: boolean; yes?: boolean; tag?: string }) => {
      await runUpdateCommand({
        check: opts.check === true,
        yes: opts.yes === true,
        ...(opts.tag !== undefined ? { tag: opts.tag } : {}),
      });
    });

  program
    .command("wipe")
    .description("Delete a single repo's slice (with [path]) or the entire on-disk graph")
    .argument("[path]", "Repo path. Omit to wipe the whole graph directory.")
    .option("--yes", "Skip the confirmation prompt", false)
    .action(async (repoPath: string | undefined, opts: { yes?: boolean }) => {
      await runWipeCommand({
        ...(repoPath ? { repoPath } : {}),
        yes: opts.yes === true,
      });
    });

  const generateCmd = program
    .command("generate")
    .description("Generate files from the graph (AGENTS.md, etc.)");
  generateCmd
    .command("agents-md")
    .description(
      "Synthesize an AGENTS.md from indexed features, entry points, and routes via LLM",
    )
    .argument("<path>", "Path to the repo root")
    .option("--output <file>", "Output file path (default: <repo>/AGENTS.md)")
    .option("--dry-run", "Print to stdout instead of writing a file")
    .action(
      async (
        repoPath: string,
        opts: { output?: string; dryRun?: boolean },
      ) => {
        await runGenerateAgentsMdCommand({
          repoPath,
          ...(opts.output ? { output: opts.output } : {}),
          dryRun: opts.dryRun === true,
        });
      },
    );

  const featuresCmd = program
    .command("features")
    .description("Build and inspect Louvain feature clusters");
  featuresCmd
    .command("build")
    .description(
      "Run Louvain community detection on the CALLS+IMPORTS graph, name each cluster with the " +
        "LLM, and write Feature nodes + BELONGS_TO_FEATURE edges into the graph",
    )
    .argument("<path>", "Path to the repo root")
    .option(
      "--min-size <n>",
      "Minimum cluster size to keep (default: 3)",
      (v) => Number(v),
    )
    .action(async (repoPath: string, opts: { minSize?: number }) => {
      await runFeaturesBuildCommand({
        repoPath,
        ...(opts.minSize !== undefined ? { minSize: opts.minSize } : {}),
      });
    });
  featuresCmd
    .command("list")
    .description("List all feature clusters stored in the graph for a repo")
    .argument("<path>", "Path to the repo root")
    .action(async (repoPath: string) => {
      await runFeaturesListCommand({ repoPath });
    });

  // Phase 2 Week 3 — git history
  const historyCmd = program
    .command("history")
    .description("Ingest and query git history in the graph");
  historyCmd
    .command("ingest")
    .description("Ingest git commit history for a repo (builds Commit/Author nodes + co-change edges)")
    .argument("<path>", "Path to the repo root")
    .option("--since <days>", "Number of days of history to ingest (default: 90)", (v) => Number(v))
    .action(async (repoPath: string, opts: { since?: number }) => {
      await runHistoryIngestCommand({
        repoPath,
        ...(opts.since !== undefined ? { sinceDays: opts.since } : {}),
      });
    });

  // Phase 2 Week 4 — coverage
  const coverageCmd = program
    .command("coverage")
    .description("Ingest code coverage data into the graph");
  coverageCmd
    .command("ingest")
    .description("Parse a coverage file (lcov.info, coverage-summary.json, cobertura.xml) and write coveragePct to symbols")
    .argument("<path>", "Path to the repo root")
    .argument("<coverage-file>", "Path to the coverage report file")
    .action(async (repoPath: string, coverageFile: string) => {
      await runCoverageIngestCommand({ repoPath, coveragePath: coverageFile });
    });

  // Phase 2 Week 4 — errors
  const errorsCmd = program
    .command("errors")
    .description("Ingest production error data into the graph");
  errorsCmd
    .command("ingest")
    .description("Fetch Sentry issues and write errorCount7d + ERRORED_IN edges")
    .argument("<path>", "Path to the repo root")
    .option("--sentry", "Fetch live from the Sentry API (needs SENTRY_AUTH_TOKEN/ORG/PROJECT env vars)")
    .option("--file <path>", "Path to a local Sentry JSON export")
    .option("--days <n>", "Look-back window in days (default: 7)", (v) => Number(v))
    .action(
      async (
        repoPath: string,
        opts: { sentry?: boolean; file?: string; days?: number },
      ) => {
        await runErrorsIngestCommand({
          repoPath,
          sentry: opts.sentry === true,
          ...(opts.file !== undefined ? { file: opts.file } : {}),
          ...(opts.days !== undefined ? { lookbackDays: opts.days } : {}),
        });
      },
    );

  // Phase 2 Week 5 — memory
  program
    .command("remember")
    .description("Capture an in-session lesson about a symbol")
    .argument("<path>", "Path to the repo root")
    .argument("<symbol>", "Symbol name (function, class, etc.)")
    .argument("<lesson>", "The lesson or note to capture")
    .option("--kind <kind>", "Memory kind: decision | gotcha | context (default: context)", "context")
    .action(
      async (
        repoPath: string,
        symbol: string,
        lesson: string,
        opts: { kind?: string },
      ) => {
        await runRememberCommand({
          repoPath,
          symbol,
          lesson,
          kind: (opts.kind as "decision" | "gotcha" | "context") ?? "context",
        });
      },
    );

  const memoryCmd = program
    .command("memory")
    .description("Manage agent chat memory (distillation, browsing, sharing)");
  memoryCmd
    .command("ingest")
    .description("Distil raw transcripts + MCP query log into Memory nodes in the graph")
    .argument("<path>", "Path to the repo root")
    .action(async (repoPath: string) => {
      await runMemoryIngestCommand({ repoPath });
    });
  memoryCmd
    .command("show")
    .description("Print memories linked to a symbol")
    .argument("<path>", "Path to the repo root")
    .argument("<symbol>", "Symbol name")
    .action(async (repoPath: string, symbol: string) => {
      await runMemoryShowCommand({ repoPath, symbol });
    });
  memoryCmd
    .command("promote")
    .description("Copy personal/home memories into the repo's .codegraph/memory/ for team sharing")
    .argument("<path>", "Path to the repo root")
    .action(async (repoPath: string) => {
      await runMemoryPromoteCommand({ repoPath });
    });
  memoryCmd
    .command("export")
    .description("Export all memories as a single Markdown document")
    .argument("<path>", "Path to the repo root")
    .option("--output <file>", "Output file path (default: <repo>/.codegraph/memory-export.md)")
    .action(async (repoPath: string, opts: { output?: string }) => {
      await runMemoryExportCommand({
        repoPath,
        ...(opts.output ? { outputPath: opts.output } : {}),
      });
    });

  const cacheCmd = program.command("cache").description("Manage the semantic answer cache");
  cacheCmd
    .command("stats")
    .description("Show semantic cache entry count and file path")
    .action(async () => {
      await runCacheStats();
    });
  cacheCmd
    .command("clear")
    .description("Delete all semantic cache entries")
    .action(async () => {
      await runCacheClear();
    });

  const brainCmd = program.command("brain").description("Local SLM orchestrator — cost tracking and model management");
  brainCmd
    .command("start")
    .description("Check local SLM status and show configuration")
    .argument("[path]", "Repo path (default: cwd)")
    .option("--port <port>", "Port hint for future daemon mode", (v) => Number(v))
    .action(async (repoPath?: string, opts: { port?: number } = {}) => {
      await runBrainStart({
        ...(repoPath ? { repoPath } : {}),
        ...(opts.port !== undefined ? { port: opts.port } : {}),
      });
    });
  brainCmd
    .command("stats")
    .description("Show cost savings and escalation rate for a repo")
    .argument("[path]", "Repo path (default: cwd)")
    .action(async (repoPath?: string) => {
      await runBrainStats({ ...(repoPath ? { repoPath } : {}) });
    });
  brainCmd
    .command("models")
    .description("List recommended SLM models; optionally install the recommended one via Ollama")
    .option("--install", "Pull the recommended model via `ollama pull` (requires Ollama running)")
    .action(async (opts: { install?: boolean }) => {
      await runBrainModels({ install: opts.install === true });
    });

  const configCmd = program.command("config").description("Manage ~/.codegraph/config.json");
  configCmd
    .command("show")
    .description("Print the resolved config")
    .action(async () => {
      await runConfigShow();
    });
  const llmCmd = configCmd.command("llm").description("Configure the LLM router");
  llmCmd
    .command("set [preset]")
    .description(
      "Set LLM preset: managed-stub | byo-openai | byo-anthropic | byo-google | local-ollama. Omit the preset to pick interactively.",
    )
    .action(async (preset?: string) => {
      await runConfigLlmSet(preset);
    });
  llmCmd
    .command("test")
    .description("Run a 5-token generation + 1 embedding call against the current config")
    .action(async () => {
      await runConfigLlmTest();
    });

  return program;
}
