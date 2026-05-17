import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bench, describe, beforeAll } from "vitest";
import { detectLanguage, extractFile, resolveEdges, walkRepo } from "@codegraph/ingestion";
import { parseSource } from "@codegraph/ingestion";
import type { GraphEdge, GraphNode } from "@codegraph/shared";

const dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.resolve(dirname, "..", "..", "..", "fixtures", "sample-app");

// ── Shared fixture state loaded once before all benches ──────────────────────

let tsSource = "";
let tsxSource = "";
let allNodes: GraphNode[] = [];
let allEdges: GraphEdge[] = [];
let knownFilePaths: Set<string>;

beforeAll(async () => {
  tsSource = await readFile(path.join(FIXTURE, "src/services/userService.ts"), "utf8");
  tsxSource = await readFile(path.join(FIXTURE, "src/components/Card.tsx"), "utf8");

  // Warm up WASM so the grammar-load cost isn't folded into the first bench
  // iteration. extractFile triggers Parser.init() internally on first call.
  await parseSource(tsSource, "typescript");
  await parseSource(tsxSource, "tsx");

  // Pre-extract all fixture files once so resolveEdges benches measure only
  // the resolution step, not file I/O + parsing.
  const files = await walkRepo(FIXTURE);
  const parsable = files
    .map((rel) => ({ rel, language: detectLanguage(rel) }))
    .filter(
      (f): f is { rel: string; language: NonNullable<ReturnType<typeof detectLanguage>> } =>
        f.language !== null,
    );
  knownFilePaths = new Set(parsable.map((f) => f.rel));

  for (const entry of parsable) {
    const abs = path.join(FIXTURE, entry.rel);
    const source = await readFile(abs, "utf8");
    const result = await extractFile({
      repoId: "bench",
      relativePath: entry.rel,
      absolutePath: abs,
      language: entry.language,
      source,
    });
    allNodes.push(result.file, ...result.nodes);
    allEdges.push(...result.edges);
  }
});

// ── 1. Tree-sitter parse ─────────────────────────────────────────────────────

describe("parseSource", () => {
  bench("TypeScript file (~50 lines)", async () => {
    await parseSource(tsSource, "typescript");
  });

  bench("TSX file (~15 lines)", async () => {
    await parseSource(tsxSource, "tsx");
  });
});

// ── 2. Full extraction (parse + AST walk + node/edge emit) ───────────────────

describe("extractFile", () => {
  bench("TypeScript service file", async () => {
    await extractFile({
      repoId: "bench",
      relativePath: "src/services/userService.ts",
      absolutePath: path.join(FIXTURE, "src/services/userService.ts"),
      language: "typescript",
      source: tsSource,
    });
  });

  bench("TSX component file", async () => {
    await extractFile({
      repoId: "bench",
      relativePath: "src/components/Card.tsx",
      absolutePath: path.join(FIXTURE, "src/components/Card.tsx"),
      language: "tsx",
      source: tsxSource,
    });
  });
});

// ── 3. Cross-file edge resolution ────────────────────────────────────────────

describe("resolveEdges", () => {
  bench("full fixture (~12 files, all languages)", () => {
    resolveEdges({
      repoId: "bench",
      nodes: allNodes,
      edges: allEdges,
      knownFilePaths,
    });
  });
});

// ── 4. Repo walk (gitignore-aware file enumeration) ──────────────────────────

describe("walkRepo", () => {
  bench("sample-app fixture (~14 files)", async () => {
    await walkRepo(FIXTURE);
  });
});
