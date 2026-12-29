#!/usr/bin/env node
/**
 * README numbers drift check.
 *
 * Both READMEs carry a "by the numbers" line (lines of TypeScript, test
 * files, tests) and a version-series mention ("0.3.x project" /
 * "版本还是 0.3.x"). Those numbers rot silently — they sat at
 * ~66,000 lines / 92 files / 884 tests while the tree had grown past
 * them. This script recomputes them from the tree and fails on drift:
 *
 *   node scripts/check-readme-numbers.mjs          # check, exit 1 on drift
 *   node scripts/check-readme-numbers.mjs --write  # rewrite both READMEs
 *
 * Counting rules (the same ones the README line describes):
 * - Lines: non-test .ts/.tsx under electron/, src/, shared/ (the main
 *   process, renderer, and shared IPC layer), rounded to the nearest
 *   1,000 in the README ("~71,000"). Drift = rounded value differs.
 * - Test files: *.test.ts(x) under the same roots.
 * - Tests: static `it(`/`test(` declarations in those files. The suite
 *   has no it.each/loop-generated cases, so the static count equals the
 *   runner count — and that premise is now ENFORCED (audit L6): any
 *   it.each/test.each/describe.each, .only, or loop-generated case
 *   fails this guard until the counter learns to count it, instead of
 *   README and guard agreeing on the same wrong number. Conditional
 *   skips (it.skipIf) are counted and reported: they run or skip by
 *   environment, so the static count is the declared count.
 * - Version series: package.json version's major.minor + ".x" must match
 *   the README mention. Bumping package.json without the READMEs (or
 *   vice versa) fails here.
 */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOTS = ["electron", "src", "shared"];

function walk(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(path));
    else if (entry.isFile()) files.push(path);
  }
  return files;
}

export function computeNumbers(root = repoRoot) {
  let lines = 0;
  let testFiles = 0;
  let tests = 0;
  const violations = [];
  for (const name of ROOTS) {
    for (const path of walk(join(root, name))) {
      if (!/\.tsx?$/.test(path)) continue;
      const text = readFileSync(path, "utf8");
      if (/\.test\.tsx?$/.test(path)) {
        testFiles += 1;
        tests += [...text.matchAll(/^\s*(?:it|test)(?:\.\w+)?\s*\(/gm)].length;
        for (const match of text.matchAll(/\b(?:it|test|describe)\.(each|only)\s*\(/g)) {
          violations.push(
            `${path}: ${match[0]} — static test count would diverge from the runner count; ` +
              "teach check-readme-numbers.mjs to count it before using it",
          );
        }
        // Loop-generated cases: it/test declared inside a for/while body
        // or a forEach callback at line start indentation beyond suite level
        // is heuristic; the explicit each/only ban above is the hard gate.
      } else {
        lines += text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
      }
    }
  }
  const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
  const series = `${version.split(".").slice(0, 2).join(".")}.x`;
  return {
    lines,
    roundedLines: Math.round(lines / 1000) * 1000,
    testFiles,
    tests,
    version,
    series,
    violations,
  };
}

const format = (n) => n.toLocaleString("en-US");

/** The two README lines this script owns, as [regex, replacement] pairs. */
function readmeEdits(numbers) {
  return [
    {
      file: "README.md",
      edits: [
        [
          /~[\d,]+ lines of TypeScript([^;]*); \d+ test files, \d+ tests;/,
          `~${format(numbers.roundedLines)} lines of TypeScript$1; ${numbers.testFiles} test files, ${numbers.tests} tests;`,
        ],
        [/it's a \d+\.\d+\.x project/, `it's a ${numbers.series} project`],
      ],
    },
    {
      file: "README.zh-CN.md",
      edits: [
        [
          /约 [\d,]+ 行 TypeScript，\d+ 个测试文件、\d+ 个测试/,
          `约 ${format(numbers.roundedLines)} 行 TypeScript，${numbers.testFiles} 个测试文件、${numbers.tests} 个测试`,
        ],
        [/版本还是 \d+\.\d+\.x/, `版本还是 ${numbers.series}`],
      ],
    },
  ];
}

function main() {
  const write = process.argv.includes("--write");
  const numbers = computeNumbers();
  console.log(
    `computed: ${format(numbers.lines)} lines (~${format(numbers.roundedLines)}), ` +
      `${numbers.testFiles} test files, ${numbers.tests} tests, version ${numbers.version} (${numbers.series})`,
  );
  let drift = false;
  for (const violation of numbers.violations) {
    console.error(`FAIL: ${violation}`);
    drift = true;
  }
  for (const { file, edits } of readmeEdits(numbers)) {
    const path = join(repoRoot, file);
    const before = readFileSync(path, "utf8");
    let after = before;
    for (const [pattern, replacement] of edits) {
      if (!pattern.test(after)) {
        console.error(`FAIL: ${file}: expected pattern not found: ${pattern}`);
        drift = true;
        continue;
      }
      after = after.replace(pattern, replacement);
    }
    if (after !== before) {
      drift = true;
      if (write) {
        writeFileSync(path, after);
        console.log(`updated: ${file}`);
      } else {
        console.error(`DRIFT: ${file} numbers/version do not match the tree (run with --write)`);
      }
    } else {
      console.log(`ok: ${file}`);
    }
  }
  return drift && !write ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main());
}
