import type { ProviderConfig } from "../agent/provider";
import {
  estimateArchitectureDesign,
  runArchitectureDesignAgent,
  type ArchitectureDesignResult,
} from "./arch-agent";
import type { ScanResult } from "./scanner";

/**
 * Scan re-verification harness: replay recorded model answers through
 * `runArchitectureDesignAgent` with zero live model calls, and assert
 * the invariants a real scan must keep — L0 gate behaviour, downstream
 * call discipline, and token accounting against the budget.
 *
 * Why replay instead of only unit stubs: the expensive scan failures
 * (L0 never yielding, retries re-burning tokens, downstream rounds
 * running past a blocked L0, empty projects calling the model) are
 * whole-pipeline properties. A fixture pins files + per-round answers +
 * per-answer token usage; the harness feeds answers by round (detected
 * from the system prompt, like the arch-agent tests), emits the recorded
 * usage through `onUsage`, and then checks:
 * - applied/complete verdicts match the scenario expectation;
 * - modelCalls and tokensUsed stay within the scenario caps, and
 *   tokensUsed equals exactly the sum of replayed usage (accounting
 *   cannot silently drop or double-count a round);
 * - downstream (L1/facet) call count matches — 0 when L0 blocks;
 * - expected L0 modules exist and pending files match (resume state).
 * Violations are returned as strings so a script or test can report all
 * of them at once instead of failing on the first.
 */

export type ReplayRound = "l0" | "l1" | "facets" | "unknown";

export interface ReplayFile {
  path: string;
  language?: string;
  kind?: string;
  exports?: string[];
  members?: Array<{ name: string; kind: string; line?: number }>;
  imports?: string[];
}

export interface ReplayAnswer {
  round: Exclude<ReplayRound, "unknown">;
  reply: Record<string, unknown>;
  usage: { promptTokens: number; completionTokens: number };
  /** Keep answering with this reply when the round is asked again. */
  repeat?: boolean;
}

export interface ScanReplayExpectation {
  applied: boolean;
  complete: boolean;
  /** Hard cap on total model calls this pass. */
  maxModelCalls: number;
  /** Hard cap on tokensUsed (in addition to the scenario budget). */
  maxTokens: number;
  /** Exact downstream (L1+facet) call count, when it matters. */
  downstreamCalls?: number;
  /** L0 module names that must be present in the designed nodes. */
  l0Modules?: string[];
  /** Files that must still be pending for resume. */
  pendingFiles?: string[];
}

export interface ScanReplayScenario {
  id: string;
  title: string;
  files: ReplayFile[];
  answers: ReplayAnswer[];
  tokenBudget?: number;
  l0MaxAttempts?: number;
  expect: ScanReplayExpectation;
}

export interface ScanReplayCall {
  round: ReplayRound;
  user: string;
}

export interface ScanReplayOutcome {
  scenario: ScanReplayScenario;
  result: ArchitectureDesignResult;
  calls: ScanReplayCall[];
  /** Sum of usage from answers actually consumed. */
  replayedTokens: number;
  /** Pre-scan estimate for the same fixture (0 files => still computed). */
  estimatedTokens: number;
  violations: string[];
}

function roundOf(system: string): ReplayRound {
  if (/L0 module layer/i.test(system)) return "l0";
  if (/L1 entity layer/i.test(system)) return "l1";
  if (/design facets/i.test(system)) return "facets";
  return "unknown";
}

/** Structural ScanResult for a fixture file list (no filesystem access). */
export function replayScanResult(files: ReplayFile[]): ScanResult {
  const scanned = files.map((file) => ({
    path: file.path,
    absolute: `/replay/${file.path}`,
    language: file.language ?? "typescript",
    lines: 20,
    symbolLocations: {},
    bytes: 200,
    imports: file.imports ?? [],
    exports: file.exports ?? [],
    members: (file.members ?? []) as ScanResult["files"][number]["members"],
    kind: (file.kind ?? "function") as ScanResult["files"][number]["kind"],
    title:
      file.path
        .split("/")
        .pop()
        ?.replace(/\.[^.]+$/, "") ?? file.path,
    responsibility: "",
  }));
  return {
    files: scanned,
    nodes: [],
    edges: [],
    warnings: [],
    stats: {
      files: scanned.length,
      symbols: 0,
      imports: scanned.reduce((sum, file) => sum + file.imports.length, 0),
      nodes: 0,
      edges: 0,
      languages: {},
    },
    scannedAt: "2026-01-01T00:00:00Z",
    manifest: Object.fromEntries(
      scanned.map((file) => [
        file.path,
        {
          parserVersion: 1,
          mtimeMs: 1,
          size: file.bytes,
          language: file.language,
          lines: file.lines,
          imports: file.imports,
          exports: file.exports,
          members: file.members,
          kind: file.kind,
          title: file.title,
          responsibility: file.responsibility,
        },
      ]),
    ),
  };
}

