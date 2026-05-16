import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { confirm, input, password, select } from "@inquirer/prompts";
import { createLlmRouter, namespaceLabel } from "@codegraph/llm-router";
import { resolveServerConfig } from "@codegraph/mcp-server";
import { LLM_PRESETS } from "@codegraph/shared";
import boxen from "boxen";
import kleur from "kleur";
import { configPath, loadConfig, saveConfig } from "../config-store.js";
import { detectOllama, LOCAL_MODELS } from "../ollama.js";
import { makeSpinner, printBanner } from "../ui.js";

const TOTAL_STEPS = 6;

/**
 * Interactive onboarding wizard. Walks a brand-new user from "I just installed codegraph"
 * to "my AI assistant is calling MCP tools against my repo" without forcing them to
 * read README files. Designed to be the first command we point new users at.
 *
 * Flow: welcome → env check → LLM setup → live credential test → optional index →
 * MCP server boot instructions → AI client config with real bearer token → celebrate.
 */
export async function runInitCommand(): Promise<void> {
  printWelcome();
  const start = await confirm({ message: "Ready to get started?", default: true });
  if (!start) {
    console.log(kleur.dim("Aborted. Run `codegraph init` again any time."));
    return;
  }

  runEnvCheck();
  await runLlmSetup();
  await runLiveTest();
  await runIndexStep();
  const bearerToken = await runServeStep();
  await runClientStep(bearerToken);
  await runCelebration();
}

function printWelcome(): void {
  printBanner();
  const description = [
    kleur.bold("CodeGraph") +
      " parses your JS/TS repo with tree-sitter, stores nodes (Function, Class,",
    "Route…) and edges (CALLS, IMPORTS, RENDERS…) in an embedded Kuzu graph with",
    "vector embeddings, then runs a local MCP server your AI assistant can call.",
    "",
    kleur.dim("This wizard will:"),
    `  ${kleur.cyan("1.")} Configure an LLM provider (cloud or local)`,
    `  ${kleur.cyan("2.")} Verify your credentials with a live round-trip`,
    `  ${kleur.cyan("3.")} Index this repo into the graph`,
    `  ${kleur.cyan("4.")} Show you how to boot the MCP server`,
    `  ${kleur.cyan("5.")} Print a copy-paste config for your AI client`,
  ].join("\n");
  process.stdout.write(
    `${boxen(description, {
      padding: 1,
      margin: { top: 0, bottom: 1, left: 0, right: 0 },
      borderStyle: "round",
      borderColor: "cyan",
      title: kleur.bold("Welcome"),
      titleAlignment: "left",
    })}\n`,
  );
}

function stepHeader(n: number, label: string): void {
  console.log();
  console.log(
    kleur.cyan(`──── Step ${n}/${TOTAL_STEPS}: ${kleur.bold(label)} ${"─".repeat(Math.max(4, 40 - label.length))}`),
  );
}

function runEnvCheck(): void {
  stepHeader(1, "Environment check");
  const version = process.versions.node;
  const major = Number(version.split(".")[0] ?? 0);
  if (major < 20) {
    console.log(`${kleur.red("✗")}  node version  v${version} ${kleur.red("(codegraph requires >= 20)")}`);
    throw new Error(`Node ${version} is too old; install Node 20+ and re-run \`codegraph init\`.`);
  }
  console.log(`${kleur.green("✓")}  node version  ${kleur.dim(`v${version}`)}`);
}

/**
 * Two-level LLM selection: local-zero-cost vs cloud. The local path drives a full
 * Ollama detection and guided setup flow; cloud mirrors the original behaviour.
 */
async function runLlmSetup(): Promise<void> {
  stepHeader(2, "LLM setup");

  const mode = await select({
    message: "How would you like to power CodeGraph?",
    choices: [
      {
        name: "Local, zero cost",
        value: "local",
        description:
          "Runs entirely on your laptop. No API keys. Uses Ollama (guided install).",
      },
      {
        name: "Cloud provider",
        value: "cloud",
        description: "OpenAI, Anthropic, or Google. Better quality, requires an API key.",
      },
    ],
  });

  if (mode === "local") {
    await setupLocalOllama();
  } else {
    await setupCloudProvider();
  }
}

/**
 * Detects Ollama state and guides the user through whichever recovery path is needed:
 * install, start, or model pull. Falls back to a custom-URL or cloud escape hatch if
 * the user can't or doesn't want to run Ollama.
 */
