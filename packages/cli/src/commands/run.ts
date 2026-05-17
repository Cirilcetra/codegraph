import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { GraphDb, defaultDbPath } from "@codegraph/graph-db";
import { indexRepo } from "@codegraph/ingestion";
import { createLlmRouter } from "@codegraph/llm-router";
import { startMcpServer } from "@codegraph/mcp-server";
import { LLM_PRESETS } from "@codegraph/shared";
import { password, select } from "@inquirer/prompts";
import chokidar from "chokidar";
import kleur from "kleur";
import { configPath, loadConfig, saveConfig } from "../config-store.js";
import { persistApiKey } from "../env-loader.js";
import { detectOllama } from "../ollama.js";
import { repoIdFromPath } from "../repo-id.js";
import { ProgressBar, makeSpinner, renderServeBanner } from "../ui.js";

export interface RunCommandOptions {
  repoPath: string;
  watch?: boolean | undefined;
  noEmbed?: boolean | undefined;
  port?: number | undefined;
}

const WATCHED_EXTENSIONS = /\.(ts|tsx|js|jsx|py|md)$/;

const SKIP_DIRS = new Set([
  ".git", ".hg", ".svn", "node_modules", ".next", ".nuxt", ".svelte-kit",
  "dist", "build", "out", ".turbo", ".cache", ".parcel-cache", "coverage",
  ".nyc_output", ".idea", ".vscode", ".vs", "venv", ".venv", "env",
  "__pycache__", "site-packages", ".pytest_cache", ".mypy_cache",
  ".ruff_cache", ".tox", ".eggs", "target", "vendor", "Pods",
  "DerivedData", ".gradle", ".terraform",
]);

function resolveViewerDir(): string {
  try {
    const here = fileURLToPath(import.meta.url);
    return join(dirname(here), "..", "viewer");
  } catch { /* fall through */ }
  try {
    const bin = realpathSync(process.argv[1] ?? "");
    return join(dirname(bin), "..", "viewer");
  } catch {
    return join(dirname(process.argv[1] ?? ""), "..", "viewer");
  }
}

function providerEnvVar(provider: string): string | null {
  if (provider === "openai") return "OPENAI_API_KEY";
  if (provider === "anthropic") return "ANTHROPIC_API_KEY";
  if (provider === "google") return "GOOGLE_GENERATIVE_AI_API_KEY";
  return null;
}

/**
 * All-in-one command: setup config if needed, prompt for API keys, run a
 * quick LLM self-test, incrementally index the repo, boot the MCP server,
 * and optionally watch for file changes.
 */
