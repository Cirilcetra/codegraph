import path from "node:path";
import { GraphDb, defaultDbPath } from "@codegraph/graph-db";
import { ingestMemory } from "@codegraph/ingestion";
import { createLlmRouter } from "@codegraph/llm-router";
import kleur from "kleur";
import { loadConfig } from "../config-store.js";
import {
  homeMemoryDir,
  loadMemoryEntries,
  loadMcpQueryLog,
  repoMemoryDir,
  saveMemoryEntry,
} from "../memory-store.js";
import { repoIdFromPath } from "../repo-id.js";
import { makeSpinner } from "../ui.js";

export interface MemoryIngestOptions {
  repoPath: string;
}

/** Run the memory distillation pipeline. */
export async function runMemoryIngestCommand(opts: MemoryIngestOptions): Promise<void> {
  const config = await loadConfig();
  const absoluteRepo = path.resolve(opts.repoPath);
  const repoId = repoIdFromPath(absoluteRepo);
  const dbPath = config.data.dbPath ?? defaultDbPath();

  const graphDb = new GraphDb({ dbPath, embeddingDimension: config.llm.embeddings.dimension });

  const connectSpinner = makeSpinner("Opening graph").start();
  try {
    await graphDb.connect();
    await graphDb.migrate();
    connectSpinner.succeed("Graph ready");
  } catch (err) {
    connectSpinner.fail("Failed to open graph");
    throw err;
  }

  const llmSpinner = makeSpinner("Initialising LLM router").start();
  let router: Awaited<ReturnType<typeof createLlmRouter>>;
  try {
    router = await createLlmRouter({ config: config.llm });
    llmSpinner.succeed("LLM router ready");
  } catch (err) {
    llmSpinner.fail("LLM router failed");
    await graphDb.close();
    throw err;
  }

  const distillSpinner = makeSpinner("Distilling memories").start();
  try {
    const result = await ingestMemory({
      repoId,
      repoPath: absoluteRepo,
      graphDb,
      router,
    });
    await graphDb.close();
    distillSpinner.succeed("Memory distillation complete");
    console.log();
    console.log(
      kleur.green().bold(
        `✓ ${result.filesRead} sources read → ${result.memoriesCreated} memories created, ${result.aboutEdges} ABOUT edges`,
      ),
    );
  } catch (err) {
    distillSpinner.fail("Memory distillation failed");
    await graphDb.close();
    throw err;
  }
}

export interface MemoryShowOptions {
  repoPath: string;
  symbol: string;
}

/** Print all memory entries for a symbol. */
export async function runMemoryShowCommand(opts: MemoryShowOptions): Promise<void> {
  const config = await loadConfig();
  const absoluteRepo = path.resolve(opts.repoPath);
  const repoId = repoIdFromPath(absoluteRepo);
  const dbPath = config.data.dbPath ?? defaultDbPath();

  const graphDb = new GraphDb({ dbPath, embeddingDimension: config.llm.embeddings.dimension });
  try {
    await graphDb.connect();
    const rows = await graphDb.query<{
      title: string;
      memoryKind: string;
      content: string;
      createdAt: string;
    }>(
      `MATCH (m:Symbol {kind: 'Memory'})-[:ABOUT]->(s:Symbol)
         WHERE s.repoId = $repoId AND s.name = $symbol AND m.supersededBy = ''
         RETURN m.name AS title, m.memoryKind AS memoryKind,
                m.content AS content, m.createdAt AS createdAt
         ORDER BY m.createdAt DESC`,
      { repoId, symbol: opts.symbol },
    );
    await graphDb.close();

    if (rows.data.length === 0) {
      console.log(kleur.dim(`No memories found for symbol '${opts.symbol}'.`));
      return;
    }

    console.log(kleur.bold(`Memories for '${opts.symbol}' (${rows.data.length}):`));
    console.log();
    for (const row of rows.data) {
      const badge =
        row.memoryKind === "decision"
          ? kleur.cyan("[decision]")
          : row.memoryKind === "gotcha"
            ? kleur.yellow("[gotcha]")
            : kleur.dim("[context]");
      console.log(`${badge} ${kleur.bold(row.title)}`);
      console.log(kleur.dim(`  ${row.content}`));
      console.log(kleur.dim(`  ${row.createdAt}`));
      console.log();
    }
  } catch (err) {
    await graphDb.close();
    throw err;
  }
}

export interface MemoryPromoteOptions {
  repoPath: string;
}

/**
 * "Promote" raw transcripts: reads the home-dir memory entries and writes
 * team-shareable Markdown files into the repo's `.codegraph/memory/` directory.
 * Personal entries are skipped automatically.
 */
export async function runMemoryPromoteCommand(opts: MemoryPromoteOptions): Promise<void> {
  const absoluteRepo = path.resolve(opts.repoPath);
  const repoId = repoIdFromPath(absoluteRepo);

  const spinner = makeSpinner("Promoting memories").start();

  const entries = await loadMemoryEntries({ repoPath: absoluteRepo, repoId });
  let promoted = 0;

  for (const entry of entries) {
    if (entry.kind === "personal") continue; // never promote personal
    try {
      await saveMemoryEntry(entry, { repoPath: absoluteRepo, repoId });
      promoted++;
    } catch {
      // Best-effort
    }
  }

  spinner.succeed(`Promoted ${promoted} memories to ${repoMemoryDir(absoluteRepo)}`);
}

export interface MemoryExportOptions {
  repoPath: string;
  outputPath?: string;
}

/** Export all memories (repo + home) as a single Markdown document. */
export async function runMemoryExportCommand(opts: MemoryExportOptions): Promise<void> {
  const absoluteRepo = path.resolve(opts.repoPath);
  const repoId = repoIdFromPath(absoluteRepo);

  const entries = await loadMemoryEntries({ repoPath: absoluteRepo, repoId });
  const queryLog = await loadMcpQueryLog(repoId);

  const lines: string[] = [
    `# CodeGraph Memory Export`,
    `> Generated: ${new Date().toISOString()}`,
    `> Repo: ${absoluteRepo}`,
    "",
  ];

  for (const [kind, label] of [
    ["decision", "Decisions"],
    ["gotcha", "Gotchas"],
    ["context", "Context"],
  ] as const) {
    const group = entries.filter((e) => e.kind === kind);
    if (group.length === 0) continue;
    lines.push(`## ${label}`);
    for (const e of group) {
      lines.push(`### ${e.title}`);
      if (e.symbol) lines.push(`_Symbol: \`${e.symbol}\`_`);
      lines.push("", e.content, "");
    }
  }

  if (queryLog.length > 0) {
    lines.push("## Recent MCP Queries", "");
    for (const entry of queryLog.slice(-50)) {
      lines.push(`- \`${entry.tool}\` @ ${entry.ts}: ${entry.resultSummary.slice(0, 80)}`);
    }
  }

  const output = lines.join("\n");
  const outPath = opts.outputPath ?? path.join(absoluteRepo, ".codegraph", "memory-export.md");

  const { writeFile, mkdir } = await import("node:fs/promises");
  await mkdir(path.dirname(outPath), { recursive: true });
  await writeFile(outPath, output, "utf8");

  console.log(kleur.green(`✓ Exported ${entries.length} memories to ${outPath}`));
  console.log(kleur.dim(`  home: ${homeMemoryDir(repoId)}`));
  console.log(kleur.dim(`  repo: ${repoMemoryDir(absoluteRepo)}`));
}
