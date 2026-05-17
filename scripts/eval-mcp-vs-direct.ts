#!/usr/bin/env tsx
/**
 * eval-mcp-vs-direct.ts
 *
 * Compares answering codebase questions via:
 *   Direct — full source dump in system prompt (no tools)
 *   MCP    — CodeGraph tools (in-process graph OR live MCP server over HTTP)
 *
 * Usage — Antilist (Vite + Convex), MCP server already running:
 *   pnpm eval:mcp:antilist
 *
 * Same, but OpenAI for the agent (set OPENAI_API_KEY in .env):
 *   pnpm eval:mcp:antilist:openai
 *
 * Run both Ollama + OpenAI back-to-back:
 *   pnpm eval:mcp:antilist:compare
 *
 * Flags:
 *   --repo <path>           Repo root (default: cwd)
 *   --preset antilist|codegraph
 *   --via-mcp-server        Use http://127.0.0.1:3748 (keeps graph lock with serve)
 *   --provider ollama|openai|config
 *   --compare-providers     Run ollama then openai
 *   --delay <ms>            Pause between questions (OpenAI TPM; try 65000)
 */

import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { generateText, tool } from "ai";
import { z } from "zod";

import { GraphDb } from "@codegraph/graph-db";
import { createLlmRouter } from "@codegraph/llm-router";
import { ALL_TOOLS, InMemoryCache } from "@codegraph/mcp-server";
import type { ToolDeps } from "@codegraph/mcp-server";
import { LLM_PRESETS, type CodegraphConfig, type LlmConfig } from "@codegraph/shared";

// ── Defaults ──────────────────────────────────────────────────────────────────

const DEFAULT_ANTILIST = "/Users/ceteralabs/Documents/Projects/antilist";

const QUESTION_PRESETS = {
  codegraph: [
    "Which function orchestrates the full indexing pipeline? What file is it in?",
    "What are all the callers of buildEmbeddingInput?",
    "What is the exact TypeScript signature of the indexRepo function?",
    "Which source files import from @codegraph/graph-db?",
    "List every MCP tool name registered in the server.",
  ],
  antilist: [
    "Where is the Convex schema defined and what tables or fields does it declare?",
    "What is the save function in convex/userData.ts used for, and what calls it from the frontend?",
    "What does the App component in App.tsx do and which child screens does it render?",
    "Which source files import from the Convex generated API (convex/_generated/api)?",
    "How does HomeScreen in components/HomeScreen.tsx connect to Convex mutations or queries?",
  ],
} as const;

const MCP_HTTP_TOOL_ALLOWLIST = new Set([
  "search_symbol",
  "find_file",
  "get_file_context",
  "find_callers",
  "search_semantic",
  "get_dependencies",
  "get_component_tree",
  "affected_by",
  "blast_radius",
  "nl_query",
]);

// ── CLI ───────────────────────────────────────────────────────────────────────

const { values: cliValues } = parseArgs({
  args: process.argv.slice(2),
  options: {
    repo: { type: "string", short: "r" },
    preset: { type: "string", short: "p" },
    delay: { type: "string", short: "d" },
    provider: { type: "string" },
    "compare-providers": { type: "boolean" },
    "via-mcp-server": { type: "boolean" },
    "mcp-url": { type: "string" },
  },
  strict: false,
});

const viaMcpServer = Boolean(cliValues["via-mcp-server"]);
const compareProviders = Boolean(cliValues["compare-providers"]);
const delayMs = cliValues.delay ? Number(cliValues.delay) : 0;
const preset =
  (cliValues.preset as keyof typeof QUESTION_PRESETS | undefined) ??
  (cliValues.repo?.includes("antilist") ? "antilist" : "codegraph");
const repoPath = resolve(
  cliValues.repo ?? (preset === "antilist" ? DEFAULT_ANTILIST : process.cwd()),
);
const QUESTIONS = [...QUESTION_PRESETS[preset]];
const repoId = repoIdFromPath(repoPath);

// ── Config ────────────────────────────────────────────────────────────────────

