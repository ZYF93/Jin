#!/usr/bin/env node
/** D23 guard: dist:win must not package without the compiled helper. */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// Must match electron-builder.json5 extraResources.from exactly: a helper
// in build/ (not build/Release/) passes no packaging step and must not
// satisfy this guard (audit H6).
const candidates = [
  join(root, "native/windows-sandbox-helper/build/Release/jin-sandbox-helper.exe"),
];
const found = candidates.find((path) => existsSync(path));
if (!found) {
  console.error(
    "jin-sandbox-helper.exe not built. Build it on Windows first (native/windows-sandbox-helper/README.md); packaging without it would silently ship no Windows sandbox. NOT verified on real Windows yet.",
  );
  process.exit(1);
}
console.log(`windows sandbox helper present: ${found} (real-Windows verification still pending)`);
