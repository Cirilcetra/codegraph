import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const CODEGRAPH_DIR = join(homedir(), ".codegraph");
const ENV_FILE = join(CODEGRAPH_DIR, ".env");

/**
 * Reads `~/.codegraph/.env`, parses `KEY=VALUE` lines, and sets any missing
 * `process.env` entries. Never overwrites existing shell env vars so the
 * caller's shell always takes priority.
 */
export async function loadDotEnv(): Promise<void> {
  let raw: string;
  try {
    raw = await readFile(ENV_FILE, "utf8");
  } catch {
    return;
  }
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx < 1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let value = trimmed.slice(eqIdx + 1).trim();
    // Strip surrounding quotes
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!process.env[key]) {
      process.env[key] = value;
    }
  }
}

/**
 * Appends or updates a key in `~/.codegraph/.env`. Creates the file and
 * directory if they don't exist.
 */
export async function persistApiKey(envVar: string, value: string): Promise<void> {
  await mkdir(CODEGRAPH_DIR, { recursive: true });

  let existing = "";
  try {
    existing = await readFile(ENV_FILE, "utf8");
  } catch {
    // File doesn't exist yet — that's fine.
  }

  const lines = existing.split("\n");
  let found = false;
  const updated = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return line;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx < 1) return line;
    const key = trimmed.slice(0, eqIdx).trim();
    if (key === envVar) {
      found = true;
      return `${envVar}=${value}`;
    }
    return line;
  });

  if (!found) {
    // Ensure there's a newline before the new entry
    if (updated.length > 0 && updated[updated.length - 1] !== "") {
      updated.push("");
    }
    updated.push(`${envVar}=${value}`);
  }

  await writeFile(ENV_FILE, updated.join("\n").replace(/\n{3,}/g, "\n\n"), "utf8");
}

export function envFilePath(): string {
  return ENV_FILE;
}
