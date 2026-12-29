/**
 * Release signing configuration check (batch 17).
 * Run: vpx ./scripts/check-signing.ts [--strict]
 * Default: errors exit 1, warnings print. --strict: warnings also exit 1
 * (use in the release pipeline once certificates are provisioned).
 */
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkSigningConfig,
  formatSigningReport,
} from "../electron/core/diagnostics/signing-check";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const text = readFileSync(join(root, "electron-builder.json5"), "utf8");
// JSON5 object literal is valid YAML flow mapping for this config; parse
// it as data, never evaluate it.
const config: unknown = parse(text.replace(/^\s*\/\/.*$/gm, ""));
const report = checkSigningConfig(config, process.env);
console.log(formatSigningReport(report));
const strict = process.argv.includes("--strict");
const failed =
  !report.releasable || (strict && report.findings.some((finding) => finding.level === "warn"));
process.exit(failed ? 1 : 0);
