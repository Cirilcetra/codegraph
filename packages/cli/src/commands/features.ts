import path from "node:path";
import { GraphDb, defaultDbPath } from "@codegraph/graph-db";
import { buildFeatureClusters } from "@codegraph/ingestion";
import { createLlmRouter } from "@codegraph/llm-router";
import kleur from "kleur";
import { loadConfig } from "../config-store.js";
import { repoIdFromPath } from "../repo-id.js";
import { makeSpinner } from "../ui.js";

export interface FeaturesCommandOptions {
  repoPath: string;
  /** Minimum cluster size to keep. Default: 3. */
  minSize?: number;
}

/**
 * Build feature clusters for an already-indexed repo using Louvain community detection.
 * Results are upserted directly into the graph so `list_features` / `describe_feature`
 * MCP tools can immediately access them.
 */
export async function runFeaturesBuildCommand(opts: FeaturesCommandOptions): Promise<void> {
  const config = await loadConfig();
  const absolutePath = path.resolve(opts.repoPath);
  const repoId = repoIdFromPath(absolutePath);
  const dbPath = config.data.dbPath ?? defaultDbPath();

  console.log(kleur.dim(`repo:  ${absolutePath}`));
  console.log(kleur.dim(`id:    ${repoId}`));
  console.log(kleur.dim(`graph: ${dbPath}`));
  console.log();

  const graphDb = new GraphDb({
    dbPath,
    embeddingDimension: config.llm.embeddings.dimension,
  });

  const dbSpinner = makeSpinner("Opening graph").start();
  try {
    await graphDb.connect();
    await graphDb.migrate();
    dbSpinner.succeed("Graph ready");
  } catch (err) {
    dbSpinner.fail("Failed to open graph");
    throw err;
  }

  const llmSpinner = makeSpinner("Initialising LLM router").start();
  let router: Awaited<ReturnType<typeof createLlmRouter>>;
  try {
    router = await createLlmRouter({ config: config.llm });
    llmSpinner.succeed("LLM router ready");
  } catch (err) {
    llmSpinner.fail("LLM router init failed");
    await graphDb.close();
    throw err;
  }

  const clusterSpinner = makeSpinner("Building feature clusters").start();
  try {
    const result = await buildFeatureClusters({
      repoId,
      // Wrap GraphDb so buildFeatureClusters gets plain T[] rows instead of QueryResult<T>
      graph: {
        query: async (cypher: string, params?: Record<string, unknown>) => {
          const r = await graphDb.query(cypher, params ?? {});
          return r.data;
        },
      },
      llm: router,
      minClusterSize: opts.minSize ?? 3,
      onProgress: (msg) => {
        clusterSpinner.text = msg;
      },
    });

    if (result.featureNodes.length === 0) {
      clusterSpinner.warn(
        `No clusters met the minimum size threshold (${opts.minSize ?? 3}). ` +
          "Try re-indexing with more code symbols or lowering --min-size.",
      );
      await graphDb.close();
      return;
    }

    // Upsert Feature nodes and BELONGS_TO_FEATURE edges
    await graphDb.upsertNodes(result.featureNodes as never);
    await graphDb.upsertEdges(result.edges as never);

    clusterSpinner.succeed(
      `Built ${result.featureNodes.length} features ` +
        `(${result.rawClusterCount} raw communities detected)`,
    );

    console.log();
    console.log(kleur.green().bold(`✓ ${result.featureNodes.length} feature clusters written to graph`));
    console.log(
      kleur.dim(
        "  Run `codegraph features list <path>` or call list_features() via MCP to browse them.",
      ),
    );
  } catch (err) {
    clusterSpinner.fail("Feature clustering failed");
    throw err;
  } finally {
    await graphDb.close();
  }
}

/**
 * List all feature clusters stored in the graph for the given repo.
 */
export async function runFeaturesListCommand(opts: { repoPath: string }): Promise<void> {
  const config = await loadConfig();
  const absolutePath = path.resolve(opts.repoPath);
  const repoId = repoIdFromPath(absolutePath);
  const dbPath = config.data.dbPath ?? defaultDbPath();

  const graphDb = new GraphDb({
    dbPath,
    embeddingDimension: config.llm.embeddings.dimension,
  });

  const spinner = makeSpinner("Querying features").start();
  try {
    await graphDb.connect();

    const result = await graphDb.query<{
      name: string;
      purpose: string;
      memberCount: number;
    }>(
      `MATCH (f:Symbol {kind: "Feature", repoId: $repoId})
       OPTIONAL MATCH (s:Symbol)-[:BELONGS_TO_FEATURE]->(f)
       WHERE s.kind <> 'Feature' AND s.kind <> 'Document'
       RETURN f.name AS name, f.featurePurpose AS purpose,
              count(s) AS memberCount
       ORDER BY memberCount DESC`,
      { repoId },
    );
    const rows = result.data;

    spinner.stop();

    if (rows.length === 0) {
      console.log(
        kleur.yellow(
          "No feature clusters found for this repo. " +
            "Run `codegraph features build <path>` first.",
        ),
      );
      return;
    }

    console.log(kleur.bold(`${rows.length} features in ${path.basename(absolutePath)}\n`));

    for (const row of rows) {
      const count = kleur.dim(`(${Number(row.memberCount)} symbols)`);
      const purpose = row.purpose ? kleur.dim(` — ${row.purpose}`) : "";
      console.log(`  ${kleur.cyan(row.name)} ${count}${purpose}`);
    }

    console.log(
      `\n${kleur.dim("Use describe_feature(name) via MCP or run with --verbose for entry points.")}`,
    );
  } catch (err) {
    spinner.fail("Query failed");
    throw err;
  } finally {
    await graphDb.close();
  }
}