async function setupLocalOllama(): Promise<void> {
  const spinner = makeSpinner("Detecting Ollama").start();
  let detection = await detectOllama();
  spinner.stop();

  // ── Not installed ──────────────────────────────────────────────────────────
  if (detection.status === "not-installed") {
    console.log();
    console.log(kleur.yellow("  Ollama is not installed."));
    console.log(`  ${kleur.cyan("→")} Install from: ${kleur.underline("https://ollama.com")}`);
    console.log(`  ${kleur.dim("  Then run: ollama serve")}`);
    openUrl("https://ollama.com");

    const next = await select({
      message: "What would you like to do?",
      choices: [
        { name: "I just installed it — detect again", value: "retry" },
        { name: "Use a custom local server (llama.cpp, LM Studio, vLLM…)", value: "custom" },
        { name: "Switch to a cloud provider instead", value: "cloud" },
        { name: "Skip for now (configure LLM later)", value: "skip" },
      ],
    });
    if (next === "retry") { await setupLocalOllama(); return; }
    if (next === "custom") { await setupCustomUrl(); return; }
    if (next === "cloud") { await setupCloudProvider(); return; }
    console.log(kleur.yellow("! Skipped. Run `codegraph config llm set` to configure later."));
    return;
  }

  // ── Installed but daemon not running ──────────────────────────────────────
  if (detection.status === "installed-not-running") {
    console.log();
    console.log(kleur.yellow("  Ollama is installed but not running."));
    console.log(`  Start it in another terminal: ${kleur.cyan("ollama serve")}`);

    while (true) {
      const next = await select({
        message: "What would you like to do?",
        choices: [
          { name: "Retry (I started ollama serve)", value: "retry" },
          { name: "Use a custom local server (llama.cpp, LM Studio, vLLM…)", value: "custom" },
          { name: "Switch to a cloud provider instead", value: "cloud" },
          { name: "Skip for now (configure LLM later)", value: "skip" },
        ],
      });
      if (next === "custom") { await setupCustomUrl(); return; }
      if (next === "cloud") { await setupCloudProvider(); return; }
      if (next === "skip") {
        console.log(kleur.yellow("! Skipped. Run `codegraph config llm set` to configure later."));
        return;
      }
      const retrySpinner = makeSpinner("Checking Ollama").start();
      detection = await detectOllama();
      retrySpinner.stop();
      if (detection.status === "ready" || detection.status === "running-no-models") break;
      console.log(kleur.red("  ✗  Ollama still not reachable on :11434."));
    }
  }

  // ── Running but required models missing — pull them ───────────────────────
  if (detection.status === "running-no-models") {
    console.log(kleur.dim(`  Ollama is running. Pulling required models…`));
    try {
      await pullOllamaModels();
    } catch (err) {
      console.log(
        kleur.yellow(`! Pull failed: ${err instanceof Error ? err.message : String(err)}`),
      );
      console.log(kleur.dim("  You can pull manually: ollama pull qwen2.5-coder:1.5b && ollama pull nomic-embed-text"));
    }
  }

  if (detection.status === "ready") {
    console.log(`${kleur.green("✓")}  Ollama ready, required models present`);
  }

  // ── Save preset ───────────────────────────────────────────────────────────
  const config = await loadConfig();
  const lookup = LLM_PRESETS["local-ollama"]!;
  config.llm = { ...config.llm, ...lookup };
  config.llm.baseUrl = undefined;
  await saveConfig(config);
  console.log(`${kleur.green("✓")}  preset saved   ${kleur.dim('"local-ollama" → ' + configPath())}`);
  console.log(`${kleur.dim("   namespace     ")}${namespaceLabel(config.llm)}`);
}

/** Pull the two required Ollama models, streaming progress directly to the terminal. */
async function pullOllamaModels(): Promise<void> {
  for (const model of [LOCAL_MODELS.generation, LOCAL_MODELS.embeddings]) {
    console.log(kleur.dim(`  pulling ${model}…`));
    await new Promise<void>((resolve, reject) => {
      const child = spawn("ollama", ["pull", model], { stdio: "inherit" });
      child.on("error", (err) =>
        reject(new Error(`Failed to spawn ollama: ${err.message}`)),
      );
      child.on("exit", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`ollama pull ${model} exited with code ${code}`));
      });
    });
  }
  console.log(`${kleur.green("✓")}  models ready`);
}

