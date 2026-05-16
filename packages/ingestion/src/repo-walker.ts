import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import ignore, { type Ignore } from "ignore";

/**
 * Directories we never traverse regardless of .gitignore contents. Mix of:
 * - VCS / IDE metadata (`.git`, `.idea`, `.vscode`)
 * - JS/TS build + tool caches (`node_modules`, `dist`, `build`, `out`, `.next`,
 *   `.turbo`, `.cache`, `coverage`, `.parcel-cache`, `.svelte-kit`, `.nuxt`)
 * - Python virtualenvs and caches (`venv`, `.venv`, `env`, `.env.local`, `__pycache__`,
 *   `site-packages`, `.pytest_cache`, `.mypy_cache`, `.ruff_cache`, `.tox`, `.eggs`)
 * - Rust / Go / Java / Swift build dirs (`target`, `vendor`, `Pods`, `DerivedData`)
 * - Test-runner artifacts and OS metadata (`.nyc_output`, `__snapshots__` we keep
 *   because they're useful; `.DS_Store` files filter naturally on read).
 *
 * Without these, walking a real-world repo (especially one with a Python `venv/` or
 * a checked-in `vendor/`) will pull in tens of thousands of irrelevant files and tank
 * indexing time + graph signal-to-noise.
 */
const ALWAYS_SKIP_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  ".next",
  ".nuxt",
  ".svelte-kit",
  "dist",
  "build",
  "out",
  ".turbo",
  ".cache",
  ".parcel-cache",
  "coverage",
  ".nyc_output",
  ".idea",
  ".vscode",
  ".vs",
  "venv",
  ".venv",
  "env",
  "__pycache__",
  "site-packages",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  ".eggs",
  "target",
  "vendor",
  "Pods",
  "DerivedData",
  ".gradle",
  ".terraform",
]);

/**
 * DFS over `root`. Honors the *root* `.gitignore` and the always-skip
 * directory set above. Nested `.gitignore` files (e.g. one inside
 * `packages/foo/`) are intentionally ignored for Phase 1 simplicity -
 * monorepos hit this limitation rarely because the root file usually
 * captures shared exclusions. Returns repo-relative POSIX paths.
 */
export async function walkRepo(root: string): Promise<string[]> {
  const base = path.resolve(root);
  const matcher = ignore();
  await loadGitignoreInto(matcher, base);
  const out: string[] = [];
  await walkDir(base, "", matcher, out);
  return out.sort();
}

async function walkDir(
  absDir: string,
  relDir: string,
  ig: Ignore,
  out: string[],
): Promise<void> {
  let entries: import("node:fs").Dirent<string>[];
  try {
    entries = await readdir(absDir, { withFileTypes: true, encoding: "utf8" });
  } catch {
    return;
  }
  for (const entry of entries) {
    const name = entry.name;
    const rel = relDir ? `${relDir}/${name}` : name;
    const abs = path.join(absDir, name);
    if (entry.isDirectory()) {
      if (ALWAYS_SKIP_DIRS.has(name)) continue;
      // `ignore` expects a trailing slash to test directories.
      if (ig.ignores(`${rel}/`)) continue;
      await walkDir(abs, rel, ig, out);
    } else if (entry.isFile()) {
      if (ig.ignores(rel)) continue;
      const s = await safeStat(abs);
      if (s && s.size > 2_000_000) continue;
      out.push(rel);
    }
  }
}

async function loadGitignoreInto(ig: Ignore, absDir: string): Promise<void> {
  const file = path.join(absDir, ".gitignore");
  try {
    const text = await readFile(file, "utf8");
    ig.add(text);
  } catch {
    // Missing or unreadable .gitignore - fine.
  }
}

async function safeStat(p: string): Promise<Awaited<ReturnType<typeof stat>> | null> {
  try {
    return await stat(p);
  } catch {
    return null;
  }
}
