import boxen from "boxen";
import Table from "cli-table3";
import kleur from "kleur";
import ora, { type Ora } from "ora";

/**
 * Shared terminal-UI helpers used by every CLI command. Keeping them in one place means
 * the look-and-feel stays consistent and tests can replace them with no-ops if needed.
 */

/** ASCII wordmark printed by the banner box. Roman font, stripped of trailing whitespace. */
const ASCII_LOGO = `   ___          _        ___                 _
  / __\\___   __| | ___  / _ \\_ __ __ _ _ __ | |__
 / /  / _ \\ / _\` |/ _ \\/ /_\\/ '__/ _\` | '_ \\| '_ \\
/ /__| (_) | (_| |  __/ /_\\\\| | | (_| | |_) | | | |
\\____/\\___/ \\__,_|\\___\\____/|_|  \\__,_| .__/|_| |_|
                                      |_|`;

const TAGLINE = "Live, queryable knowledge graph for your codebase.";

/** First-run / --help banner. Quiet in non-TTY contexts so it doesn't pollute pipes. */
export function printBanner(): void {
  if (!process.stdout.isTTY) return;
  const body = `${kleur.cyan(ASCII_LOGO)}\n\n${kleur.dim(TAGLINE)}`;
  process.stdout.write(
    `${boxen(body, {
      padding: { top: 0, bottom: 0, left: 2, right: 2 },
      margin: { top: 0, bottom: 1, left: 0, right: 0 },
      borderStyle: "round",
      borderColor: "cyan",
      title: kleur.bold("codegraph"),
      titleAlignment: "left",
    })}\n`,
  );
}

/**
 * Create an `ora` spinner that disables itself when not on a TTY (so CI logs stay clean)
 * and renders consistent prefix-text formatting.
 */
export function makeSpinner(text: string): Ora {
  return ora({
    text,
    color: "cyan",
    spinner: "dots",
    isEnabled: process.stdout.isTTY === true,
  });
}

/**
 * Minimal text-mode progress bar. Re-renders in place on the same line; falls back to a
 * dim per-step line in non-TTY contexts (CI logs).
 */
export class ProgressBar {
  private lastRender = 0;
  private completed = false;
  private readonly width: number;
  constructor(
    private readonly label: string,
    private readonly total: number,
    width = 28,
  ) {
    this.width = width;
  }

  update(current: number): void {
    if (this.total <= 0 || this.completed) return;
    if (process.stdout.isTTY !== true) {
      // Non-TTY: print every 25th step so logs stay short but show progress.
      if (current === this.total || current - this.lastRender >= 25) {
        process.stdout.write(`${kleur.dim(`${this.label}: ${current}/${this.total}`)}\n`);
        this.lastRender = current;
      }
      if (current >= this.total) this.completed = true;
      return;
    }
    const ratio = Math.min(1, current / this.total);
    const filled = Math.round(ratio * this.width);
    const bar = `${"█".repeat(filled)}${"░".repeat(this.width - filled)}`;
    const pct = `${(ratio * 100).toFixed(0).padStart(3)}%`;
    process.stdout.write(
      `\r${kleur.cyan(this.label.padEnd(10))} ${kleur.cyan(bar)} ${pct}  ${current}/${this.total}`,
    );
    if (current >= this.total) {
      process.stdout.write("\n");
      this.completed = true;
    }
  }

  done(): void {
    this.update(this.total);
  }
}

/** Render the `codegraph status` output as two compact tables plus a coverage line. */
export function renderStatusTables(
  repoId: string,
  stats: { nodes: Record<string, number>; edges: Record<string, number>; embeddingCoverage: number },
): string {
  const nodeTable = new Table({
    head: [kleur.bold("Node kind"), kleur.bold("Count")],
    colAligns: ["left", "right"],
    style: { head: [], border: ["grey"] },
  });
  for (const [kind, count] of Object.entries(stats.nodes)) {
    nodeTable.push([kind, count]);
  }
  const edgeTable = new Table({
    head: [kleur.bold("Edge kind"), kleur.bold("Count")],
    colAligns: ["left", "right"],
    style: { head: [], border: ["grey"] },
  });
  for (const [kind, count] of Object.entries(stats.edges)) {
    edgeTable.push([kind, count]);
  }
  const coverage = `${kleur.bold("Embedding coverage:")} ${kleur.cyan(
    `${(stats.embeddingCoverage * 100).toFixed(1)}%`,
  )}`;
  return [kleur.bold(`Status for ${repoId}`), "", nodeTable.toString(), edgeTable.toString(), coverage].join("\n");
}

/** Render a pretty error block. Used by the top-level bin.ts catch. */
export function renderError(err: unknown, opts: { verbose: boolean } = { verbose: false }): string {
  const message = err instanceof Error ? err.message : String(err);
  const hint = friendlyHint(message);
  const lines = [kleur.red().bold("✗ codegraph hit an error"), "", kleur.red(message)];
  if (hint) {
    lines.push("", kleur.yellow("hint: "), kleur.yellow(hint));
  }
  if (opts.verbose && err instanceof Error && err.stack) {
    lines.push("", kleur.dim(err.stack));
  } else if (err instanceof Error) {
    lines.push("", kleur.dim("(re-run with --verbose for a full stack trace)"));
  }
  return boxen(lines.join("\n"), {
    padding: 1,
    borderColor: "red",
    borderStyle: "round",
  });
}

/**
 * Map common error messages to specific, actionable hints. Keeps support load down by
 * answering the most common Slack pings inline.
 */
function friendlyHint(message: string): string | null {
  if (/OPENAI_API_KEY/i.test(message) || /api key/i.test(message)) {
    return "Set OPENAI_API_KEY in your shell (or switch to local-ollama with `codegraph config llm set local-ollama`).";
  }
  if (/ANTHROPIC_API_KEY/i.test(message)) {
    return "Set ANTHROPIC_API_KEY, or switch presets via `codegraph config llm set <preset>`.";
  }
  if (/GOOGLE_GENERATIVE_AI_API_KEY/i.test(message)) {
    return "Set GOOGLE_GENERATIVE_AI_API_KEY, or switch presets via `codegraph config llm set <preset>`.";
  }
  if (/ECONNREFUSED/.test(message) && /11434/.test(message)) {
    return "Ollama isn't running on :11434. Start it with `ollama serve`, or switch to a hosted provider.";
  }
  if (/EACCES|permission denied/i.test(message)) {
    return "Codegraph stores data in ~/.codegraph. Check that the directory is writable.";
  }
  if (/database is locked/i.test(message) || /Lock file/i.test(message)) {
    return "Another `codegraph` process holds the Kuzu DB. Stop it (or remove ~/.codegraph/graph/.lock) before retrying.";
  }
  if (/Unknown preset/i.test(message)) {
    return "Run `codegraph config llm set` with no args for an interactive prompt.";
  }
  return null;
}

/** Highlighted success banner for the serve command. */
export function renderServeBanner(url: string, tokenHint: string, viewerUrl?: string): string {
  const lines = [
    `${kleur.green("✓")} codegraph mcp listening on ${kleur.cyan(url)}`,
  ];
  if (viewerUrl) {
    lines.push(`${kleur.green("✓")} graph viewer on          ${kleur.cyan(viewerUrl)}`);
  }
  lines.push("", kleur.dim(tokenHint), kleur.dim("Ctrl-C to stop."));
  return boxen(lines.join("\n"), {
    padding: { top: 0, bottom: 0, left: 2, right: 2 },
    margin: { top: 1, bottom: 1, left: 0, right: 0 },
    borderColor: "green",
    borderStyle: "round",
  });
}