async function loadCodegraphConfig(): Promise<CodegraphConfig> {
  const configPath = join(homedir(), ".codegraph", "config.json");
  try {
    const raw = await readFile(configPath, "utf8");
    return JSON.parse(raw) as CodegraphConfig;
  } catch {
    throw new Error(`No config at ${configPath}. Run: codegraph config llm set`);
  }
}

function applyProvider(config: CodegraphConfig, provider: "ollama" | "openai" | "config"): CodegraphConfig {
  if (provider === "config") return config;
  const base = { ...config, llm: { ...config.llm } };
  if (provider === "openai") {
    const preset = LLM_PRESETS["byo-openai"];
    if (!preset) throw new Error("missing byo-openai preset");
    base.llm = { ...base.llm, ...preset } as LlmConfig;
  }
  // ollama: keep ~/.codegraph/config.json as-is (e.g. llama3.1:8b)
  return base;
}

function repoIdFromPath(absPath: string): string {
  const base = basename(resolve(absPath));
  const sha = createHash("sha1").update(resolve(absPath)).digest("hex").slice(0, 8);
  const safe = base.replace(/[^A-Za-z0-9_-]/g, "_");
  return `${safe}-${sha}`;
}

// ── Pricing ───────────────────────────────────────────────────────────────────

const PRICING: Record<string, { input: number; output: number }> = {
  "gpt-4o-mini": { input: 0.15, output: 0.6 },
  "gpt-4o": { input: 2.5, output: 10.0 },
  "claude-3-5-haiku-latest": { input: 0.8, output: 4.0 },
  "llama3.1:8b": { input: 0, output: 0 },
  "qwen2.5-coder:1.5b": { input: 0, output: 0 },
};

function estimateCost(model: string, promptTok: number, completionTok: number): string {
  const p = PRICING[model];
  if (!p) return "n/a";
  if (p.input === 0 && p.output === 0) return "$0 (local)";
  const usd = (promptTok / 1_000_000) * p.input + (completionTok / 1_000_000) * p.output;
  return `$${usd.toFixed(5)}`;
}

// ── Language model ────────────────────────────────────────────────────────────

type LangModel = Awaited<ReturnType<typeof buildLanguageModel>>;

async function buildLanguageModel(config: CodegraphConfig) {
  const { provider, model } = config.llm.generation;
  const base = config.llm.baseUrl;
  if (provider === "openai") {
    const { createOpenAI } = await import("@ai-sdk/openai");
    return createOpenAI({
      ...(process.env.OPENAI_API_KEY ? { apiKey: process.env.OPENAI_API_KEY } : {}),
      ...(base ? { baseURL: base } : {}),
    })(model);
  }
  if (provider === "anthropic") {
    const { createAnthropic } = await import("@ai-sdk/anthropic");
    return createAnthropic({
      ...(process.env.ANTHROPIC_API_KEY ? { apiKey: process.env.ANTHROPIC_API_KEY } : {}),
      ...(base ? { baseURL: base } : {}),
    })(model);
  }
  if (provider === "google") {
    const { createGoogleGenerativeAI } = await import("@ai-sdk/google");
    return createGoogleGenerativeAI({
      ...(process.env.GOOGLE_GENERATIVE_AI_API_KEY
        ? { apiKey: process.env.GOOGLE_GENERATIVE_AI_API_KEY }
        : {}),
      ...(base ? { baseURL: base } : {}),
    })(model);
  }
  if (provider === "ollama") {
    const { createOllama } = await import("ollama-ai-provider");
    const ollamaBase = base ?? process.env.OLLAMA_BASE_URL;
    const ollama = createOllama(
      ollamaBase ? { baseURL: `${ollamaBase.replace(/\/$/, "")}/api` } : {},
    );
    return ollama(model);
  }
  throw new Error(`Unsupported provider: ${provider}`);
}

// ── Direct context (walk repo, not only packages/) ───────────────────────────

const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  ".git",
  ".turbo",
  "coverage",
  "bench",
  "__tests__",
  "tests",
  "fixtures",
]);
const SOURCE_EXTS = new Set([".ts", ".tsx"]);

