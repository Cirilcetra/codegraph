import { createHash } from "node:crypto";
import path from "node:path";

/**
 * Deterministic, human-readable repo identifier based on the absolute path.
 * Falls back to a short hash for collisions or weird path characters.
 *
 *   /Users/x/Code/codegraph -> codegraph-aab12cd3
 */
export function repoIdFromPath(absPath: string): string {
  const base = path.basename(path.resolve(absPath));
  const sha = createHash("sha1").update(path.resolve(absPath)).digest("hex").slice(0, 8);
  const safe = base.replace(/[^A-Za-z0-9_-]/g, "_");
  return `${safe}-${sha}`;
}