/**
 * Escape hatch: prompt for a base URL and model names for any OpenAI-compatible local
 * server (llama.cpp server, LM Studio, vLLM, LocalAI). Saves the
 * local-openai-compatible preset with the user-supplied values.
 */
async function setupCustomUrl(): Promise<void> {
  console.log();
  console.log(kleur.dim("  Compatible servers: llama.cpp server, LM Studio, vLLM, LocalAI"));
  console.log(kleur.dim("  Make sure your server exposes /v1/chat/completions and /v1/embeddings"));
  console.log();

  const baseUrl = await input({
    message: "Server base URL:",
    default: "http://localhost:8080/v1",
    validate: (v) =>
      v.trim().startsWith("http") ? true : "Must be an http(s) URL",
  });

  const genModel = await input({
    message: "Generation model name (as loaded in your server):",
    default: "qwen2.5-coder",
  });

  const embedModel = await input({
    message: "Embedding model name:",
    default: "nomic-embed-text",
  });

  const lookup = LLM_PRESETS["local-openai-compatible"]!;
  const config = await loadConfig();
  config.llm = {
    ...config.llm,
    ...lookup,
    generation: { provider: "openai", model: genModel.trim() },
    embeddings: { provider: "openai", model: embedModel.trim(), dimension: 768 },
    baseUrl: baseUrl.trim(),
  };
  await saveConfig(config);

  console.log();
  console.log(
    `${kleur.green("✓")}  preset saved   ${kleur.dim('"local-openai-compatible" → ' + configPath())}`,
  );
  console.log(`${kleur.dim("   base URL      ")}${kleur.dim(baseUrl.trim())}`);
  console.log(
    kleur.dim(
      "  Tip: edit ~/.codegraph/config.json to adjust embeddings.dimension if your model differs from 768.",
    ),
  );
}

/** Cloud provider sub-picker. Applies the chosen preset and prompts for the API key. */
async function setupCloudProvider(): Promise<void> {
  const preset = await select({
    message: "Which cloud provider?",
    choices: [
      {
        name: "OpenAI",
        value: "byo-openai",
        description: "gpt-4o-mini + text-embedding-3-small",
      },
      {
        name: "Anthropic",
        value: "byo-anthropic",
        description: "claude-3-5-haiku (gen) + OpenAI text-embedding-3-small (embed)",
      },
      {
        name: "Google",
        value: "byo-google",
        description: "gemini-1.5-flash + text-embedding-004",
      },
    ],
  });

  const lookup = LLM_PRESETS[preset];
  if (!lookup) throw new Error(`Unknown preset "${preset}".`);

  const config = await loadConfig();
  config.llm = { ...config.llm, ...lookup };
  config.llm.baseUrl = undefined;
  await saveConfig(config);

  console.log();
  console.log(`${kleur.green("✓")}  preset saved   ${kleur.dim(`"${preset}" → ${configPath()}`)}`);
  console.log(`${kleur.dim("   namespace     ")}${namespaceLabel(config.llm)}`);

  if (preset === "byo-anthropic") {
    console.log();
    console.log(kleur.yellow("Note: Anthropic has no embedding API, so codegraph uses OpenAI embeddings."));
    console.log(kleur.yellow("You'll need both ANTHROPIC_API_KEY and OPENAI_API_KEY set."));
    await promptApiKey("ANTHROPIC_API_KEY");
    await promptApiKey("OPENAI_API_KEY");
    return;
  }

  const envVar = apiKeyEnvVarFor(preset);
  if (envVar) await promptApiKey(envVar);
}

/** Open a URL in the default browser without blocking. */
function openUrl(url: string): void {
  const cmd =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "start"
        : "xdg-open";
  const child = spawn(cmd, [url], { detached: true, stdio: "ignore" });
  child.unref();
}

function apiKeyEnvVarFor(preset: string): string | null {
  if (preset === "byo-openai" || preset === "managed-stub") return "OPENAI_API_KEY";
  if (preset === "byo-anthropic") return "ANTHROPIC_API_KEY";
  if (preset === "byo-google") return "GOOGLE_GENERATIVE_AI_API_KEY";
  return null;
}

/**
 * Hidden-input prompt for a single API key env var. We never persist the key to disk;
 * shell env vars stay the right place for secrets. If the user opts to provide a value,
 * we set it in `process.env` for the current process (so the live test + index work
 * immediately) and also print the `export` line so they can persist it themselves.
 */