export async function runScanReplay(scenario: ScanReplayScenario): Promise<ScanReplayOutcome> {
  const scan = replayScanResult(scenario.files);
  const queues = new Map<ReplayRound, ReplayAnswer[]>();
  for (const answer of scenario.answers) {
    queues.set(answer.round, [...(queues.get(answer.round) ?? []), answer]);
  }
  const calls: ScanReplayCall[] = [];
  let replayedTokens = 0;
  const complete = async (
    system: string,
    user: string,
    options?: { onUsage?: (u: { promptTokens: number; completionTokens: number }) => void },
  ): Promise<Record<string, unknown>> => {
    const round = roundOf(system);
    calls.push({ round, user });
    const queue = queues.get(round) ?? [];
    const answer =
      queue.length > 1 || (queue.length === 1 && !queue[0].repeat) ? queue.shift() : queue[0];
    if (!answer) return {};
    replayedTokens += answer.usage.promptTokens + answer.usage.completionTokens;
    options?.onUsage?.(answer.usage);
    return structuredClone(answer.reply);
  };
  const result = await runArchitectureDesignAgent({
    root: "/replay",
    provider: {
      kind: "openai-compatible",
      baseUrl: "https://replay.invalid/v1",
      model: "replay",
    } as ProviderConfig,
    scan,
    signal: new AbortController().signal,
    tokenBudget: scenario.tokenBudget,
    l0MaxAttempts: scenario.l0MaxAttempts,
    readSnippet: () => null,
    complete,
  });
  const estimatedTokens = estimateArchitectureDesign(scan).estimatedTokens;
  const violations = checkReplayExpectations(scenario, result, calls, replayedTokens);
  return { scenario, result, calls, replayedTokens, estimatedTokens, violations };
}

export function checkReplayExpectations(
  scenario: ScanReplayScenario,
  result: ArchitectureDesignResult,
  calls: ScanReplayCall[],
  replayedTokens: number,
): string[] {
  const expect = scenario.expect;
  const violations: string[] = [];
  const fail = (message: string) => violations.push(`${scenario.id}: ${message}`);
  if (result.applied !== expect.applied) {
    fail(`applied=${result.applied}, expected ${expect.applied}`);
  }
  if (result.complete !== expect.complete) {
    fail(`complete=${result.complete}, expected ${expect.complete}`);
  }
  const modelCalls = result.modelCalls ?? calls.length;
  if (modelCalls > expect.maxModelCalls) {
    fail(`modelCalls=${modelCalls} exceeds cap ${expect.maxModelCalls}`);
  }
  if (modelCalls !== calls.length) {
    fail(`reported modelCalls=${modelCalls} but harness saw ${calls.length} call(s)`);
  }
  if (result.tokensUsed > expect.maxTokens) {
    fail(`tokensUsed=${result.tokensUsed} exceeds cap ${expect.maxTokens}`);
  }
  if (scenario.tokenBudget !== undefined && result.tokensUsed > scenario.tokenBudget) {
    fail(`tokensUsed=${result.tokensUsed} exceeds budget ${scenario.tokenBudget}`);
  }
  if (result.tokensUsed !== replayedTokens) {
    fail(
      `token accounting drift: tokensUsed=${result.tokensUsed}, replayed usage sum=${replayedTokens}`,
    );
  }
  const downstream = calls.filter((call) => call.round === "l1" || call.round === "facets").length;
  if (expect.downstreamCalls !== undefined && downstream !== expect.downstreamCalls) {
    fail(`downstream calls=${downstream}, expected ${expect.downstreamCalls}`);
  }
  if (calls.some((call) => call.round === "unknown")) {
    fail("a model call matched no known round (prompt shape drift?)");
  }
  const l0Names = result.designed.filter((node) => node.level === "L0").map((node) => node.name);
  for (const name of expect.l0Modules ?? []) {
    if (!l0Names.includes(name)) {
      fail(`L0 module "${name}" missing (designed L0: ${l0Names.join(", ") || "none"})`);
    }
  }
  for (const file of expect.pendingFiles ?? []) {
    if (!result.pending.l1Files.includes(file)) {
      fail(
        `pending.l1Files missing ${file} (pending: ${result.pending.l1Files.join(", ") || "none"})`,
      );
    }
  }
  return violations;
}

const usage = (promptTokens: number, completionTokens: number) => ({
  promptTokens,
  completionTokens,
});

/**
 * The four replay fixtures: code project, document project, empty
 * project, and L0-blocked. Token caps are the recorded usage sums with
 * headroom for exactly the expected call count — a retry storm or a
 * downstream round past a blocked L0 breaks them.
 */
