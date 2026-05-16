import { exec } from "node:child_process";
import { MCP_PORT } from "@codegraph/mcp-server";
import kleur from "kleur";

const DEFAULT_HOST = "127.0.0.1";

/**
 * Open `url` in the OS default browser.
 * Uses `open` (macOS/BSD), `xdg-open` (Linux), or `start` (Windows).
 */
function openBrowser(url: string): void {
  const cmd =
    process.platform === "darwin"
      ? `open "${url}"`
      : process.platform === "win32"
        ? `start "" "${url}"`
        : `xdg-open "${url}"`;
  exec(cmd, (err) => {
    if (err) {
      process.stderr.write(
        `${kleur.yellow("!")} Could not open browser automatically. Open manually:\n  ${kleur.cyan(url)}\n`,
      );
    }
  });
}

/**
 * Probe whether the MCP server is already listening by hitting /healthz.
 * Returns true when the server responds 200, false on any error/non-200.
 */
async function isServerUp(host: string, port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://${host}:${port}/healthz`, {
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export interface ViewCommandOptions {
  port?: number;
  host?: string;
}

/**
 * Open the CodeGraph graph viewer in the default browser.
 *
 * Checks whether `codegraph serve` is running first. If the server is not up,
 * prints a helpful message and exits. If it is up, opens
 * `http://<host>:<port>/viewer` in the default browser.
 */
export async function runViewCommand(opts: ViewCommandOptions = {}): Promise<void> {
  const host = opts.host ?? DEFAULT_HOST;
  const port = opts.port ?? MCP_PORT;
  const viewerUrl = `http://${host}:${port}/viewer`;

  process.stdout.write(kleur.dim(`Checking server at http://${host}:${port}/healthz …\n`));

  const up = await isServerUp(host, port);

  if (!up) {
    process.stdout.write(
      [
        "",
        `${kleur.red("✗")} CodeGraph server is not running.`,
        "",
        `  Start it with:  ${kleur.cyan("codegraph serve")}`,
        `  Then re-run:    ${kleur.cyan("codegraph view")}`,
        "",
      ].join("\n"),
    );
    process.exit(1);
  }

  process.stdout.write(`${kleur.green("✓")} Server is up. Opening ${kleur.cyan(viewerUrl)} …\n`);
  openBrowser(viewerUrl);
}
