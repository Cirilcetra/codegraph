import { Command } from "commander";
import { runCacheClear, runCacheStats } from "./commands/cache.js";
import { runConfigLlmSet, runConfigLlmTest, runConfigShow } from "./commands/config.js";
import { runDoctorCommand } from "./commands/doctor.js";
import { runIndexCommand, runStatusCommand, runWipeCommand } from "./commands/index.js";
import { runInitCommand } from "./commands/init.js";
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
    .command("index")
    .description("Parse a JS/TS repo into the local embedded graph")
    .argument("<path>", "Path to the repo root")
    .option("--no-embed", "Skip the embedding pass (faster, no LLM calls)")
    .action(async (repoPath: string, opts: { embed?: boolean }) => {
      await runIndexCommand({ repoPath, noEmbed: opts.embed === false });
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
