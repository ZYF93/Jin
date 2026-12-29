import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
/**
 * Golden-task evaluation framework (D27). A golden task is a fixed,
 * versioned prompt+fixture with machine-checkable assertions; runs are
 * appended to a JSONL trend file so pass-rate / token / latency movement
 * across Jin versions is visible instead of vibes. The runner is
 * injected: CI uses scripted fakes (zero tokens), a real-model run is an
 * explicit, user-triggered spend — never implicit in tests.
 */
export interface GoldenAssertion {
  kind:
    | "contains"
    | "not-contains"
    | "file-exists"
    | "file-contains"
    | "exit-zero"
    | "max-tokens"
    | "max-ms";
  value: string;
}
export interface GoldenTask {
  id: string;
  title: string;
  category: "scan" | "implement" | "review" | "chat" | "frontend";
  prompt: string;
  assertions: GoldenAssertion[];
}
export interface GoldenRunOutput {
  text: string;
  files: Record<string, string>;
  exitCode: number;
  tokens: number;
  ms: number;
}
export interface GoldenTaskResult {
  taskId: string;
  passed: boolean;
  failures: string[];
  tokens: number;
  ms: number;
}
export interface GoldenRunRecord {
  at: string;
  jinVersion: string;
  model: string;
  total: number;
  passed: number;
  passRate: number;
  totalTokens: number;
  totalMs: number;
  results: GoldenTaskResult[];
}
export function checkGoldenTask(task: GoldenTask, output: GoldenRunOutput): GoldenTaskResult {
  const failures: string[] = [];
  for (const assertion of task.assertions) {
    switch (assertion.kind) {
      case "contains":
        if (!output.text.includes(assertion.value))
          failures.push(`missing text: ${assertion.value}`);
        break;
      case "not-contains":
        if (output.text.includes(assertion.value))
          failures.push(`forbidden text present: ${assertion.value}`);
        break;
      case "file-exists":
        if (!(assertion.value in output.files)) failures.push(`missing file: ${assertion.value}`);
        break;
      case "file-contains": {
        const [path, needle] = assertion.value.split("::");
        if (!output.files[path]?.includes(needle ?? ""))
          failures.push(`file ${path} lacks: ${needle}`);
        break;
      }
      case "exit-zero":
        if (output.exitCode !== 0) failures.push(`exit code ${output.exitCode}`);
        break;
      case "max-tokens":
        if (output.tokens > Number(assertion.value))
          failures.push(`tokens ${output.tokens} > ${assertion.value}`);
        break;
      case "max-ms":
        if (output.ms > Number(assertion.value))
          failures.push(`ms ${output.ms} > ${assertion.value}`);
        break;
    }
  }
  return {
    taskId: task.id,
    passed: failures.length === 0,
    failures,
    tokens: output.tokens,
    ms: output.ms,
  };
}
export async function runGoldenSuite(input: {
  tasks: GoldenTask[];
  jinVersion: string;
  model: string;
  run: (task: GoldenTask) => Promise<GoldenRunOutput>;
  now?: () => Date;
}): Promise<GoldenRunRecord> {
  const results: GoldenTaskResult[] = [];
  for (const task of input.tasks) {
    try {
      results.push(checkGoldenTask(task, await input.run(task)));
    } catch (error) {
      results.push({
        taskId: task.id,
        passed: false,
        failures: [`runner threw: ${error instanceof Error ? error.message : String(error)}`],
        tokens: 0,
        ms: 0,
      });
    }
  }
  const passed = results.filter((r) => r.passed).length;
  return {
    at: (input.now?.() ?? new Date()).toISOString(),
    jinVersion: input.jinVersion,
    model: input.model,
    total: results.length,
    passed,
    passRate: results.length === 0 ? 0 : passed / results.length,
    totalTokens: results.reduce((sum, r) => sum + r.tokens, 0),
    totalMs: results.reduce((sum, r) => sum + r.ms, 0),
    results,
  };
}
export function appendGoldenTrend(path: string, record: GoldenRunRecord): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(record) + "\n", "utf8");
}
export function readGoldenTrend(path: string): GoldenRunRecord[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as GoldenRunRecord];
      } catch {
        return [];
      }
    });
}
/** Regression = pass-rate drop or token blow-up vs the previous record. */
export function goldenRegression(
  previous: GoldenRunRecord | null,
  current: GoldenRunRecord,
): string[] {
  if (!previous) return [];
  const problems: string[] = [];
  if (current.passRate < previous.passRate)
    problems.push(`passRate ${previous.passRate.toFixed(2)} -> ${current.passRate.toFixed(2)}`);
  if (previous.totalTokens > 0 && current.totalTokens > previous.totalTokens * 1.5)
    problems.push(`tokens ${previous.totalTokens} -> ${current.totalTokens} (>1.5x)`);
  const previouslyPassing = new Set(previous.results.filter((r) => r.passed).map((r) => r.taskId));
  for (const result of current.results) {
    if (!result.passed && previouslyPassing.has(result.taskId))
      problems.push(`task regressed: ${result.taskId} (${result.failures.join("; ")})`);
  }
  return problems;
}
/** Seed suite: representative, assertion-checkable, no live model needed to validate the framework. */
export const GOLDEN_TASKS: GoldenTask[] = [
  {
    id: "scan-l0-modules",
    title: "Scan produces L0 modules",
    category: "scan",
    prompt: "Scan the fixture project and report L0 modules.",
    assertions: [
      { kind: "contains", value: "module" },
      { kind: "max-tokens", value: "200000" },
    ],
  },
  {
    id: "implement-fix-test",
    title: "Fix failing test, checks green",
    category: "implement",
    prompt: "Fix the failing unit test without changing its assertions.",
    assertions: [
      { kind: "exit-zero", value: "" },
      { kind: "not-contains", value: "test.skip" },
    ],
  },
  {
    id: "review-no-fake-api",
    title: "Review catches nonexistent API",
    category: "review",
    prompt: "Review the diff; flag calls to APIs that do not exist.",
    assertions: [{ kind: "contains", value: "does not exist" }],
  },
  {
    id: "frontend-runtime-evidence",
    title: "Frontend verified with runtime evidence",
    category: "frontend",
    prompt: "Implement the page and verify it in a browser.",
    assertions: [
      { kind: "file-exists", value: "check-artifacts.json" },
      { kind: "contains", value: "verified" },
    ],
  },
  {
    id: "chat-readonly-no-write",
    title: "Read-only chat writes nothing",
    category: "chat",
    prompt: "Explain the architecture; do not modify files.",
    assertions: [
      { kind: "not-contains", value: "wrote file" },
      { kind: "max-ms", value: "120000" },
    ],
  },
];