async function walkTs(dir: string, root: string, out: string[] = []): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) await walkTs(full, root, out);
    } else if (e.isFile() && SOURCE_EXTS.has(extname(e.name))) {
      if (!full.includes(`${join("convex", "_generated")}`)) out.push(full);
    }
  }
  return out;
}

async function buildDirectContext(repoRoot: string) {
  const packagesDir = join(repoRoot, "packages");
  let files: string[];
  try {
    const st = await stat(packagesDir);
    files = st.isDirectory()
      ? await walkTs(packagesDir, repoRoot)
      : await walkTs(repoRoot, repoRoot);
  } catch {
    files = await walkTs(repoRoot, repoRoot);
  }

  const parts: string[] = [
    `You are a code analysis assistant for repo "${basename(repoRoot)}" (graph id: ${repoId}).`,
    "Here are the TypeScript/TSX source files:\n",
  ];
  for (const f of files) {
    const rel = relative(repoRoot, f);
    const src = await readFile(f, "utf8");
    parts.push(`\n// ── ${rel} ──\n${src}`);
  }
  const context = parts.join("");
  return { context, fileCount: files.length, approxTokens: Math.round(context.length / 4) };
}

// ── Results ───────────────────────────────────────────────────────────────────

interface RunResult {
  question: string;
  promptTokens: number;
  completionTokens: number;
  toolCalls: number;
  durationMs: number;
  cost: string;
  answer: string;
}

async function runDirect(
  question: string,
  context: string,
  langModel: LangModel,
  modelName: string,
): Promise<RunResult> {
  const start = Date.now();
  const result = await generateText({
    model: langModel,
    system: context,
    messages: [{ role: "user", content: question }],
    maxTokens: 512,
    temperature: 0,
  });
  return {
    question,
    promptTokens: result.usage.promptTokens,
    completionTokens: result.usage.completionTokens,
    toolCalls: 0,
    durationMs: Date.now() - start,
    cost: estimateCost(modelName, result.usage.promptTokens, result.usage.completionTokens),
    answer: result.text.slice(0, 200).replace(/\n/g, " "),
  };
}

function mcpSystemPrompt(): string {
  return [
    "You are a code analysis assistant.",
    `The indexed repository id is "${repoId}" (path: ${repoPath}).`,
    "Use CodeGraph tools to answer. Prefer search_symbol, get_file_context, find_callers, find_file.",
    "When a tool accepts repoId, pass it to scope results to this repo only.",
    "Be concise and precise.",
  ].join(" ");
}

function buildAiToolsFromDeps(deps: ToolDeps): Record<string, ReturnType<typeof tool>> {
  const out: Record<string, ReturnType<typeof tool>> = {};
  for (const def of ALL_TOOLS) {
    if (!def.config.annotations?.readOnlyHint) continue;
    try {
      const parameters = z.object(def.config.inputSchema);
      out[def.name] = tool({
        description: def.config.description,
        parameters,
        execute: async (args) => {
          try {
            const callResult = await def.handler(args as never, deps);
            return callResult.content
              .filter((c) => c.type === "text")
              .map((c) => (c as { type: "text"; text: string }).text)
              .join("\n");
          } catch (err) {
            return `[tool error] ${(err as Error).message}`;
          }
        },
      });
    } catch {
      // skip tools with schemas that don't wrap cleanly
    }
  }
  return out;
}