async function promptApiKey(envVar: string): Promise<void> {
  console.log();
  if (process.env[envVar]) {
    console.log(`${kleur.green("✓")}  ${envVar} ${kleur.dim("already set in this shell")}`);
    return;
  }
  const provide = await confirm({
    message: `${envVar} is not set. Provide it now? (input will be hidden)`,
    default: true,
  });
  if (!provide) {
    console.log(
      kleur.yellow(`! Skipped. Export ${envVar} before \`codegraph index\` or \`codegraph serve\`.`),
    );
    return;
  }
  const value = await password({ message: `${envVar}`, mask: "*" });
  if (!value) {
    console.log(kleur.yellow(`! Empty value — skipping ${envVar}.`));
    return;
  }
  process.env[envVar] = value;
  console.log();
  console.log(kleur.dim("Add this to your ~/.zshrc or ~/.bashrc so it persists:"));
  console.log(`  ${kleur.cyan(`export ${envVar}=${maskTail(value)}`)}`);
}

/** Show only the last 4 chars of a secret, masking the rest, for the displayed export line. */
function maskTail(value: string): string {
  if (value.length <= 8) return "*".repeat(value.length);
  return `${"*".repeat(value.length - 4)}${value.slice(-4)}`;
}

/**
 * Live round-trip against the configured LLM. Same logic as `config llm test` but with
 * a retry loop so the user can fix credentials in another terminal and retry without
 * restarting the wizard.
 */
async function runLiveTest(): Promise<void> {
  stepHeader(3, "Verify credentials");
  while (true) {
    const config = await loadConfig();
    console.log(
      kleur.dim(
        `  testing ${config.llm.generation.provider}:${config.llm.generation.model} + ${config.llm.embeddings.provider}:${config.llm.embeddings.model}`,
      ),
    );
    const spinner = makeSpinner("Calling provider").start();
    try {
      const router = await createLlmRouter({ config: config.llm });
      const result = await router.selfTest();
      spinner.succeed("LLM provider reachable");
      console.log(
        kleur.dim(
          `   embed=${result.embedLatencyMs}ms gen=${result.generateLatencyMs}ms dims=${result.embedDims}`,
        ),
      );
      return;
    } catch (err) {
      spinner.fail("LLM provider unreachable");
      console.log(kleur.red(`   ${err instanceof Error ? err.message : String(err)}`));

      const choice = await select({
        message: "What now?",
        choices: [
          { name: "Retry (I'll fix it in another terminal)", value: "retry" },
          { name: "Skip — set up LLM later", value: "skip" },
        ],
      });
      if (choice === "skip") {
        console.log(
          kleur.yellow(
            "! Continuing without a verified LLM. Embeddings and semantic search will fail until you fix this.",
          ),
        );
        return;
      }
    }
  }
}

/**
 * Optional: index the current working directory.
 *
 * We deliberately spawn `codegraph index <cwd>` as a child process rather than calling
 * `runIndexCommand()` in-process. Kuzu's Node.js bindings (0.11.x) attach N-API
 * finalizers to the Database/Connection handles and rely on a process-exit hook for
 * final cleanup. When we kept indexing in-process, those finalizers ran on libuv
 * worker threads while the next inquirer prompt grabbed stdin in raw mode, racing
 * with readline and SIGSEGV'ing the wizard. Running indexing in a child isolates
 * Kuzu's lifecycle entirely — the child dies, Kuzu cleans up safely with no stdin
 * to fight over, and the parent wizard's terminal stays untouched.
 */
async function runIndexStep(): Promise<void> {
  stepHeader(4, "Index this repo");
  const cwd = process.cwd();
  const display = abbreviateHome(cwd);
  const yes = await confirm({
    message: `Index the current directory (${display}) now?`,
    default: true,
  });
  if (!yes) {
    console.log(kleur.dim("Skipped. Run this when ready:"));
    console.log(`  ${kleur.cyan(`codegraph index ${display}`)}`);
    return;
  }
  console.log();

  const binPath = resolveBinPath();
  try {
    await spawnIndex(binPath, cwd);
  } catch (err) {
    console.log();
    console.log(
      kleur.yellow(
        `! Index failed: ${err instanceof Error ? err.message : String(err)}`,
      ),
    );
    console.log(
      kleur.dim("   You can retry later with `codegraph index <path>`. Continuing wizard."),
    );
  }
}

