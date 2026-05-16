import { dirname, join } from "node:path";
import { startMcpServer } from "@codegraph/mcp-server";
import kleur from "kleur";
import { loadConfig } from "../config-store.js";
import { makeSpinner, renderServeBanner } from "../ui.js";

/**
 * Resolve the viewer static assets directory relative to the CLI binary.
 *
 * `process.argv[1]` is the running bin file (e.g. `/.../.../dist/bin.js`).
 * The viewer dir is one level up from `dist/`, i.e. `../viewer` → `viewer/`.
 */
function resolveViewerDir(): string {
  const binDir = dirname(process.argv[1] ?? "");
  return join(binDir, "..", "viewer");
}

export interface ServeCommandOptions {
  port?: number;
  host?: string;
  dbPath?: string;
}

/**
 * Provider -> env var lookup. Mirrors `doctor.ts`'s `providerEnvVar`; kept inline here
 * to avoid a CLI<->CLI internal import dependency.
 */
function providerEnvVar(provider: string): string | null {
  if (provider === "openai") return "OPENAI_API_KEY";
  if (provider === "anthropic") return "ANTHROPIC_API_KEY";
  if (provider === "google") return "GOOGLE_GENERATIVE_AI_API_KEY";
  return null;
}

/**
 * Boots the local MCP server in-process. The bootstrap reads `~/.codegraph/config.json`
 * (generating a bearer token on first run), connects to the embedded Kuzu graph, and
 * starts the SSE listener.
 *
 * SIGINT / SIGTERM trigger a graceful shutdown. The shutdown closes active SSE
 * transports, releases the HTTP server, and disposes the graph + cache.
 */
export async function runServeCommand(opts: ServeCommandOptions = {}): Promise<void> {
  // Warn loudly if the LLM provider expects an env var that isn't present in *this*
  // process. The CLI inherits the shell's environment, but `serve` is often launched
  // detached (e.g. by an editor's MCP integration) and the bug is invisible until the
  // first `search_semantic` request fails with "OPENAI_API_KEY missing". We catch it
  // here so the user sees the problem at startup, not at first use.
  try {
    const config = await loadConfig();
    const missing: string[] = [];
    for (const provider of [
      config.llm.generation.provider,
      config.llm.embeddings.provider,
    ]) {
      const envVar = providerEnvVar(provider);
      if (envVar && !process.env[envVar] && !missing.includes(envVar)) {
        missing.push(envVar);
      }
    }
    if (missing.length > 0) {
      process.stderr.write(
        `${kleur.yellow(
          `! ${missing.join(", ")} not set in serve's environment. ` +
            `Semantic search and nl_query will fail until the variable is exported before \`codegraph serve\`.`,
        )}\n`,
      );
    }
  } catch {
    // No config yet (first run) - the server's own bootstrap will create one. Skip.
  }

  const spinner = makeSpinner("Booting MCP server").start();
  let started: Awaited<ReturnType<typeof startMcpServer>>;
  try {
    started = await startMcpServer({
      ...(opts.port !== undefined ? { port: opts.port } : {}),
      ...(opts.host !== undefined ? { host: opts.host } : {}),
      ...(opts.dbPath !== undefined ? { dbPath: opts.dbPath } : {}),
      viewerDir: resolveViewerDir(),
    });
    spinner.stop();
  } catch (err) {
    spinner.fail("Server failed to start");
    throw err;
  }

  const base = `http://${started.address.host}:${started.address.port}`;
  const url = `${base}/mcp`;
  const viewerUrl = `${base}/viewer`;
  const tokenHint =
    "bearer token at ~/.codegraph/config.json (codegraph config show to view)";
  process.stdout.write(`${renderServeBanner(url, tokenHint, viewerUrl)}\n`);

  const shutdown = async (signal: NodeJS.Signals): Promise<never> => {
    process.stderr.write(`\nshutting down (${signal})...\n`);
    try {
      await started.close();
    } catch (err) {
      process.stderr.write(
        `shutdown failed: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  // Hold the event loop open so the SSE listener keeps accepting connections. The signal
  // handlers above terminate the process when triggered.
  await new Promise<void>(() => {});
}