async function buildAiToolsFromMcpClient(
  client: Client,
): Promise<Record<string, ReturnType<typeof tool>>> {
  const out: Record<string, ReturnType<typeof tool>> = {};
  const { tools: listed } = await client.listTools();
  for (const t of listed) {
    if (!MCP_HTTP_TOOL_ALLOWLIST.has(t.name)) continue;

    // Build a zod schema from the server's JSON Schema properties so OpenAI
    // gets explicit parameter definitions instead of an empty object.
    const jsonSchema = t.inputSchema as {
      properties?: Record<string, { type?: string; description?: string; enum?: string[]; default?: unknown }>;
      required?: string[];
    } | undefined;

    let parameters: z.ZodTypeAny;
    if (jsonSchema?.properties && Object.keys(jsonSchema.properties).length > 0) {
      const shape: Record<string, z.ZodTypeAny> = {};
      const required = new Set(jsonSchema.required ?? []);
      for (const [key, prop] of Object.entries(jsonSchema.properties)) {
        let field: z.ZodTypeAny;
        if (prop.enum) {
          field = z.enum(prop.enum as [string, ...string[]]);
        } else if (prop.type === "number" || prop.type === "integer") {
          field = z.number();
        } else if (prop.type === "boolean") {
          field = z.boolean();
        } else {
          field = z.string();
        }
        if (prop.description) field = field.describe(prop.description);
        if (prop.default !== undefined) field = field.default(prop.default);
        if (!required.has(key)) field = field.optional();
        shape[key] = field;
      }
      parameters = z.object(shape);
    } else {
      parameters = z.object({});
    }

    out[t.name] = tool({
      description: t.description ?? t.name,
      parameters,
      execute: async (args) => {
        const callResult = await client.callTool({ name: t.name, arguments: args });
        const content = (callResult.content as { type: string; text?: string }[]) ?? [];
        return content
          .filter((c) => c.type === "text" && c.text)
          .map((c) => c.text!)
          .join("\n");
      },
    });
  }
  return out;
}

async function runMcp(
  question: string,
  tools: Record<string, ReturnType<typeof tool>>,
  langModel: LangModel,
  modelName: string,
): Promise<RunResult> {
  const start = Date.now();
  const result = await generateText({
    model: langModel,
    system: mcpSystemPrompt(),
    messages: [{ role: "user", content: question }],
    tools,
    maxSteps: 6,
    maxTokens: 512,
    temperature: 0,
  });
  const toolCalls = result.steps.reduce((n, s) => n + s.toolCalls.length, 0);
  return {
    question,
    promptTokens: result.usage.promptTokens,
    completionTokens: result.usage.completionTokens,
    toolCalls,
    durationMs: Date.now() - start,
    cost: estimateCost(modelName, result.usage.promptTokens, result.usage.completionTokens),
    answer: result.text.slice(0, 200).replace(/\n/g, " "),
  };
}

// ── MCP HTTP client ───────────────────────────────────────────────────────────

