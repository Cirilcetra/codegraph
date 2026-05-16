import { createHash } from "node:crypto";
import type { NodeKind } from "./kinds.js";

/**
 * Compute a stable graph node ID of the form `${repoId}:${kind}:${sha1(path#name#line)}`.
 *
 * The hash is deterministic across runs as long as `path`, `name`, and `line` are stable,
 * so an `upsertNodes` pass over a repo will overwrite the same nodes rather than producing
 * duplicates.
 */
export function makeNodeId(input: {
  repoId: string;
  kind: NodeKind;
  path: string;
  name: string;
  line?: number;
}): string {
  const { repoId, kind, path, name, line } = input;
  const fingerprint = `${path}#${name}#${line ?? 0}`;
  const hash = createHash("sha1").update(fingerprint).digest("hex");
  return `${repoId}:${kind}:${hash}`;
}

/** Compute a stable repo ID from an absolute path. */
export function makeRepoId(absolutePath: string): string {
  return createHash("sha1").update(absolutePath).digest("hex").slice(0, 12);
}

/** Convenience wrapper: stable ID for a File node. */
export function makeFileId(input: { repoId: string; path: string }): string {
  return makeNodeId({ repoId: input.repoId, kind: "File", path: input.path, name: input.path });
}
