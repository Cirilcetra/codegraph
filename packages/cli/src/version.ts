import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

/** Published npm package name (also used by `codegraph update`). */
export const PACKAGE_NAME = "@leanlabsinnov/codegraph";

interface PackageJson {
  name: string;
  version: string;
}

/**
 * Read version metadata from the installed package's package.json. Works for the
 * published layout (`dist/bin.js` + `../package.json`) after `tsup` bundles the CLI.
 */
function readPackageJson(): PackageJson {
  const pkgPath = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
  return require(pkgPath) as PackageJson;
}

const pkg = readPackageJson();

export const PACKAGE_VERSION = pkg.version;

/** True when the running binary lives under a global `node_modules/@leanlabsinnov/codegraph`. */
export function isGlobalInstall(): boolean {
  try {
    const dir = dirname(fileURLToPath(import.meta.url));
    return dir.includes("node_modules") && dir.includes("@leanlabsinnov");
  } catch {
    return false;
  }
}
