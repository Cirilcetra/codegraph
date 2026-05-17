import { access, constants, mkdir, stat } from "node:fs/promises";
import { dirname } from "node:path";
import os from "node:os";
import path from "node:path";
import { defaultDbPath, GraphDb } from "@codegraph/graph-db";
import { createLlmRouter } from "@codegraph/llm-router";
import { detectSystemRamGb, recommendModel } from "@codegraph/slm-orchestrator";
import kleur from "kleur";
import { configPath, loadConfig } from "../config-store.js";
import { detectOllama, LOCAL_MODELS } from "../ollama.js";

interface Check {
  name: string;
  status: "ok" | "warn" | "fail";
  detail: string;
}

/**
 * `codegraph doctor` is a one-shot health check: Node version, config presence, LLM
 * provider credentials, Kuzu DB path writability, plus a tiny self-test against the
 * configured LLM. Designed to be the first thing we ask new users to run when they hit
 * a problem - it should print enough context to triage almost anything in support.
 */
export async function runDoctorCommand(): Promise<void> {
  const checks: Check[] = [];
  checks.push(checkNodeVersion());

  let config: Awaited<ReturnType<typeof loadConfig>> | null = null;
  try {
    config = await loadConfig();
    checks.push({ name: "config file", status: "ok", detail: configPath() });
  } catch (err) {
    checks.push({
      name: "config file",
      status: "fail",
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  const dbPath = config?.data.dbPath ?? defaultDbPath();
  checks.push(await checkWritable("graph dir", dbPath));

  if (config) {
    checks.push(checkApiKey(config.llm.generation.provider));
    if (config.llm.embeddings.provider !== config.llm.generation.provider) {
      checks.push(checkApiKey(config.llm.embeddings.provider));
    }
  }

  // Proactive Ollama daemon check — surfaces a clear actionable message before the
  // generic LLM round-trip so users see "ollama not running" rather than ECONNREFUSED.
  if (config && config.llm.generation.provider === "ollama") {
    checks.push(await checkOllamaDaemon());
  }

  if (config) {
    checks.push(await selfTestLlm(config));
    checks.push(await selfTestKuzu(dbPath, config.llm.embeddings.dimension));
    checks.push(await checkSlmStatus(config));
    checks.push(await checkMemoryPaths());
  }

  let failed = 0;
  let warned = 0;
  for (const c of checks) {
    const icon =
      c.status === "ok" ? kleur.green("✓") : c.status === "warn" ? kleur.yellow("!") : kleur.red("✗");
    const name = c.name.padEnd(18);
    const detail = c.status === "ok" ? kleur.dim(c.detail) : c.detail;
    console.log(`${icon}  ${name} ${detail}`);
    if (c.status === "fail") failed++;
    if (c.status === "warn") warned++;
  }
  console.log();
  if (failed > 0) {
    console.log(kleur.red().bold(`${failed} check(s) failed; codegraph won't work as-is.`));
    process.exitCode = 1;
    return;
  }
  if (warned > 0) {
    console.log(kleur.yellow(`${warned} warning(s); core flows work, optional features may not.`));
    return;
  }
  console.log(kleur.green().bold("All checks passed. You're ready to `codegraph index <repo>`."));
}

function checkNodeVersion(): Check {
  const version = process.versions.node;
  const major = Number(version.split(".")[0] ?? 0);
  if (major >= 20) {
    return { name: "node version", status: "ok", detail: `v${version}` };
  }
  return {
    name: "node version",
    status: "fail",
    detail: `v${version} (codegraph requires >= 20)`,
  };
}

async function checkWritable(name: string, path: string): Promise<Check> {
  try {
    await mkdir(dirname(path), { recursive: true });
    try {
      await access(path, constants.W_OK);
    } catch {
      // Doesn't exist yet - that's fine as long as the parent is writable.
      await access(dirname(path), constants.W_OK);
    }
    return { name, status: "ok", detail: path };
  } catch (err) {
    return {
      name,
      status: "fail",
      detail: `${path} (${err instanceof Error ? err.message : String(err)})`,
    };
  }
}

function checkApiKey(provider: string): Check {
  const envVar = providerEnvVar(provider);
  if (envVar === null) {
    return { name: `${provider} key`, status: "ok", detail: "(no key needed)" };
  }
  if (process.env[envVar]) {
    return { name: envVar, status: "ok", detail: "set" };
  }
  return {
    name: envVar,
    status: "fail",
    detail: `unset (export ${envVar}=... or switch presets)`,
  };
}

function providerEnvVar(provider: string): string | null {
  if (provider === "openai") return "OPENAI_API_KEY";
  if (provider === "anthropic") return "ANTHROPIC_API_KEY";
  if (provider === "google") return "GOOGLE_GENERATIVE_AI_API_KEY";
  return null;
}

async function checkOllamaDaemon(): Promise<Check> {
  const s = await detectOllama();
  switch (s.status) {
    case "ready":
      return { name: "ollama daemon", status: "ok", detail: "running, models present" };
    case "running-no-models":
      return {
        name: "ollama daemon",
        status: "warn",
        detail: `running — pull missing models: ollama pull ${LOCAL_MODELS.generation} && ollama pull ${LOCAL_MODELS.embeddings}`,
      };
    case "installed-not-running":
      return {
        name: "ollama daemon",
        status: "fail",
        detail: "installed but not running — start with `ollama serve`",
      };
    case "not-installed":
      return {
        name: "ollama daemon",
        status: "fail",
        detail: "not installed — see https://ollama.com",
      };
  }
}

async function selfTestLlm(
  config: Awaited<ReturnType<typeof loadConfig>>,
): Promise<Check> {
  try {
    const router = await createLlmRouter({ config: config.llm });
    const result = await router.selfTest();
    return {
      name: "llm round-trip",
      status: "ok",
      detail: `embed=${result.embedLatencyMs}ms gen=${result.generateLatencyMs}ms`,
    };
  } catch (err) {
    return {
      name: "llm round-trip",
      status: "fail",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

async function checkSlmStatus(
  config: Awaited<ReturnType<typeof loadConfig>>,
): Promise<Check> {
  const hasLocalTier = config.llm.localReasoning !== undefined;
  const model = config.llm.localReasoning?.model ?? null;

  const ramGb = await detectSystemRamGb();
  const recommended = recommendModel(ramGb);

  if (!hasLocalTier) {
    return {
      name: "slm tier",
      status: "warn",
      detail: `not configured — run: codegraph brain models --install && codegraph config llm set local-ollama (recommended: ${recommended.ollamaTag})`,
    };
  }

  const ollamaStatus = await detectOllama();
  if (config.llm.localReasoning?.provider === "ollama") {
    if (ollamaStatus.status === "not-installed") {
      return {
        name: "slm tier",
        status: "warn",
        detail: `ollama not installed — local tier '${model}' won't work; install from https://ollama.com`,
      };
    }
    if (ollamaStatus.status === "installed-not-running") {
      return {
        name: "slm tier",
        status: "warn",
        detail: `ollama not running — start with: ollama serve`,
      };
    }
  }

  return {
    name: "slm tier",
    status: "ok",
    detail: `${model} (${config.llm.localReasoning?.provider ?? "?"}) — ${recommended.ollamaTag} recommended for ${ramGb} GB RAM`,
  };
}

async function checkMemoryPaths(): Promise<Check> {
  const memoryDir = path.join(os.homedir(), ".codegraph", "memory");
  try {
    await stat(memoryDir);
    return {
      name: "memory storage",
      status: "ok",
      detail: memoryDir,
    };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return {
        name: "memory storage",
        status: "ok",
        detail: `${memoryDir} (not yet created — will be initialised on first use)`,
      };
    }
    return {
      name: "memory storage",
      status: "warn",
      detail: `${memoryDir} — ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

async function selfTestKuzu(dbPath: string, embeddingDimension: number): Promise<Check> {
  const db = new GraphDb({ dbPath, embeddingDimension });
  try {
    await db.connect();
    await db.migrate();
    // Round-trip `array_cosine_similarity` (a core Kuzu function, no extension) so the
    // doctor proves the actual semantic-search code path works, not just basic SQL.
    const result = await db.query<{ ok: boolean; similarity: number }>(
      `RETURN array_cosine_similarity([1.0, 0.0], [1.0, 0.0]) AS similarity, true AS ok`,
    );
    await db.close();
    const row = result.data[0];
    if (row?.ok !== true || typeof row.similarity !== "number") {
      return { name: "kuzu round-trip", status: "fail", detail: "unexpected result" };
    }
    return {
      name: "kuzu round-trip",
      status: "ok",
      detail: "ok (brute-force semantic search ready)",
    };
  } catch (err) {
    await db.close().catch(() => {});
    return {
      name: "kuzu round-trip",
      status: "fail",
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}
