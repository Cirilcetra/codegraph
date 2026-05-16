import { password, select } from "@inquirer/prompts";
import { createLlmRouter, namespaceLabel } from "@codegraph/llm-router";
import { LLM_PRESETS } from "@codegraph/shared";
import kleur from "kleur";
import { configPath, loadConfig, saveConfig } from "../config-store.js";
import { makeSpinner } from "../ui.js";

export async function runConfigShow(): Promise<void> {
  const config = await loadConfig();
  console.log(kleur.dim(`config file: ${configPath()}`));
  console.log(JSON.stringify(config, null, 2));
}

/**
 * If called with a preset arg, applies it non-interactively. Otherwise launches an
 * interactive picker (preset + optional API key) - this is the path the first-run
 * onboarding takes.
 */
export async function runConfigLlmSet(presetArg?: string): Promise<void> {
  const presetKeys = Object.keys(LLM_PRESETS);
  let preset = presetArg;
  if (!preset) {
    preset = await select({
      message: "Which LLM preset?",
      choices: presetKeys.map((id) => ({
        name: id,
        value: id,
        description: describePreset(id),
      })),
    });
  }
  const lookup = LLM_PRESETS[preset];
  if (!lookup) {
    throw new Error(`Unknown preset "${preset}". Available: ${presetKeys.join(", ")}`);
  }
  const config = await loadConfig();
  config.llm = { ...config.llm, ...lookup };
  await saveConfig(config);
  console.log(kleur.green(`✓ saved preset "${preset}" to ${configPath()}`));
  console.log(kleur.dim(`embedding namespace: ${namespaceLabel(config.llm)}`));

  if (!presetArg) {
    await maybePromptForApiKey(preset);
  }
}

/**
 * Best-effort prompt for the API key the chosen preset needs. We persist it via a stdout
 * hint rather than writing it to disk - shell history / env vars are still the right place
 * for secrets.
 */
async function maybePromptForApiKey(preset: string): Promise<void> {
  const envVar = apiKeyEnvVarFor(preset);
  if (!envVar) return;
  if (process.env[envVar]) {
    console.log(kleur.dim(`✓ ${envVar} already set in environment`));
    return;
  }
  const provideNow = await select({
    message: `${envVar} is not set. Provide it now?`,
    choices: [
      { name: "Yes (paste; I'll print the export line)", value: "yes" },
      { name: "No, I'll set it later", value: "no" },
    ],
  });
  if (provideNow !== "yes") {
    console.log(
      kleur.yellow(`! Set ${envVar} in your shell before running \`codegraph index\``),
    );
    return;
  }
  const value = await password({ message: `${envVar} value (input hidden)`, mask: "*" });
  if (!value) return;
  console.log(kleur.dim("Add this to your ~/.zshrc or ~/.bashrc:"));
  console.log(kleur.cyan(`  export ${envVar}=${value}`));
}

function apiKeyEnvVarFor(preset: string): string | null {
  if (preset === "byo-openai" || preset === "managed-stub") return "OPENAI_API_KEY";
  if (preset === "byo-anthropic") return "ANTHROPIC_API_KEY";
  if (preset === "byo-google") return "GOOGLE_GENERATIVE_AI_API_KEY";
  return null;
}

function describePreset(id: string): string {
  switch (id) {
    case "managed-stub":
      return "Phase-2 placeholder - same as BYO OpenAI";
    case "byo-openai":
      return "Your own OpenAI key (gpt-4o-mini + text-embedding-3-small)";
    case "byo-anthropic":
      return "Anthropic for gen, OpenAI for embeddings";
    case "byo-google":
      return "Gemini for gen + Google embeddings";
    case "local-ollama":
      return "Fully local via Ollama (qwen2.5-coder + nomic-embed-text)";
    default:
      return "";
  }
}

export async function runConfigLlmTest(): Promise<void> {
  const config = await loadConfig();
  console.log(kleur.dim("testing llm config:"));
  console.log(kleur.dim(`  mode      ${config.llm.mode}`));
  console.log(
    kleur.dim(`  generate  ${config.llm.generation.provider}:${config.llm.generation.model}`),
  );
  console.log(
    kleur.dim(`  embed     ${config.llm.embeddings.provider}:${config.llm.embeddings.model}`),
  );
  const spinner = makeSpinner("Calling provider").start();
  try {
    const router = await createLlmRouter({ config: config.llm });
    const result = await router.selfTest();
    spinner.succeed("LLM provider reachable");
    console.log(`  embed dims:        ${result.embedDims}`);
    console.log(`  embed latency:     ${result.embedLatencyMs}ms`);
    console.log(`  generate latency:  ${result.generateLatencyMs}ms`);
    console.log(`  namespace:         ${namespaceLabel(config.llm)}`);
  } catch (err) {
    spinner.fail("LLM provider unreachable");
    throw err;
  }
}