async function connectMcpHttp(config: CodegraphConfig, mcpUrl?: string) {
  const port = config.server?.port ?? 3748;
  const token = config.server?.bearerToken;
  if (!token) throw new Error("No server.bearerToken in ~/.codegraph/config.json");

  const root = (mcpUrl ?? `http://127.0.0.1:${port}`).replace(/\/mcp\/?$/, "");
  const health = await fetch(`${root}/healthz`).catch(() => null);
  if (!health?.ok) {
    throw new Error(`CodeGraph MCP not reachable at ${root}. Start it with: codegraph serve`);
  }

  const repos = (await fetch(`${root}/api/repos`).then((r) => r.json())) as {
    repos?: string[];
  };
  console.log(`  MCP health OK — indexed repos: ${repos.repos?.join(", ") ?? "?"}`);
  if (repos.repos && !repos.repos.includes(repoId)) {
    console.warn(
      kleurYellow(
        `  ⚠ repo id ${repoId} not in graph. Run: codegraph index ${repoPath}`,
      ),
    );
  }

  const fetchWithAuth = ((url: URL | string, init?: RequestInit) =>
    fetch(url, {
      ...(init ?? {}),
      headers: { ...(init?.headers ?? {}), Authorization: `Bearer ${token}` },
    })) as typeof fetch;

  const transport = new SSEClientTransport(new URL(`${root}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
    eventSourceInit: { fetch: fetchWithAuth },
  });
  const client = new Client({ name: "codegraph-eval", version: "1.0.0" });
  await client.connect(transport);
  return { client, transport };
}

function kleurYellow(s: string): string {
  return `\x1b[33m${s}\x1b[0m`;
}

// ── Table ─────────────────────────────────────────────────────────────────────

function pad(s: string, n: number): string {
  return s.length >= n ? s.slice(0, n - 1) + "…" : s.padEnd(n);
}

function printTable(
  direct: RunResult[],
  mcp: RunResult[],
  modelName: string,
  label: string,
): void {
  const LINE = "─".repeat(110);
  const divider = `+${LINE}+`;
  const col = (vals: string[], widths: number[]) =>
    `| ${vals.map((v, i) => pad(v, widths[i]!)).join(" | ")} |`;
  const widths = [38, 9, 9, 8, 7, 9, 9, 6, 7, 9];

  console.log(`\n${"═".repeat(112)}`);
  console.log(`  ${label}`);
  console.log(`  model: ${modelName}  preset: ${preset}  repoId: ${repoId}`);
  console.log(`  path:  ${repoPath}`);
  console.log(`${"═".repeat(112)}`);
  console.log(divider);
  console.log(
    col(
      [
        "Question",
        "D-Prompt",
        "D-Compl.",
        "D-Cost",
        "D-ms",
        "M-Prompt",
        "M-Compl.",
        "Tools",
        "M-ms",
        "M-Cost",
      ],
      widths,
    ),
  );
  console.log(divider);

  let dPIn = 0,
    dCIn = 0,
    dMs = 0;
  let mPIn = 0,
    mCIn = 0,
    mMs = 0,
    toolTotal = 0;

  for (let i = 0; i < direct.length; i++) {
    const d = direct[i]!;
    const m = mcp[i]!;
    dPIn += d.promptTokens;
    dCIn += d.completionTokens;
    dMs += d.durationMs;
    mPIn += m.promptTokens;
    mCIn += m.completionTokens;
    mMs += m.durationMs;
    toolTotal += m.toolCalls;
    console.log(
      col(
        [
          d.question,
          d.promptTokens.toLocaleString(),
          d.completionTokens.toLocaleString(),
          d.cost,
          `${d.durationMs}`,
          m.promptTokens.toLocaleString(),
          m.completionTokens.toLocaleString(),
          String(m.toolCalls),
          `${m.durationMs}`,
          m.cost,
        ],
        widths,
      ),
    );
  }

  console.log(divider);
  console.log(
    col(
      [
        "TOTAL",
        dPIn.toLocaleString(),
        dCIn.toLocaleString(),
        estimateCost(modelName, dPIn, dCIn),
        `${dMs}`,
        mPIn.toLocaleString(),
        mCIn.toLocaleString(),
        String(toolTotal),
        `${mMs}`,
        estimateCost(modelName, mPIn, mCIn),
      ],
      widths,
    ),
  );
  console.log(divider);

  const pctSaved = dPIn > 0 ? ((1 - mPIn / dPIn) * 100).toFixed(1) : "n/a";
  console.log(`
  Prompt token savings : ${pctSaved}%  (${dPIn.toLocaleString()} direct → ${mPIn.toLocaleString()} MCP)
  Total cost   direct  : ${estimateCost(modelName, dPIn, dCIn)}
  Total cost   MCP     : ${estimateCost(modelName, mPIn, mCIn)}
  Avg tool calls / Q   : ${mcp.length ? (toolTotal / mcp.length).toFixed(1) : "0"}
`);
}

// ── Single eval run ───────────────────────────────────────────────────────────

async function runEval(provider: "ollama" | "openai" | "config"): Promise<void> {
  const config = applyProvider(await loadCodegraphConfig(), provider);
  const modelName = config.llm.generation.model;
  const providerLabel = config.llm.generation.provider;

  console.log(`\n── Eval: ${providerLabel}:${modelName} ──`);
  console.log(`  preset   : ${preset}`);
  console.log(`  repo     : ${repoPath}`);
  console.log(`  repoId   : ${repoId}`);
  console.log(`  MCP mode : ${viaMcpServer ? "HTTP server (codegraph serve)" : "in-process graph"}\n`);

  const langModel = await buildLanguageModel(config);

  let mcpClient: Client | null = null;
  let mcpTransport: SSEClientTransport | null = null;
  let db: GraphDb | null = null;
  let cache: InMemoryCache | null = null;

  let tools: Record<string, ReturnType<typeof tool>>;

  if (viaMcpServer) {
    console.log("Connecting to CodeGraph MCP server…");
    const conn = await connectMcpHttp(config, cliValues["mcp-url"] as string | undefined);
    mcpClient = conn.client;
    mcpTransport = conn.transport;
    tools = await buildAiToolsFromMcpClient(mcpClient);
    console.log(`  wired ${Object.keys(tools).length} MCP tools over HTTP\n`);
  } else {
    console.log("Opening graph DB (stop codegraph serve if you get a lock error)…");
    db = new GraphDb({ dbPath: config.data?.dbPath });
    try {
      await db.connect();
      await db.migrate();
    } catch (err) {
      const msg = (err as Error).message ?? "";
      if (msg.includes("lock")) {
        console.error(
          "\nGraph DB is locked (codegraph serve is running).\n" +
            "  Option A: pnpm eval:mcp:antilist  (uses --via-mcp-server)\n" +
            "  Option B: stop serve, then re-run\n",
        );
      }
      throw err;
    }
    const router = await createLlmRouter({ config: config.llm });
    cache = new InMemoryCache();
    const deps: ToolDeps = {
      graph: db,
      llm: {
        embed: (texts) => router.embed(texts),
        generate: (opts) => router.generate(opts),
        localGenerate: (opts) => router.localGenerate(opts),
        hasLocalTier: () => router.hasLocalTier(),
        embeddingNamespace: router.config.embeddingNamespace,
      },
      cache,
      cacheTtlSeconds: 0,
    };
    tools = buildAiToolsFromDeps(deps);
  }

  console.log("Collecting source files for Direct context…");
  const { context, fileCount, approxTokens } = await buildDirectContext(repoPath);
  console.log(`  ${fileCount} files  ≈ ${approxTokens.toLocaleString()} tokens\n`);

  const directResults: RunResult[] = [];
  const mcpResults: RunResult[] = [];

  const onInterrupt = () => {
    if (directResults.length > 0) {
      console.log("\n\nInterrupted — partial results:\n");
      printTable(
        directResults,
        mcpResults.length ? mcpResults : directResults.map((d) => ({ ...d, toolCalls: 0, promptTokens: 0, completionTokens: 0, cost: "n/a", durationMs: 0, answer: "(skipped)" })),
        modelName,
        `CodeGraph MCP vs Direct (partial) — ${providerLabel}:${modelName}`,
      );
    }
    process.exit(130);
  };
  process.on("SIGINT", onInterrupt);

  try {
    for (let i = 0; i < QUESTIONS.length; i++) {
      const q = QUESTIONS[i]!;
      const tag = `[${i + 1}/${QUESTIONS.length}]`;

      process.stdout.write(`${tag} Direct… `);
      const dr = await runDirect(q, context, langModel, modelName);
      directResults.push(dr);
      console.log(`${dr.promptTokens} in / ${dr.completionTokens} out / ${dr.durationMs}ms`);

      process.stdout.write(`${tag} MCP……… `);
      const mr = await runMcp(q, tools, langModel, modelName);
      mcpResults.push(mr);
      console.log(
        `${mr.promptTokens} in / ${mr.completionTokens} out / ${mr.toolCalls} tools / ${mr.durationMs}ms`,
      );

      if (delayMs > 0 && i < QUESTIONS.length - 1) {
        process.stdout.write(`      ⏳ waiting ${delayMs / 1000}s for rate-limit reset…`);
        await new Promise((r) => setTimeout(r, delayMs));
        process.stdout.write(" done\n");
      }
    }

    printTable(
      directResults,
      mcpResults,
      modelName,
      `CodeGraph MCP vs Direct — ${providerLabel}:${modelName}`,
    );
  } finally {
    process.off("SIGINT", onInterrupt);
    await mcpClient?.close();
    await mcpTransport?.close();
    await db?.close();
    await cache?.close();
  }
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  if (compareProviders) {
    await runEval("ollama");
    if (delayMs === 0) {
      console.log(kleurYellow("\nTip: use --delay 65000 with --compare-providers for OpenAI TPM limits.\n"));
    }
    await runEval("openai");
    return;
  }

  const p = cliValues.provider as string | undefined;
  const provider: "ollama" | "openai" | "config" =
    p === "openai" ? "openai" : p === "ollama" ? "ollama" : "config";
  await runEval(provider);
}

main().catch((err: unknown) => {
  console.error("\neval failed:", err);
  process.exit(1);
});
