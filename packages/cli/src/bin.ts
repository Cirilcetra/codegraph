#!/usr/bin/env node
import { CommanderError } from "commander";
import { loadDotEnv } from "./env-loader.js";
import { buildProgram } from "./program.js";
import { renderError } from "./ui.js";

await loadDotEnv();

const program = buildProgram();

program.parseAsync(process.argv).catch((err) => {
  // Commander's own usage errors print themselves; don't double-render them in a box.
  if (err instanceof CommanderError) {
    process.exit(err.exitCode);
  }
  // Inquirer raises this when the user hits Ctrl-C inside a prompt. Treat as a clean exit.
  if (err instanceof Error && err.name === "ExitPromptError") {
    process.stderr.write("\nCancelled.\n");
    process.exit(130);
  }
  const verbose = process.env.CODEGRAPH_VERBOSE === "1";
  process.stderr.write(`${renderError(err, { verbose })}\n`);
  process.exit(1);
});
