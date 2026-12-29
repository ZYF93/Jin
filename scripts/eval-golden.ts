/**
 * Golden-task evaluation entry (audit H8: was zero production callers).
 *
 *   pnpm eval:golden -- --fake
 *     Scripted fake runner (zero tokens). Proves the framework wiring
 *     only — output is labelled FAKE and is NOT model evidence.
 *   pnpm eval:golden -- --results <outputs.json> [--model <label>]
 *     Score recorded real-run outputs: a JSON object mapping task id ->
 *     { text, files, exitCode, tokens, ms }. Appends to the trend file
 *     (default .jin-cache/golden-trend.jsonl, override --trend <path>)
 *     and exits 1 on any failed task or regression vs the previous
 *     record. Producing outputs.json is the explicit, user-triggered
 *     real-model spend; this script itself never calls a model.
 *   pnpm eval:golden -- --list
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  GOLDEN_TASKS,
  appendGoldenTrend,
  goldenRegression,
  readGoldenTrend,
  runGoldenSuite,
  type GoldenRunOutput,
} from "../electron/core/eval/golden";

const args = process.argv.slice(2);
const value = (flag: string): string | undefined => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};

if (args.includes("--list")) {
  for (const task of GOLDEN_TASKS) console.log(`${task.id}\t${task.category}\t${task.title}`);
  process.exit(0);
}

const version = (
  JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as { version: string }
).version;
const trendPath = value("--trend") ?? join(process.cwd(), ".jin-cache", "golden-trend.jsonl");

let model: string;
let run: (taskId: string) => Promise<GoldenRunOutput>;
let recordTrend = false;

if (args.includes("--fake")) {
  model = "fake-scripted (NOT model evidence)";
  run = async () => ({
    text: "module verified; API does not exist",
    files: { "check-artifacts.json": "{}" },
    exitCode: 0,
    tokens: 100,
    ms: 10,
  });
  recordTrend = args.includes("--trend");
} else if (value("--results")) {
  const path = value("--results")!;
  const outputs = JSON.parse(readFileSync(path, "utf8")) as Record<string, GoldenRunOutput>;
  model = value("--model") ?? "recorded (label with --model)";
  run = async (taskId) => {
    const output = outputs[taskId];
    if (!output) throw new Error(`no recorded output for task ${taskId} in ${path}`);
    return output;
  };
  recordTrend = true;
} else {
  console.error(
    "usage: eval-golden --fake | --results <outputs.json> [--model <label>] [--trend <path>] | --list",
  );
  process.exit(2);
}

const trendBefore = readGoldenTrend(trendPath);
const previous = trendBefore[trendBefore.length - 1] ?? null;
const record = await runGoldenSuite({
  tasks: GOLDEN_TASKS,
  jinVersion: version,
  model,
  run: (task) => run(task.id),
});
for (const result of record.results) {
  console.log(
    `${result.passed ? "PASS" : "FAIL"} ${result.taskId}` +
      (result.failures.length ? `: ${result.failures.join("; ")}` : ""),
  );
}
console.log(
  `golden: ${record.passed}/${record.total} passed (passRate ${record.passRate.toFixed(2)}), ` +
    `${record.totalTokens} tokens, ${record.totalMs}ms, model=${model}, jin=${version}`,
);
const regressions = recordTrend ? goldenRegression(previous, record) : [];
if (recordTrend) {
  appendGoldenTrend(trendPath, record);
  console.log(`trend appended: ${trendPath}`);
}
if (regressions.length > 0) {
  console.error(
    `golden regression vs previous record:\n${regressions.map((r) => `  - ${r}`).join("\n")}`,
  );
}
process.exit(record.passed === record.total && regressions.length === 0 ? 0 : 1);
