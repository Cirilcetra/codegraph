import { defineConfig } from "tsup";

/**
 * Bundle the CLI as a single shippable artifact.
 *
 * `noExternal` inlines every `@codegraph/*` workspace package into `dist/bin.js` so the
 * published npm tarball contains all internal logic and only depends on third-party
 * runtime packages (kuzu, ai-sdk providers, MCP SDK, etc.) listed in `dependencies`.
 *
 * Native modules (kuzu, web-tree-sitter) and assets shipped via package directories
 * (`tree-sitter-wasms`) MUST stay external so npm resolves them at install time.
 */
export default defineConfig({
  entry: ["src/index.ts", "src/bin.ts"],
  format: ["esm"],
  // No DTS: cli is a binary, not a library; downstream consumers go through `bin`, not
  // imports.
  dts: false,
  sourcemap: true,
  clean: true,
  target: "node20",
  noExternal: [
    "@codegraph/shared",
    "@codegraph/graph-db",
    "@codegraph/llm-router",
    "@codegraph/ingestion",
    "@codegraph/mcp-server",
    "@codegraph/slm-orchestrator",
  ],
  // graphology is an optional runtime dep used only when enableFeatureClustering=true
  external: ["graphology", "graphology-communities-louvain"],
});
