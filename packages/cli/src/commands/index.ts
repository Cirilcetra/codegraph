import { rm } from "node:fs/promises";
import path from "node:path";
import { GraphDb, defaultDbPath } from "@codegraph/graph-db";
import { indexRepo } from "@codegraph/ingestion";
import { createLlmRouter } from "@codegraph/llm-router";
import kleur from "kleur";
import { loadConfig } from "../config-store.js";
import { repoIdFromPath } from "../repo-id.js";
import { ProgressBar, makeSpinner, renderStatusTables } from "../ui.js";

export interface IndexCommandOptions {
  repoPath: string;
  noEmbed?: boolean;
  incremental?: boolean | undefined;
}

/**
 * Walks a repository, parses it, optionally embeds every symbol, and writes everything
 * into the embedded Kuzu graph. The command is split into three visible phases - walk,
 * parse, embed - each wrapped in an `ora` spinner so the user sees liveness without
 * scrollbar spam.
 */
export async function runIndexCommand(opts: IndexCommandOptions): Promise<void> {
  const config = await loadConfig();
  const absolutePath = path.resolve(opts.repoPath);
  const repoId = repoIdFromPath(absolutePath);
  const dbPath = config.data.dbPath ?? defaultDbPath();

  console.log(kleur.dim(`repo:    ${absolutePath}`));
  console.log(kleur.dim(`id:      ${repoId}`));
  console.log(kleur.dim(`graph:   ${dbPath}`));
  console.log(
    kleur.dim(
      `llm:     ${config.llm.mode} / gen=${config.llm.generation.provider}:${config.llm.generation.model} / embed=${config.llm.embeddings.provider}:${config.llm.embeddings.model}`,
    ),
  );
  console.log();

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

  let router: Awaited<ReturnType<typeof createLlmRouter>> | undefined;
  if (!opts.noEmbed) {
    const llmSpinner = makeSpinner("Initialising LLM router").start();
    try {
      router = await createLlmRouter({ config: config.llm });
      llmSpinner.succeed("LLM router initialised");
    } catch (err) {
      llmSpinner.warn(
        `LLM router init failed; continuing without embeddings (${err instanceof Error ? err.message : String(err)})`,
      );
      router = undefined;
    }
  }

  // Wrapped in a single-element holder so the closure below can mutate the bar without
  // TypeScript narrowing the outer reference to `never` (control-flow analysis can't see
  // through async callbacks reliably; the holder makes the assignment a property write).
  const bars: { parse: ProgressBar | null; embed: ProgressBar | null } = {
    parse: null,
    embed: null,
  };

  const result = await indexRepo({
    repoId,
    repoPath: absolutePath,
    graphDb,
    ...(router ? { router } : {}),
    skipEmbeddings: opts.noEmbed === true || router === undefined,
    incremental: opts.incremental,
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
        console.log(
          kleur.dim(`upserted ${event.nodes} nodes, ${event.edges} edges`),
        );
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
  await graphDb.close();

  console.log();
  console.log(
    kleur.green().bold(
      `✓ Indexed ${result.nodes} nodes, ${result.edges} edges in ${(result.durationMs / 1000).toFixed(2)}s`,
    ),
  );
  const incrementalInfo = result.skippedFiles > 0
    ? `  skipped=${result.skippedFiles}  changed=${result.changedFiles}  deleted=${result.deletedFiles}`
    : "";
  console.log(
    kleur.dim(
      `  parsed=${result.parsedFiles}  failed=${result.failedFiles}  embeddings=${result.embeddings}  enriched=${result.enriched}  dropped_edges=${result.droppedEdges}${incrementalInfo}`,
    ),
  );
}

export interface StatusCommandOptions {
  repoPath: string;
}

export async function runStatusCommand(opts: StatusCommandOptions): Promise<void> {
  const config = await loadConfig();
  const absolutePath = path.resolve(opts.repoPath);
  const repoId = repoIdFromPath(absolutePath);
  const graphDb = new GraphDb({
    dbPath: config.data.dbPath ?? defaultDbPath(),
    embeddingDimension: config.llm.embeddings.dimension,
  });
  const spinner = makeSpinner("Reading graph").start();
  try {
    await graphDb.connect();
    const stats = await graphDb.stats(repoId);
    await graphDb.close();
    spinner.stop();
    console.log(renderStatusTables(repoId, stats));
  } catch (err) {
    spinner.fail("Failed to read graph");
    throw err;
  }
}

export interface WipeCommandOptions {
  /** Optional repo path. When supplied we wipe only that repo's slice. */
  repoPath?: string;
  /** Skip the confirmation prompt - used by tests and `--force`. */
  yes?: boolean;
}

/**
 * Reset the local graph. Two modes:
 * - With `repoPath`: delete the rows for that single repoId via `DETACH DELETE`. Safe,
 *   leaves other indexed repos intact, doesn't touch the schema.
 * - Without `repoPath`: nuke the entire on-disk graph directory. Used when a schema
 *   change requires a fresh database (e.g. switching embedding dimensions) or when
 *   Kuzu's on-disk metadata gets corrupted.
 *
 * Both modes refuse to run unless `yes` is true, so an accidental `codegraph wipe` in
 * a shared shell never silently deletes work.
 */
export async function runWipeCommand(opts: WipeCommandOptions): Promise<void> {
  const config = await loadConfig();
  const dbPath = config.data.dbPath ?? defaultDbPath();
  if (opts.repoPath) {
    const absolutePath = path.resolve(opts.repoPath);
    const repoId = repoIdFromPath(absolutePath);
    if (!opts.yes) {
      console.log(
        kleur.yellow(
          `Will delete all graph rows for ${kleur.bold(repoId)} (${absolutePath}). Pass --yes to confirm.`,
        ),
      );
      return;
    }
    const spinner = makeSpinner(`Wiping ${repoId}`).start();
    const graphDb = new GraphDb({
      dbPath,
      embeddingDimension: config.llm.embeddings.dimension,
    });
    try {
      await graphDb.connect();
      await graphDb.migrate();
      await graphDb.deleteByRepo(repoId);
      await graphDb.close();
      spinner.succeed(`Removed ${repoId} from ${dbPath}`);
    } catch (err) {
      spinner.fail("Wipe failed");
      throw err;
    }
    return;
  }
  if (!opts.yes) {
    console.log(
      kleur.yellow(
        `Will delete the entire graph directory at ${kleur.bold(dbPath)}. Pass --yes to confirm.`,
      ),
    );
    return;
  }
  const spinner = makeSpinner(`Removing ${dbPath}`).start();
  try {
    // Kuzu 0.11.x stores the database as a single file at `dbPath` plus sibling
    // companion files (`.wal`, `.shadow`, `.tmp`). Removing only `dbPath` leaves the WAL
    // behind, and the next open replays its pending writes against an empty catalog
    // and crashes with `unordered_map::at: key not found`. Sweep the siblings too.
    await Promise.all([
      rm(dbPath, { recursive: true, force: true }),
      rm(`${dbPath}.wal`, { force: true }),
      rm(`${dbPath}.shadow`, { force: true }),
      rm(`${dbPath}.tmp`, { force: true }),
    ]);
    spinner.succeed(`Graph directory removed. Re-run \`codegraph index <repo>\` to rebuild.`);
  } catch (err) {
    spinner.fail("Wipe failed");
    throw err;
  }
}
