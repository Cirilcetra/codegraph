import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const dirname = path.dirname(fileURLToPath(import.meta.url));

const pkg = (name: string) => path.join(dirname, "packages", name, "src", "index.ts");

export default defineConfig({
  test: {
    environment: "node",
    include: ["packages/**/tests/**/*.test.ts", "packages/**/__tests__/**/*.test.ts"],
    pool: "forks",
    testTimeout: 30_000,
  },
  benchmark: {
    include: ["packages/**/bench/**/*.bench.ts"],
  },
  resolve: {
    // Vitest doesn't run `tsup build` between edits; alias workspace packages
    // straight to their source entry points so the tests reflect what you
    // actually wrote.
    alias: {
      "@codegraph/shared": pkg("shared"),
      "@codegraph/graph-db": pkg("graph-db"),
      "@codegraph/llm-router": pkg("llm-router"),
      "@codegraph/ingestion": pkg("ingestion"),
    },
  },
});
