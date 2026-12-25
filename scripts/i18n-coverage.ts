/**
 * i18n coverage report (E批 13): orphan keys, dynamic-prefix keys and
 * en/zh parity for shared/i18n.ts.
 *
 *   pnpm i18n:coverage           human report, always exits 0
 *   pnpm i18n:coverage --check   exit 1 on orphans or en/zh mismatch
 *   pnpm i18n:coverage --json    machine-readable report
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { analyzeI18nCoverage, parseDictionaryKeys } from "../shared/i18n-coverage";

const root = process.cwd();
const dictionaryPath = join(root, "shared", "i18n.ts");
const { en, zh } = parseDictionaryKeys(readFileSync(dictionaryPath, "utf8"));

const sources: string[] = [];
for (const dir of ["src", "electron", "shared", "scripts"]) {
  for (const entry of readdirSync(join(root, dir), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.(ts|tsx)$/.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    if (path === dictionaryPath) continue;
    sources.push(readFileSync(path, "utf8"));
  }
}

const report = analyzeI18nCoverage(en, sources);
const zhSet = new Set(zh);
const enSet = new Set(en);
const missingZh = en.filter((key) => !zhSet.has(key));
const extraZh = zh.filter((key) => !enSet.has(key));
const duplicates = en.filter((key, index) => en.indexOf(key) !== index);

if (process.argv.includes("--json")) {
  console.log(
    JSON.stringify(
      {
        total: report.total,
        literal: report.literal.length,
        dynamicPrefixes: report.dynamicPrefixes,
        dynamic: report.dynamic,
        orphans: report.orphans,
        coverage: report.coverage,
        missingZh,
        extraZh,
        duplicates,
      },
      null,
      2,
    ),
  );
} else {
  console.log(
    `i18n keys: ${report.total} (en) / ${zh.length} (zh), ` +
      `referenced ${report.literal.length} literal + ${report.dynamic.length} dynamic ` +
      `(${report.dynamicPrefixes.join(", ") || "no prefixes"}), ` +
      `coverage ${(report.coverage * 100).toFixed(1)}%`,
  );
  if (report.dynamic.length > 0) {
    console.log(`dynamic-only keys (${report.dynamic.length}): ${report.dynamic.join(", ")}`);
  }
  if (report.orphans.length > 0) {
    console.log(`orphan keys (${report.orphans.length}):`);
    for (const key of report.orphans) console.log(`  ${key}`);
  }
  if (missingZh.length > 0)
    console.log(`missing zh (${missingZh.length}): ${missingZh.join(", ")}`);
  if (extraZh.length > 0) console.log(`extra zh (${extraZh.length}): ${extraZh.join(", ")}`);
  if (duplicates.length > 0)
    console.log(`duplicate en keys: ${[...new Set(duplicates)].join(", ")}`);
  if (
    report.orphans.length === 0 &&
    missingZh.length === 0 &&
    extraZh.length === 0 &&
    duplicates.length === 0
  ) {
    console.log("no orphans, en/zh in parity");
  }
}

if (
  process.argv.includes("--check") &&
  (report.orphans.length > 0 || missingZh.length > 0 || extraZh.length > 0 || duplicates.length > 0)
) {
  process.exit(1);
}
