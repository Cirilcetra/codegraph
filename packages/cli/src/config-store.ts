import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { type CodegraphConfig, DEFAULT_CONFIG } from "@codegraph/shared";

const CONFIG_DIR = path.join(os.homedir(), ".codegraph");
const CONFIG_FILE = path.join(CONFIG_DIR, "config.json");

export function configPath(): string {
  return CONFIG_FILE;
}

export async function loadConfig(): Promise<CodegraphConfig> {
  try {
    const raw = await readFile(CONFIG_FILE, "utf8");
    const parsed = JSON.parse(raw) as Partial<CodegraphConfig>;
    return mergeConfig(DEFAULT_CONFIG, parsed);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return DEFAULT_CONFIG;
    }
    throw err;
  }
}

export async function saveConfig(config: CodegraphConfig): Promise<void> {
  await mkdir(CONFIG_DIR, { recursive: true });
  await writeFile(CONFIG_FILE, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

function mergeConfig(base: CodegraphConfig, override: Partial<CodegraphConfig>): CodegraphConfig {
  return {
    llm: {
      ...base.llm,
      ...(override.llm ?? {}),
      generation: { ...base.llm.generation, ...(override.llm?.generation ?? {}) },
      embeddings: { ...base.llm.embeddings, ...(override.llm?.embeddings ?? {}) },
    },
    server: { ...base.server, ...(override.server ?? {}) },
    data: { ...base.data, ...(override.data ?? {}) },
  };
}
