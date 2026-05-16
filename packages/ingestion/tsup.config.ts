import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  // No DTS: ingestion is a private package; workspace symlinks cause rootDir
  // conflicts in tsc's DTS pass when following @codegraph/* transitive deps.
  dts: false,
  sourcemap: true,
  clean: true,
  target: "node20",
  external: ["web-tree-sitter", "workerpool", "ignore"],
});
