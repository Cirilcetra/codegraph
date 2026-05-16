import kleur from "kleur";
import { SemanticCache } from "@codegraph/mcp-server";

export async function runCacheStats(): Promise<void> {
  const sc = SemanticCache.forDefaultPath();
  const stats = await sc.stats();
  console.log(kleur.bold("Semantic answer cache"));
  console.log(kleur.dim(`  file:    ${stats.filePath}`));
  console.log(`  entries: ${kleur.cyan(String(stats.entries))}`);
  console.log(
    `  oldest:  ${stats.entries === 0 ? kleur.dim("empty") : kleur.dim(stats.oldestEntryAge + " ago")}`,
  );
}

export async function runCacheClear(): Promise<void> {
  const sc = SemanticCache.forDefaultPath();
  await sc.clear();
  console.log(kleur.green("✓ Semantic answer cache cleared."));
}
