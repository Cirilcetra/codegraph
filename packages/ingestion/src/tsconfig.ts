import { readFile } from "node:fs/promises";
import path from "node:path";
import type { TsconfigPaths } from "./extractors/resolve.js";

/**
 * Best-effort loader for a repo's TypeScript path-alias table. We deliberately do *not*
 * pull in the `typescript` package or `tsconfig-paths`: we only need the `compilerOptions
 * .baseUrl` + `compilerOptions.paths` fields, and we can parse those out of the JSON
 * ourselves. Real tsconfigs allow comments and trailing commas (JSONC), so we strip
 * those before `JSON.parse`.
 *
 * Resolution order: `tsconfig.json`, then `jsconfig.json` as a fallback for JS-only
 * repos. We do NOT follow the `extends` chain - if a project splits its config across
 * multiple files we'll miss aliases declared in a parent. This is acceptable for v0.1.x
 * and can be made recursive later.
 *
 * Returns `null` when no usable config is found, the file can't be parsed, or it has no
 * `paths` entries.
 */
export async function loadTsconfigPaths(repoRoot: string): Promise<TsconfigPaths | null> {
  for (const name of ["tsconfig.json", "jsconfig.json"]) {
    const raw = await readIfExists(path.join(repoRoot, name));
    if (!raw) continue;
    let parsed: { compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> } };
    try {
      parsed = JSON.parse(stripJsonComments(raw)) as typeof parsed;
    } catch {
      continue;
    }
    const co = parsed.compilerOptions ?? {};
    const paths = co.paths ?? {};
    if (Object.keys(paths).length === 0) continue;
    const baseUrl = (co.baseUrl ?? ".").trim();
    return {
      baseUrl: toPosix(baseUrl),
      paths,
    };
  }
  return null;
}

async function readIfExists(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

/**
 * Strip line + block comments and trailing commas. Naïve but enough for tsconfig: we
 * preserve string contents (including any `//` or `/*` inside them) by walking the
 * source character-by-character with a tiny state machine.
 */
function stripJsonComments(input: string): string {
  let out = "";
  let i = 0;
  let inString = false;
  let stringChar = "";
  while (i < input.length) {
    const c = input[i];
    const next = input[i + 1];
    if (inString) {
      out += c;
      if (c === "\\" && next !== undefined) {
        out += next;
        i += 2;
        continue;
      }
      if (c === stringChar) inString = false;
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      inString = true;
      stringChar = c;
      out += c;
      i++;
      continue;
    }
    if (c === "/" && next === "/") {
      while (i < input.length && input[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && next === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  return removeTrailingCommas(out);
}

function removeTrailingCommas(s: string): string {
  return s.replace(/,\s*([}\]])/g, "$1");
}

function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}
