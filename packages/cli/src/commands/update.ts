import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { confirm } from "@inquirer/prompts";
import kleur from "kleur";
import { PACKAGE_NAME, PACKAGE_VERSION, isGlobalInstall } from "../version.js";
import { makeSpinner } from "../ui.js";

const execFileAsync = promisify(execFile);

export interface UpdateCommandOptions {
  /** Only print current vs latest; do not install. */
  check?: boolean;
  /** Skip the confirmation prompt and run `npm install -g` immediately. */
  yes?: boolean;
  /** npm dist-tag to install (default `latest`). */
  tag?: string;
}

/**
 * Compare two semver strings (major.minor.patch). Returns negative if a < b, positive if
 * a > b, zero if equal. Pre-release segments are ignored for simplicity in v0.1.x.
 */
export function compareSemver(a: string, b: string): number {
  const pa = a.split("-")[0]?.split(".").map((n) => Number.parseInt(n, 10) || 0) ?? [];
  const pb = b.split("-")[0]?.split(".").map((n) => Number.parseInt(n, 10) || 0) ?? [];
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** Query the registry for the newest version on the given dist-tag. */
export async function fetchLatestVersion(tag = "latest"): Promise<string> {
  const spec = tag === "latest" ? PACKAGE_NAME : `${PACKAGE_NAME}@${tag}`;
  const { stdout } = await execFileAsync(
    "npm",
    ["view", spec, "version", "--json"],
    { env: process.env, timeout: 30_000 },
  );
  const trimmed = stdout.trim();
  // npm sometimes returns a quoted string or JSON string
  if (trimmed.startsWith('"')) {
    return JSON.parse(trimmed) as string;
  }
  return trimmed.replace(/^"|"$/g, "");
}

function runNpmGlobalInstall(tag: string): Promise<void> {
  const spec = tag === "latest" ? `${PACKAGE_NAME}@latest` : `${PACKAGE_NAME}@${tag}`;
  return new Promise((resolve, reject) => {
    const child = spawn("npm", ["install", "-g", spec], {
      stdio: "inherit",
      env: process.env,
      shell: process.platform === "win32",
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`npm install -g exited with code ${code ?? "unknown"}`));
    });
  });
}

/**
 * `codegraph update` — check npm for a newer release and optionally install it globally.
 *
 * Does not touch ~/.codegraph (config + graph are preserved). After upgrading, restart
 * any running `codegraph serve` process so it picks up the new binary.
 */
export async function runUpdateCommand(opts: UpdateCommandOptions = {}): Promise<void> {
  const tag = opts.tag ?? "latest";
  const current = PACKAGE_VERSION;

  const spinner = makeSpinner(`Checking npm for ${PACKAGE_NAME}@${tag}`).start();
  let latest: string;
  try {
    latest = await fetchLatestVersion(tag);
    spinner.succeed(`Latest on npm (@${tag}): ${kleur.cyan(latest)}`);
  } catch (err) {
    spinner.fail("Could not reach the npm registry");
    const msg = err instanceof Error ? err.message : String(err);
    console.log(kleur.dim(`  ${msg}`));
    console.log(
      kleur.yellow(
        `  Try manually: npm install -g ${PACKAGE_NAME}@${tag === "latest" ? "latest" : tag}`,
      ),
    );
    process.exitCode = 1;
    return;
  }

  console.log(kleur.dim(`  installed: ${current}`));

  const cmp = compareSemver(current, latest);
  if (cmp === 0) {
    console.log(kleur.green().bold("\n✓ You are already on the latest version."));
    return;
  }
  if (cmp > 0) {
    console.log(
      kleur.yellow(
        `\n! Installed version (${current}) is newer than npm @${tag} (${latest}). ` +
          "You may be on a local tarball or pre-release build.",
      ),
    );
    if (opts.check) return;
  } else {
    console.log(
      kleur.yellow(`\n↑ Update available: ${kleur.bold(current)} → ${kleur.bold(latest)}`),
    );
  }

  if (opts.check) {
    console.log(kleur.dim("\nRun `codegraph update` (without --check) to install."));
    return;
  }

  if (!isGlobalInstall()) {
    console.log(
      kleur.yellow(
        "\n! This looks like a local/dev install (not a global npm package).",
      ),
    );
    console.log(
      kleur.dim(
        "  Global update via npm may not replace the binary you are running.\n" +
          "  From the monorepo: pnpm -r build && cd packages/cli && pnpm pack\n" +
          "  Then: sudo npm install -g ./leanlabsinnov-codegraph-<version>.tgz",
      ),
    );
    if (!opts.yes) {
      const proceed = await confirm({
        message: "Try `npm install -g` anyway?",
        default: false,
      });
      if (!proceed) return;
    }
  }

  if (!opts.yes) {
    const install = await confirm({
      message: `Install ${PACKAGE_NAME}@${tag === "latest" ? latest : tag} globally via npm?`,
      default: true,
    });
    if (!install) {
      console.log(kleur.dim("Cancelled."));
      return;
    }
  }

  console.log();
  const installSpinner = makeSpinner(`Installing ${PACKAGE_NAME}@${tag}`).start();
  installSpinner.stop();
  try {
    await runNpmGlobalInstall(tag);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.log(kleur.red().bold(`\n✗ Update failed: ${msg}`));
    if (/EACCES|permission denied/i.test(msg)) {
      console.log(
        kleur.yellow(
          "\n  hint: retry with sudo:\n" +
            `    sudo npm install -g ${PACKAGE_NAME}@${tag === "latest" ? "latest" : tag}`,
        ),
      );
    }
    process.exitCode = 1;
    return;
  }

  console.log(
    kleur.green().bold(`\n✓ Updated. Run \`codegraph --version\` in a new shell to confirm.`),
  );
  console.log(
    kleur.dim(
      "  Restart `codegraph serve` if it is running so the MCP server uses the new build.",
    ),
  );
}
