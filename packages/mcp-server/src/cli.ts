import { Command } from "commander";
import { startMcpServer } from "./bootstrap.js";
import { MCP_PORT, defaultConfigPath, resolveServerConfig } from "./config.js";

const program = new Command();

program
  .name("codegraph-mcp")
  .description("Local Model Context Protocol server for the CodeGraph knowledge graph")
  .version("0.0.0");

program
  .command("serve", { isDefault: true })
  .description("Boot the SSE MCP server on the configured port (default 3748).")
  .option("--port <port>", "TCP port to bind", (v) => Number(v), MCP_PORT)
  .option("--host <host>", "Host to bind (default 127.0.0.1)")
  .option("--config <path>", "Path to codegraph config", defaultConfigPath())
  .option("--db-path <path>", "Override the embedded Kuzu graph directory")
  .action(
    async (opts: {
      port: number;
      host?: string;
      config: string;
      dbPath?: string;
    }) => {
      const started = await startMcpServer({
        port: opts.port,
        ...(opts.host !== undefined ? { host: opts.host } : {}),
        configPath: opts.config,
        ...(opts.dbPath !== undefined ? { dbPath: opts.dbPath } : {}),
      });
      process.stdout.write(
        `codegraph mcp listening on http://${started.address.host}:${started.address.port}/mcp\n`,
      );

      const shutdown = async (signal: NodeJS.Signals) => {
        process.stderr.write(`shutting down (${signal})\n`);
        try {
          await started.close();
        } catch (err) {
          process.stderr.write(
            `shutdown failed: ${err instanceof Error ? err.message : String(err)}\n`,
          );
        }
        process.exit(0);
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
      // Hold the event loop open. The signal handlers exit when triggered.
      await new Promise<void>(() => {});
    },
  );

program
  .command("print-token")
  .description("Print the configured bearer token, generating one on first run.")
  .option("--config <path>", "Path to codegraph config", defaultConfigPath())
  .action(async (opts: { config: string }) => {
    const { config } = await resolveServerConfig({ configPath: opts.config });
    process.stdout.write(`${config.bearerToken}\n`);
  });

program.parseAsync(process.argv).catch((err) => {
  process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