export const SCAN_REPLAY_SCENARIOS: ScanReplayScenario[] = [
  {
    id: "code-project",
    title: "Code project completes L0→L1→facets",
    files: [
      {
        path: "src/billing.ts",
        exports: ["charge"],
        members: [{ name: "charge", kind: "method" }],
      },
      {
        path: "src/router.ts",
        exports: ["route"],
        members: [{ name: "route", kind: "method" }],
        imports: ["./billing"],
      },
      {
        path: "src/store.ts",
        exports: ["save"],
        members: [{ name: "save", kind: "method" }],
      },
    ],
    answers: [
      {
        round: "l0",
        usage: usage(1_200, 200),
        reply: {
          modules: [
            { name: "src", kind: "module", paths: ["src"], responsibility: "Core services." },
          ],
        },
      },
      {
        round: "l1",
        usage: usage(900, 300),
        reply: {
          entities: [
            {
              name: "Billing",
              kind: "service",
              responsibility: "Charges.",
              module: "src",
              files: ["src/billing.ts"],
            },
            {
              name: "Router",
              kind: "service",
              responsibility: "Routes.",
              module: "src",
              files: ["src/router.ts"],
            },
            {
              name: "Store",
              kind: "service",
              responsibility: "Persists.",
              module: "src",
              files: ["src/store.ts"],
            },
          ],
        },
      },
      {
        round: "facets",
        usage: usage(700, 250),
        repeat: true,
        reply: {
          facets: [
            {
              parent: "Billing",
              name: "charge",
              kind: "method",
              file: "src/billing.ts",
              responsibility: "Charges a card.",
            },
            {
              parent: "Router",
              name: "route",
              kind: "method",
              file: "src/router.ts",
              responsibility: "Routes a request.",
            },
            {
              parent: "Store",
              name: "save",
              kind: "method",
              file: "src/store.ts",
              responsibility: "Saves a record.",
            },
          ],
        },
      },
    ],
    tokenBudget: 20_000,
    expect: {
      applied: true,
      complete: true,
      maxModelCalls: 4,
      maxTokens: 5_000,
      l0Modules: ["src"],
    },
  },
  {
    id: "document-project",
    title: "Document project uses the same unified pipeline",
    files: [
      {
        path: "大纲.md",
        language: "markdown",
        kind: "document",
        exports: ["十卷规划"],
        members: [{ name: "十卷规划", kind: "section", line: 3 }],
        imports: ["./正文/第1章.md"],
      },
      {
        path: "正文/第1章.md",
        language: "markdown",
        kind: "document",
        exports: ["醒来"],
        members: [{ name: "醒来", kind: "section", line: 3 }],
      },
    ],
    answers: [
      {
        round: "l0",
        usage: usage(800, 150),
        reply: {
          modules: [
            {
              name: "全书",
              kind: "domain",
              paths: ["大纲.md", "正文/第1章.md"],
              responsibility: "小说整体结构。",
            },
          ],
        },
      },
      {
        round: "l1",
        usage: usage(600, 200),
        reply: {
          entities: [
            {
              name: "大纲",
              kind: "document",
              responsibility: "十卷规划。",
              module: "全书",
              files: ["大纲.md"],
            },
            {
              name: "第1章",
              kind: "document",
              responsibility: "开篇。",
              module: "全书",
              files: ["正文/第1章.md"],
            },
          ],
        },
      },
      {
        round: "facets",
        usage: usage(500, 150),
        repeat: true,
        reply: {
          facets: [
            {
              parent: "大纲",
              name: "十卷规划",
              kind: "section",
              file: "大纲.md",
              responsibility: "卷目安排。",
            },
            {
              parent: "第1章",
              name: "醒来",
              kind: "section",
              file: "正文/第1章.md",
              responsibility: "主角醒来。",
            },
          ],
        },
      },
    ],
    tokenBudget: 20_000,
    expect: {
      applied: true,
      complete: true,
      maxModelCalls: 4,
      maxTokens: 4_000,
      l0Modules: ["全书"],
    },
  },
  {
    id: "empty-project",
    title: "Empty project stops with zero model calls and zero tokens",
    files: [],
    answers: [],
    tokenBudget: 20_000,
    expect: {
      applied: false,
      complete: false,
      maxModelCalls: 0,
      maxTokens: 0,
      downstreamCalls: 0,
    },
  },
  {
    id: "l0-blocked",
    title: "L0 never yields: gate blocks, zero downstream calls, pending kept",
    files: [
      {
        path: "src/billing.ts",
        exports: ["charge"],
        members: [{ name: "charge", kind: "method" }],
      },
      { path: "src/router.ts", exports: ["route"], members: [{ name: "route", kind: "method" }] },
    ],
    answers: [
      { round: "l0", usage: usage(1_000, 100), repeat: true, reply: { modules: [] } },
      // Downstream answers exist in the fixture on purpose: consuming
      // either one is exactly the regression this scenario guards.
      { round: "l1", usage: usage(900, 300), reply: { entities: [] } },
      { round: "facets", usage: usage(700, 250), reply: { facets: [] } },
    ],
    tokenBudget: 20_000,
    l0MaxAttempts: 2,
    expect: {
      applied: false,
      complete: false,
      maxModelCalls: 2,
      maxTokens: 2_200,
      downstreamCalls: 0,
      pendingFiles: ["src/billing.ts", "src/router.ts"],
    },
  },
];