/**
 * Locate the codegraph CLI binary. When the wizard is running, `process.argv[1]` is the
 * resolved path to `dist/bin.js` (Node resolves the npm bin shim symlink before exec).
 * Fall back to a relative lookup from this module's location when argv[1] isn't a real
 * file (e.g. during weird launchers). Both paths land on the same `dist/bin.js`.
 */
function resolveBinPath(): string {
  if (process.argv[1] && path.isAbsolute(process.argv[1])) return process.argv[1];
  return fileURLToPath(new URL("./bin.js", import.meta.url));
}

function spawnIndex(binPath: string, repoPath: string): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [binPath, "index", repoPath], {
      stdio: "inherit",
      env: process.env,
    });
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      if (signal) {
        reject(new Error(`codegraph index terminated by signal ${signal}`));
        return;
      }
      if (code !== 0) {
        reject(new Error(`codegraph index exited with code ${code}`));
        return;
      }
      resolvePromise();
    });
  });
}

/**
 * MCP server step. Doesn't actually start the server (the user needs it running in a
 * separate terminal so `codegraph init` can keep prompting). Generates/reads the bearer
 * token so we can show the real value in the next step's config snippet.
 */
async function runServeStep(): Promise<string> {
  stepHeader(5, "Boot the MCP server");

  const { config: serverConfig, created } = await resolveServerConfig({});
  if (created) {
    console.log(kleur.dim("  generated a new bearer token for this machine"));
  }

  const url = `http://${serverConfig.host}:${serverConfig.port}/mcp`;
  const body = [
    "Open a " + kleur.bold("new terminal") + " and run:",
    "",
    `    ${kleur.cyan("codegraph serve")}`,
    "",
    kleur.dim("Expected output:"),
    kleur.dim(`    codegraph mcp listening on ${url}`),
    "",
    kleur.dim("Keep that terminal running while you use CodeGraph."),
  ].join("\n");
  process.stdout.write(
    `${boxen(body, {
      padding: { top: 0, bottom: 0, left: 2, right: 2 },
      margin: { top: 1, bottom: 1, left: 0, right: 0 },
      borderStyle: "round",
      borderColor: "cyan",
      title: kleur.bold("Start the server"),
      titleAlignment: "left",
    })}\n`,
  );

  await confirm({
    message: "Done — the server is running in another terminal?",
    default: true,
  });
  return serverConfig.bearerToken;
}

/**
 * Client selector + filled-in config snippet. The bearer token is the real resolved
 * value, so the user can copy-paste verbatim without hunting in `config.json`.
 */
async function runClientStep(bearerToken: string): Promise<void> {
  stepHeader(6, "Connect your AI client");

  const url = "http://127.0.0.1:3748/mcp";

  const client = await select({
    message: "Which AI client are you connecting?",
    choices: [
      { name: "Cursor", value: "cursor" },
      { name: "Claude Code", value: "claude" },
      { name: "Windsurf", value: "windsurf" },
      { name: "Skip for now", value: "skip" },
    ],
  });

  if (client === "skip") {
    console.log(
      kleur.dim("Skipped. See docs/clients.md for per-client configuration when ready."),
    );
    return;
  }

  if (client === "cursor") {
    const snippet = JSON.stringify(
      {
        mcpServers: {
          codegraph: {
            url,
            headers: { Authorization: `Bearer ${bearerToken}` },
          },
        },
      },
      null,
      2,
    );
    const body = [
      "Create or edit " + kleur.cyan(".cursor/mcp.json") + " in your project root:",
      "",
      kleur.green(snippet),
      "",
      kleur.dim("Then open Cursor → Settings → MCP."),
      kleur.dim("`codegraph` should appear as connected with 10 tools."),
    ].join("\n");
    process.stdout.write(
      `${boxen(body, {
        padding: 1,
        margin: { top: 1, bottom: 1, left: 0, right: 0 },
        borderStyle: "round",
        borderColor: "magenta",
        title: kleur.bold("Cursor config"),
        titleAlignment: "left",
      })}\n`,
    );
  } else if (client === "claude") {
    const oneliner = [
      "claude mcp add --transport sse codegraph \\",
      `  ${url} \\`,
      `  --header "Authorization: Bearer ${bearerToken}"`,
    ].join("\n");
    const body = [
      "Run this in your terminal:",
      "",
      kleur.green(oneliner),
      "",
      kleur.dim("Then type ") +
        kleur.cyan("/mcp") +
        kleur.dim(" in Claude Code to confirm 10 tools are listed."),
    ].join("\n");
    process.stdout.write(
      `${boxen(body, {
        padding: 1,
        margin: { top: 1, bottom: 1, left: 0, right: 0 },
        borderStyle: "round",
        borderColor: "magenta",
        title: kleur.bold("Claude Code config"),
        titleAlignment: "left",
      })}\n`,
    );
  } else {
    const snippet = JSON.stringify(
      {
        mcpServers: {
          codegraph: {
            serverUrl: url,
            headers: { Authorization: `Bearer ${bearerToken}` },
          },
        },
      },
      null,
      2,
    );
    const body = [
      "Edit " + kleur.cyan("~/.codeium/windsurf/mcp_config.json") + ":",
      "",
      kleur.green(snippet),
      "",
      kleur.dim("Then restart Windsurf or run ") +
        kleur.cyan("/refresh-tools") +
        kleur.dim(" in Cascade."),
    ].join("\n");
    process.stdout.write(
      `${boxen(body, {
        padding: 1,
        margin: { top: 1, bottom: 1, left: 0, right: 0 },
        borderStyle: "round",
        borderColor: "magenta",
        title: kleur.bold("Windsurf config"),
        titleAlignment: "left",
      })}\n`,
    );
  }

  await confirm({
    message: "Done — your client is configured?",
    default: true,
  });
}

