import { defineConfig } from "tsup";

export default defineConfig([
  {
    entry: ["src/index.ts", "src/tools/index.ts"],
    format: ["esm"],
    // DTS only for the public library entry; workspace symlinks cause rootDir
    // conflicts in tsc's DTS pass when following @codegraph/* transitive deps.
    dts: { entry: "src/index.ts" },
    sourcemap: true,
    clean: true,
    target: "node20",
    splitting: false,
    shims: false,
  },
  {
    entry: { cli: "src/cli.ts" },
    format: ["esm"],
    dts: false,
    sourcemap: true,
    clean: false,
    target: "node20",
    splitting: false,
    shims: false,
    banner: { js: "#!/usr/bin/env node" },
  },
]);
