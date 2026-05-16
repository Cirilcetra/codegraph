import path from "node:path";
import { type GraphEdge, type GraphNode, makeFileId } from "@codegraph/shared";

export interface ResolveInput {
  repoId: string;
  /** All nodes from all parsed files in the current index pass. */
  nodes: GraphNode[];
  /** All edges with `unresolvedTargetName` set on IMPORTS/CALLS/RENDERS/INHERITS. */
  edges: GraphEdge[];
  /** Repo paths of files that successfully parsed, used for IMPORTS resolution. */
  knownFilePaths: Set<string>;
  /**
   * Optional TypeScript-style path aliases extracted from `tsconfig.json` /
   * `jsconfig.json`. When supplied, imports that don't start with `.` or `/` are
   * matched against the alias table before being dropped as "third-party".
   */
  tsconfigPaths?: TsconfigPaths;
}

/**
 * Subset of TS `compilerOptions` we use for resolution. `baseUrl` is repo-relative
 * (POSIX), `paths` maps an alias spec like `"@/*"` to one or more replacements like
 * `["src/*"]`. The replacement targets are also repo-relative.
 */
export interface TsconfigPaths {
  baseUrl: string;
  paths: Record<string, string[]>;
}

export interface ResolveResult {
  resolved: GraphEdge[];
  dropped: number;
}

const EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py"];

/**
 * Files that count as a "directory import" target. JS uses `index.<ext>`;
 * Python uses `__init__.py`. We try all of these for every candidate stem
 * regardless of language: collisions are impossible because the file sets
 * never overlap, and keeping one list avoids threading the source file's
 * language through every resolver call.
 */
const DIRECTORY_INDEX_FILES = [
  "index.ts",
  "index.tsx",
  "index.js",
  "index.jsx",
  "index.mjs",
  "index.cjs",
  "__init__.py",
];

/**
 * Second pass that converts the *names* captured during single-file
 * extraction into concrete `toId` values. Edges whose target can't be
 * resolved are dropped silently (and counted in `dropped`) - they
 * commonly point at npm packages or unindexed code.
 */
export function resolveEdges(input: ResolveInput): ResolveResult {
  // Symbol lookup by name. When the same name appears in multiple files,
  // the first one wins; Phase 4's LSP integration will replace this with
  // type-aware resolution.
  const byName = new Map<string, string>();
  // Function/class/component/etc -> first node id with that name.
  for (const n of input.nodes) {
    if (n.kind === "File") continue;
    if (!byName.has(n.name)) byName.set(n.name, n.id);
  }

  const out: GraphEdge[] = [];
  let dropped = 0;

  for (const edge of input.edges) {
    if (edge.toId) {
      out.push(edge);
      continue;
    }
    if (!edge.unresolvedTargetName) {
      dropped++;
      continue;
    }
    if (edge.kind === "IMPORTS") {
      const resolved = resolveImportPath({
        repoId: input.repoId,
        fromPath: edge.fromPath ?? "",
        spec: edge.unresolvedTargetName,
        known: input.knownFilePaths,
        ...(input.tsconfigPaths ? { tsconfigPaths: input.tsconfigPaths } : {}),
      });
      if (!resolved) {
        dropped++;
        continue;
      }
      const targetId = makeFileId({ repoId: input.repoId, path: resolved });
      const { unresolvedTargetName: _unused, ...rest } = edge;
      out.push({ ...rest, toId: targetId, toPath: resolved });
      continue;
    }
    const targetId = byName.get(edge.unresolvedTargetName);
    if (!targetId) {
      dropped++;
      continue;
    }
    const { unresolvedTargetName: _unused, ...rest } = edge;
    out.push({ ...rest, toId: targetId });
  }

  return { resolved: out, dropped };
}

interface ResolveImportInput {
  repoId: string;
  fromPath: string;
  spec: string;
  known: Set<string>;
  tsconfigPaths?: TsconfigPaths;
}

function resolveImportPath(input: ResolveImportInput): string | null {
  const { fromPath, spec, known, tsconfigPaths } = input;
  // Relative or rooted spec: classic node-style resolution.
  if (spec.startsWith(".") || spec.startsWith("/")) {
    const baseDir = path.posix.dirname(toPosix(fromPath));
    const joined = path.posix.normalize(path.posix.join(baseDir, toPosix(spec)));
    return firstMatchingCandidate(joined, known);
  }
  // Non-relative spec: maybe a TS path alias (`@/foo`, `~/foo`, `components/Foo`)?
  // Walk the alias table, longest pattern first, and try every replacement.
  if (tsconfigPaths) {
    const candidates = expandAliasCandidates(spec, tsconfigPaths);
    for (const c of candidates) {
      const resolved = firstMatchingCandidate(c, known);
      if (resolved) return resolved;
    }
  }
  // Final fallback: treat the spec as a repo-root-relative path. This catches
  // Python absolute imports (`from app.services import auth` was rewritten to
  // `app/services` by the Python extractor) and any in-repo JS imports that
  // bypassed tsconfig aliases. Third-party packages still fall through to
  // null because their stems don't match any indexed file.
  const fromRoot = firstMatchingCandidate(toPosix(spec), known);
  if (fromRoot) return fromRoot;
  return null;
}

/**
 * For a literal repo-relative path (no extension assumed), try the literal, every
 * known source extension, and a `/index.<ext>` directory entry. Modern ESM commonly
 * writes `./foo.js` even when the source is `./foo.ts`, so we strip an existing
 * extension before trying each candidate.
 */
function firstMatchingCandidate(joined: string, known: Set<string>): string | null {
  const candidates: string[] = [joined];
  const ext = path.posix.extname(joined);
  const stem = ext ? joined.slice(0, -ext.length) : joined;
  for (const e of EXTENSIONS) candidates.push(`${stem}${e}`);
  for (const indexFile of DIRECTORY_INDEX_FILES) candidates.push(`${stem}/${indexFile}`);
  for (const c of candidates) {
    if (known.has(c)) return c;
  }
  return null;
}

/**
 * Expand a non-relative import against the tsconfig `paths` table. Patterns ending in
 * `/*` are treated as prefix matches and the trailing slice is grafted onto each
 * replacement; bare patterns are exact-match aliases. Replacements are joined with
 * `baseUrl` (also repo-relative) so we end up with repo-relative POSIX paths to feed
 * into `firstMatchingCandidate`.
 *
 * Longest pattern wins, matching the TS compiler's precedence rule.
 */
function expandAliasCandidates(spec: string, cfg: TsconfigPaths): string[] {
  const sortedPatterns = Object.keys(cfg.paths).sort((a, b) => b.length - a.length);
  const out: string[] = [];
  for (const pattern of sortedPatterns) {
    const replacements = cfg.paths[pattern] ?? [];
    if (pattern.endsWith("/*")) {
      const prefix = pattern.slice(0, -1); // keep trailing "/"
      if (!spec.startsWith(prefix)) continue;
      const tail = spec.slice(prefix.length);
      for (const r of replacements) {
        const rTail = r.endsWith("/*") ? r.slice(0, -1) : r.endsWith("*") ? r.slice(0, -1) : r;
        const joined = path.posix.normalize(
          path.posix.join(toPosix(cfg.baseUrl), `${rTail}${tail}`),
        );
        out.push(joined);
      }
    } else if (spec === pattern) {
      for (const r of replacements) {
        const joined = path.posix.normalize(path.posix.join(toPosix(cfg.baseUrl), r));
        out.push(joined);
      }
    }
  }
  return out;
}

function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}