/**
 * Final step: invite the user to try a real prompt, then print a celebration box. The
 * "Skip" branch still prints the summary so users can finish the wizard without an AI
 * client at hand.
 */
async function runCelebration(): Promise<void> {
  console.log();
  console.log(kleur.cyan(`──── ${kleur.bold("Almost there!")} ────`));
  console.log(
    kleur.dim(
      'Ask your AI assistant something like: "What files are in this repo?"',
    ),
  );
  console.log(
    kleur.dim("It should call a `codegraph_*` MCP tool to answer."),
  );
  console.log();

  const choice = await select({
    message: "How did it go?",
    choices: [
      { name: "It worked!", value: "worked" },
      { name: "Skip", value: "skip" },
    ],
  });

  const header =
    choice === "worked"
      ? kleur.green().bold("✓  CodeGraph is fully connected!")
      : kleur.cyan().bold("✓  CodeGraph setup complete");

  const body = [
    header,
    "",
    "Your AI assistant can now call these tools:",
    `  ${kleur.cyan("•")} find_callers       — what calls a function`,
    `  ${kleur.cyan("•")} get_component_tree — render dependency tree`,
    `  ${kleur.cyan("•")} blast_radius       — impact of a change`,
    `  ${kleur.cyan("•")} search_semantic    — symbol search by description`,
    `  ${kleur.cyan("•")} nl_query           — natural-language Cypher`,
    `  ${kleur.dim("…plus 5 more (search_symbol, find_file, get_file_context,")}`,
    `  ${kleur.dim("    get_dependencies, affected_by)")}`,
    "",
    kleur.dim("Visualise the graph:"),
    `  ${kleur.cyan("codegraph view")}              ${kleur.dim("— opens the interactive graph explorer in your browser")}`,
    `  ${kleur.dim("or visit")} ${kleur.cyan("http://127.0.0.1:3748/viewer")} ${kleur.dim("while the server is running")}`,
    "",
    kleur.dim("Helpful next steps:"),
    `  ${kleur.cyan("codegraph doctor")}   ${kleur.dim("— verify environment + LLM + Kuzu")}`,
    `  ${kleur.cyan("codegraph status")} ${kleur.dim("<path>")}  ${kleur.dim("— node/edge counts + embedding coverage")}`,
    "",
    kleur.dim("Docs: https://github.com/leanlabsinnov/codegraph"),
  ].join("\n");

  process.stdout.write(
    `${boxen(body, {
      padding: 1,
      margin: { top: 1, bottom: 1, left: 0, right: 0 },
      borderStyle: "round",
      borderColor: choice === "worked" ? "green" : "cyan",
    })}\n`,
  );
}

/** Replace the user's home directory with `~` for display, leaving everything else alone. */
function abbreviateHome(p: string): string {
  const home = process.env.HOME ?? process.env.USERPROFILE;
  if (!home) return p;
  const rel = path.relative(home, p);
  if (rel.startsWith("..")) return p;
  return rel ? `~${path.sep}${rel}` : "~";
}
