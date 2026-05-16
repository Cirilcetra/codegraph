import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { generateBearerToken } from "./server.js";
import type { ServerConfig } from "./types.js";

/**
 * Persisted config file shape. Stays intentionally permissive so we can interoperate with
 * the Phase-1 `~/.codegraph/config.json` that `@codegraph/llm-router` writes.
 *
 * - `mcpToken` is the legacy/Phase-1 location for the bearer token.
 * - `server.bearerToken` is the Phase-2 location. Both are accepted on read; new writes
 *   populate both fields to avoid one writer clobbering another reader.
 * - `data.dbPath` is the optional override for the embedded Kuzu graph directory.
 */
export interface CodegraphConfigFile {
  llm?: Record<string, unknown>;
  data?: { dbPath?: string };
  server?: {
    host?: string;
    port?: number;
    bearerToken?: string;
    cacheTtlSeconds?: number;
  };
  /** Phase-1 alias for `server.bearerToken`. Treated as authoritative if both are set. */
  mcpToken?: string;
  [extra: string]: unknown;
}

/** Default MCP listen port. Used by both server boot and clients via {@link MCP_PORT}. */
export const MCP_PORT = 3748;
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_TTL = 30;

export function defaultConfigPath(): string {
  return resolve(homedir(), ".codegraph", "config.json");
}

export async function readCodegraphConfig(
  path: string = defaultConfigPath(),
): Promise<CodegraphConfigFile> {
  try {
    const raw = await readFile(path, "utf8");
    return JSON.parse(raw) as CodegraphConfigFile;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
}

export async function writeCodegraphConfig(
  config: CodegraphConfigFile,
  path: string = defaultConfigPath(),
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

/**
 * Resolve runtime server config from (in order): CLI overrides, config file,
 * environment variables, then hard-coded defaults. Generates and persists a bearer token
 * the first time so users don't have to think about it.
 */
export async function resolveServerConfig(opts: {
  configPath?: string;
  overrides?: Partial<ServerConfig>;
}): Promise<{ config: ServerConfig; configPath: string; created: boolean }> {
  const path = opts.configPath ?? defaultConfigPath();
  const fileConfig = await readCodegraphConfig(path);
  const env = process.env;

  let bearerToken =
    opts.overrides?.bearerToken ??
    fileConfig.mcpToken ??
    fileConfig.server?.bearerToken ??
    env.CODEGRAPH_BEARER_TOKEN ??
    "";
  let created = false;
  if (!bearerToken) {
    bearerToken = generateBearerToken();
    created = true;
    await writeCodegraphConfig(
      {
        ...fileConfig,
        mcpToken: bearerToken,
        server: { ...(fileConfig.server ?? {}), bearerToken },
      },
      path,
    );
  }

  const config: ServerConfig = {
    host: opts.overrides?.host ?? fileConfig.server?.host ?? env.CODEGRAPH_HOST ?? DEFAULT_HOST,
    port:
      opts.overrides?.port ??
      fileConfig.server?.port ??
      (env.CODEGRAPH_PORT ? Number(env.CODEGRAPH_PORT) : MCP_PORT),
    bearerToken,
    cacheTtlSeconds:
      opts.overrides?.cacheTtlSeconds ??
      fileConfig.server?.cacheTtlSeconds ??
      (env.CODEGRAPH_CACHE_TTL ? Number(env.CODEGRAPH_CACHE_TTL) : DEFAULT_TTL),
  };
  return { config, configPath: path, created };
}

/**
 * Resolve the on-disk Kuzu database path from (in order): the config file, the
 * `CODEGRAPH_DB_PATH` env var, then `undefined` (which lets `@codegraph/graph-db` fall
 * back to its own `~/.codegraph/graph` default).
 */
export function resolveDbPath(fileConfig: CodegraphConfigFile): string | undefined {
  return fileConfig.data?.dbPath ?? process.env.CODEGRAPH_DB_PATH ?? undefined;
}