export async function runRunCommand(opts: RunCommandOptions): Promise<void> {
  const absolutePath = resolve(opts.repoPath);
  const repoId = repoIdFromPath(absolutePath);

  console.log(kleur.cyan().bold("codegraph run"));
  console.log(kleur.dim(`repo:  ${absolutePath}`));
  console.log(kleur.dim(`id:    ${repoId}`));
  console.log();

  // ── 1. Ensure config exists ──────────────────────────────────────────────
  let config = await loadConfig();
  const needsSetup = !existsSync(configPath());

  if (needsSetup) {
    console.log(kleur.yellow("No LLM configured yet. Running quick setup..."));
    console.log();

    const ollamaSpinner = makeSpinner("Checking for Ollama").start();
    const ollamaStatus = await detectOllama();
    ollamaSpinner.stop();

    if (ollamaStatus.status === "ready") {
      console.log(`${kleur.green("✓")} Ollama detected — using local-ollama preset`);
      const lookup = LLM_PRESETS["local-ollama"]!;
      config.llm = { ...config.llm, ...lookup };
      delete config.llm.baseUrl;
      await saveConfig(config);
    } else {
      const preset = await select({
        message: "Choose an LLM provider:",
        choices: [
          { name: "OpenAI (gpt-4o-mini)", value: "byo-openai" },
          { name: "Anthropic (claude-3-5-haiku)", value: "byo-anthropic" },
          { name: "Google (gemini-1.5-flash)", value: "byo-google" },
          { name: "Local Ollama (start it first)", value: "local-ollama" },
        ],
      });

      const lookup = LLM_PRESETS[preset];
      if (!lookup) throw new Error(`Unknown preset "${preset}".`);
      config.llm = { ...config.llm, ...lookup };
      delete config.llm.baseUrl;
      await saveConfig(config);
      console.log(`${kleur.green("✓")} Saved preset ${kleur.dim(preset)}`);
    }
    config = await loadConfig();
  }

  // ── 2. Validate & prompt for API keys ────────────────────────────────────
  const providers = new Set([
    config.llm.generation.provider,
    config.llm.embeddings.provider,
  ]);
  for (const provider of providers) {
    const envVar = providerEnvVar(provider);
    if (!envVar || process.env[envVar]) continue;

    console.log();
    console.log(kleur.yellow(`${envVar} is not set.`));
    const value = await password({ message: `Enter ${envVar}:`, mask: "*" });
    if (value) {
      process.env[envVar] = value;
      await persistApiKey(envVar, value);
      console.log(`${kleur.green("✓")} Saved to ~/.codegraph/.env`);
    } else {
      console.log(kleur.yellow(`Skipped. Embeddings and semantic search will fail.`));
    }
  }

  // ── 3. Quick LLM self-test ───────────────────────────────────────────────
  const dbPath = config.data.dbPath ?? defaultDbPath();
  let router: Awaited<ReturnType<typeof createLlmRouter>> | undefined;

  if (!opts.noEmbed) {
    const testSpinner = makeSpinner("Testing LLM connection").start();
    try {
      router = await createLlmRouter({ config: config.llm });
      const result = await router.selfTest();
      testSpinner.succeed(
        `LLM OK ${kleur.dim(`(gen=${result.generateLatencyMs}ms embed=${result.embedLatencyMs}ms)`)}`,
      );
    } catch (err) {
      testSpinner.warn(
        `LLM test failed — continuing without embeddings (${err instanceof Error ? err.message : String(err)})`,
      );
      router = undefined;
    }
  }

  // ── 4. Incremental index ─────────────────────────────────────────────────
  const graphDb = new GraphDb({
    dbPath,
    embeddingDimension: config.llm.embeddings.dimension,
  });

  const connectSpinner = makeSpinner("Opening graph").start();
  try {
    await graphDb.connect();
    await graphDb.migrate();
    connectSpinner.succeed(`Graph ready ${kleur.dim(`(${dbPath})`)}`);
  } catch (err) {
    connectSpinner.fail("Failed to open graph");
    throw err;
  }

  await runIncrementalIndex(absolutePath, repoId, graphDb, router, opts.noEmbed);

  // ── 5. Start MCP server ──────────────────────────────────────────────────
  // Stop the spinner before startMcpServer: the server's internal JSON logger
  // writes to stdout on bind, which would corrupt the spinner line.
  console.log(kleur.dim("booting MCP server..."));
  let started: Awaited<ReturnType<typeof startMcpServer>>;
  try {
    started = await startMcpServer({
      ...(opts.port !== undefined ? { port: opts.port } : {}),
      viewerDir: resolveViewerDir(),
    });
  } catch (err) {
    console.log(kleur.red("✗ Server failed to start"));
    throw err;
  }

  const base = `http://${started.address.host}:${started.address.port}`;
  const url = `${base}/mcp`;
  const viewerUrl = `${base}/viewer`;
  const tokenHint = "bearer token at ~/.codegraph/config.json (codegraph config show to view)";
  process.stdout.write(`${renderServeBanner(url, tokenHint, viewerUrl)}\n`);

  // ── 6. Watch mode ────────────────────────────────────────────────────────
  const runningSpinner = makeSpinner(
    opts.watch
      ? kleur.dim("running — watching for changes (Ctrl-C to stop)")
      : kleur.dim("running (Ctrl-C to stop)"),
  ).start();

  if (opts.watch) {
    startWatcher(absolutePath, repoId, graphDb, router, opts.noEmbed, runningSpinner);
  }

  const shutdown = async (signal: NodeJS.Signals): Promise<never> => {
    runningSpinner.stop();
    process.stderr.write(`\nshutting down (${signal})...\n`);
    try {
      await started.close();
    } catch (err) {
      process.stderr.write(
        `shutdown failed: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
    await graphDb.close();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  await new Promise<void>(() => {});
}

async function runIncrementalIndex(
  absolutePath: string,
  repoId: string,
  graphDb: GraphDb,
  router: Awaited<ReturnType<typeof createLlmRouter>> | undefined,
  noEmbed?: boolean,
): Promise<void> {
  const bars: { parse: ProgressBar | null; embed: ProgressBar | null } = {
    parse: null,
    embed: null,
  };

  const result = await indexRepo({
    repoId,
    repoPath: absolutePath,
    graphDb,
    ...(router ? { router } : {}),
    skipEmbeddings: noEmbed === true || router === undefined,
    incremental: true,
    onProgress: (event) => {
      if (event.type === "walk") {
        console.log(kleur.dim(`walked   ${event.files} files`));
      }
      if (event.type === "incremental") {
        console.log(
          kleur.dim(
            `incremental: ${event.changed} changed, ${event.added} new, ${event.deleted} deleted, ${event.unchanged} unchanged`,
          ),
        );
      }
      if (event.type === "parse") {
        if (!bars.parse) bars.parse = new ProgressBar("parsing", event.total);
        bars.parse.update(event.parsed);
      }
      if (event.type === "upsert") {
        console.log(kleur.dim(`upserted ${event.nodes} nodes, ${event.edges} edges`));
      }
      if (event.type === "embed") {
        if (!bars.embed) bars.embed = new ProgressBar("embedding", event.total);
        bars.embed.update(event.embedded);
      }
      if (event.type === "enrich") {
        console.log(kleur.dim(`enriched ${event.enriched} symbols`));
      }
    },
  });

  bars.parse?.done();
  bars.embed?.done();

  const incrementalInfo = result.skippedFiles > 0
    ? `  skipped=${result.skippedFiles}  changed=${result.changedFiles}  deleted=${result.deletedFiles}`
    : "";

  console.log();
  console.log(
    kleur.green().bold(
      `✓ Indexed ${result.nodes} nodes, ${result.edges} edges in ${(result.durationMs / 1000).toFixed(2)}s`,
    ),
  );
  console.log(
    kleur.dim(
      `  parsed=${result.parsedFiles}  failed=${result.failedFiles}  embeddings=${result.embeddings}${incrementalInfo}`,
    ),
  );
  console.log();
}

function startWatcher(
  absolutePath: string,
  repoId: string,
  graphDb: GraphDb,
  router: Awaited<ReturnType<typeof createLlmRouter>> | undefined,
  noEmbed: boolean | undefined,
  runningSpinner: ReturnType<typeof makeSpinner>,
): void {
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingPaths = new Set<string>();
  let indexing = false;

  const ignored = (filePath: string): boolean => {
    const parts = filePath.split("/");
    return parts.some((p) => SKIP_DIRS.has(p));
  };

  const watcher = chokidar.watch(absolutePath, {
    ignoreInitial: true,
    ignored: (filePath: string) => ignored(filePath),
    persistent: true,
  });

  const triggerReindex = async (): Promise<void> => {
    if (indexing) return;
    const paths = pendingPaths;
    pendingPaths = new Set();
    if (paths.size === 0) return;

    indexing = true;
    runningSpinner.stop();
    runningSpinner.text = kleur.dim("re-indexing...");
    runningSpinner.start();

    const start = Date.now();
    try {
      const result = await indexRepo({
        repoId,
        repoPath: absolutePath,
        graphDb,
        ...(router ? { router } : {}),
        skipEmbeddings: noEmbed === true || router === undefined,
        incremental: true,
      });
      const elapsed = ((Date.now() - start) / 1000).toFixed(1);
      const changed = result.changedFiles;
      const added = result.parsedFiles - result.changedFiles;
      const parts = [];
      if (changed > 0) parts.push(`${changed} changed`);
      if (added > 0) parts.push(`${added} new`);
      if (result.deletedFiles > 0) parts.push(`${result.deletedFiles} deleted`);

      runningSpinner.stop();
      console.log(
        kleur.dim(
          `re-indexed ${result.parsedFiles} files (${parts.join(", ")}) in ${elapsed}s`,
        ),
      );
    } catch (err) {
      runningSpinner.stop();
      console.error(
        kleur.yellow(
          `re-index failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    } finally {
      indexing = false;
      runningSpinner.text = kleur.dim("running — watching for changes (Ctrl-C to stop)");
      runningSpinner.start();
      if (pendingPaths.size > 0) {
        debounceTimer = setTimeout(() => void triggerReindex(), 2000);
      }
    }
  };

  const onFileChange = (filePath: string): void => {
    if (!WATCHED_EXTENSIONS.test(filePath)) return;
    pendingPaths.add(filePath);
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => void triggerReindex(), 2000);
  };

  watcher.on("add", onFileChange);
  watcher.on("change", onFileChange);
  watcher.on("unlink", onFileChange);
}
