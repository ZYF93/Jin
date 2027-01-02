import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { ImplementationCheck } from "../../../shared/ledger/types";
import {
  formatFailureEvidence,
  formatRepairHistoryEntry,
  frontendEvidenceCheck,
  frontendEvidenceWaiver,
  hasFrontendRuntimeEvidence,
  ImplementationPipelineError,
  materializeStagedEdits,
  runVerificationPipeline,
  truncateEvidence,
  type RetainedImplementation,
  type VerificationPipelineDeps,
} from "./implementation-pipeline";

const pass = (name: string): ImplementationCheck => ({ name, status: "pass", detail: "ok" });
const fail = (name: string, detail = "boom"): ImplementationCheck => ({
  name,
  status: "fail",
  detail,
});
const skip = (name: string): ImplementationCheck => ({ name, status: "skip", detail: "n/a" });

type Edits = string[];

function deps(overrides: Partial<VerificationPipelineDeps<Edits>> = {}): {
  deps: VerificationPipelineDeps<Edits>;
  order: string[];
} {
  const order: string[] = [];
  const base: VerificationPipelineDeps<Edits> = {
    materialize: () => {
      order.push("materialize");
    },
    runChecks: async () => {
      order.push("checks");
      return [pass("test")];
    },
    repair: async () => {
      order.push("repair");
      return { edits: ["fix"], summary: "fixed it", warnings: [] };
    },
    mergeRepair: (edits) => {
      order.push("merge");
      return { staged: [...(edits as string[])], errors: [] };
    },
    acceptance: async () => {
      order.push("acceptance");
      return pass("proposal acceptance");
    },
    commit: async () => {
      order.push("commit");
    },
  };
  return { deps: { ...base, ...overrides }, order };
}

describe("runVerificationPipeline order", () => {
  it("materializes, checks, accepts, and only then commits", async () => {
    const { deps: d, order } = deps();
    const result = await runVerificationPipeline(["a.ts"], d);
    expect(order).toEqual(["materialize", "checks", "acceptance", "commit"]);
    expect(result.repairRounds).toBe(0);
  });

  it("does not commit when acceptance fails, and retains staged edits + opinion", async () => {
    const { deps: d, order } = deps({
      acceptance: async () => {
        order.push("acceptance");
        return fail("proposal acceptance", "criterion 2 not met");
      },
    });
    const error = await runVerificationPipeline(["a.ts"], d).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ImplementationPipelineError);
    const pipelineError = error as ImplementationPipelineError<Edits>;
    expect(pipelineError.stage).toBe("acceptance");
    expect(pipelineError.staged).toEqual(["a.ts"]);
    expect(pipelineError.acceptanceCheck?.detail).toContain("criterion 2");
    expect(order).not.toContain("commit");
  });

  it("tags an acceptance-call failure separately so it can be re-accepted alone", async () => {
    const { deps: d, order } = deps({
      acceptance: async () => {
        throw new Error("429 rate limited");
      },
    });
    const error = (await runVerificationPipeline(["a.ts"], d).catch(
      (e: unknown) => e,
    )) as ImplementationPipelineError<Edits>;
    expect(error.stage).toBe("acceptance-call");
    expect(error.message).toContain("429");
    expect(error.staged).toEqual(["a.ts"]);
    expect(error.projectChecks).toEqual([pass("test")]);
    expect(order).not.toContain("commit");
  });

  it("tags a commit conflict as integration and keeps the staged edits", async () => {
    const { deps: d } = deps({
      commit: async () => {
        throw new Error("Implementation conflict: a.ts changed");
      },
    });
    const error = (await runVerificationPipeline(["a.ts"], d).catch(
      (e: unknown) => e,
    )) as ImplementationPipelineError<Edits>;
    expect(error.stage).toBe("integration");
    expect(error.staged).toEqual(["a.ts"]);
  });
});

describe("repair loop", () => {
  it("merges repair edits into staging and re-checks before acceptance", async () => {
    let checkRuns = 0;
    const { deps: d, order } = deps({
      runChecks: async () => {
        order.push("checks");
        checkRuns += 1;
        return checkRuns === 1 ? [fail("test", "expected 1 got 2")] : [pass("test")];
      },
      mergeRepair: (edits) => {
        order.push("merge");
        return { staged: ["a.ts", ...(edits as string[])], errors: [] };
      },
    });
    const result = await runVerificationPipeline(["a.ts"], d);
    expect(order).toEqual([
      "materialize",
      "checks",
      "repair",
      "merge",
      "materialize",
      "checks",
      "acceptance",
      "commit",
    ]);
    expect(result.staged).toEqual(["a.ts", "fix"]);
    expect(result.repairRounds).toBe(1);
    expect(result.repairSummaries).toEqual(["fixed it"]);
  });

  it("bounds repair rounds and never commits code that still fails checks", async () => {
    let repairs = 0;
    const { deps: d, order } = deps({
      runChecks: async () => [fail("test")],
      repair: async () => {
        repairs += 1;
        return { edits: [`fix-${repairs}`], summary: "fixed, trust me", warnings: [] };
      },
      mergeRepair: (edits) => ({ staged: [...(edits as string[])], errors: [] }),
    });
    const error = (await runVerificationPipeline(["a.ts"], d).catch(
      (e: unknown) => e,
    )) as ImplementationPipelineError<Edits>;
    expect(repairs).toBe(2);
    expect(error.stage).toBe("project-checks");
    expect(error.repairRounds).toBe(2);
    expect(error.projectChecks[0]?.status).toBe("fail");
    expect(order).not.toContain("acceptance");
    expect(order).not.toContain("commit");
  });

  it("discards a repair summary that staged no edits and keeps the failure", async () => {
    const { deps: d, order } = deps({
      runChecks: async () => [fail("test")],
      repair: async () => ({ edits: [], summary: "all fixed!", warnings: [] }),
    });
    const error = (await runVerificationPipeline(["a.ts"], d).catch(
      (e: unknown) => e,
    )) as ImplementationPipelineError<Edits>;
    expect(error.stage).toBe("project-checks");
    expect(error.warnings.join("\n")).toContain("produced no edits");
    expect(order).not.toContain("commit");
  });

  it("surfaces repair staging errors with the partially merged staging retained", async () => {
    const { deps: d, order } = deps({
      runChecks: async () => [fail("test")],
      mergeRepair: () => ({ staged: ["a.ts", "partial.ts"], errors: ["patch failed: b.ts"] }),
    });
    const error = (await runVerificationPipeline(["a.ts"], d).catch(
      (e: unknown) => e,
    )) as ImplementationPipelineError<Edits>;
    expect(error.stage).toBe("staging");
    expect(error.staged).toEqual(["a.ts", "partial.ts"]);
    expect(order).not.toContain("commit");
  });

  it("treats skipped checks as non-blocking (no repair, still verifies)", async () => {
    const { deps: d, order } = deps({
      runChecks: async () => {
        order.push("checks");
        return [skip("project checks")];
      },
    });
    const result = await runVerificationPipeline(["a.ts"], d);
    expect(result.repairRounds).toBe(0);
    expect(order).toEqual(["materialize", "checks", "acceptance", "commit"]);
  });
});

describe("acceptance-only re-run", () => {
  it("skips checks and repair, re-runs acceptance, then commits retained edits", async () => {
    const { deps: d, order } = deps();
    const prior = [pass("test")];
    const result = await runVerificationPipeline(["a.ts"], d, {
      skipProjectChecks: true,
      priorProjectChecks: prior,
    });
    expect(order).toEqual(["acceptance", "commit"]);
    expect(result.projectChecks).toEqual(prior);
    expect(result.staged).toEqual(["a.ts"]);
  });
});

describe("materializeStagedEdits", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0))
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("writes new code (and deletions) into the isolated workspace for checks", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-pipeline-test-"));
    roots.push(root);
    writeFileSync(join(root, "old.ts"), "export const value = 0;\n");
    writeFileSync(join(root, "gone.ts"), "export const gone = true;\n");
    materializeStagedEdits(root, [
      {
        path: "old.ts",
        content: "export const value = 1;\n",
        originalExists: true,
        originalContent: "export const value = 0;\n",
      },
      {
        path: "src/new.ts",
        content: "export const fresh = true;\n",
        originalExists: false,
        originalContent: "",
      },
      {
        path: "gone.ts",
        content: null,
        originalExists: true,
        originalContent: "export const gone = true;\n",
      },
    ]);
    // Checks reading the workspace now see the new code, not the snapshot.
    expect(readFileSync(join(root, "old.ts"), "utf8")).toContain("= 1");
    expect(readFileSync(join(root, "src/new.ts"), "utf8")).toContain("fresh");
    expect(existsSync(join(root, "gone.ts"))).toBe(false);
  });
});

describe("failure evidence for retry", () => {
  const retained: RetainedImplementation = {
    versionId: "v1",
    stage: "acceptance",
    reason: "criterion 2 not met",
    acceptanceDetail: "2. preserves count: no evidence",
    projectChecks: [fail("test", "expected 1 got 2")],
    edits: [{ path: "src/a.ts", content: "x", originalExists: true, originalContent: "y" }],
    summary: "added reset",
    notes: [],
    warnings: [],
    reacceptOnly: false,
    retainedAt: "2026-12-18T00:00:00.000Z",
  };

  it("injects stage, reason, acceptance opinion, check output and seeded files", () => {
    const evidence = formatFailureEvidence(retained);
    expect(evidence).toContain("Failure stage: acceptance");
    expect(evidence).toContain("criterion 2 not met");
    expect(evidence).toContain("preserves count");
    expect(evidence).toContain("expected 1 got 2");
    expect(evidence).toContain("src/a.ts");
    expect(evidence).toContain("already seeded");
    expect(evidence).toContain("added reset");
  });

  it("labels truncated evidence instead of cutting silently, keeping head and tail", () => {
    const long = `HEAD-ERROR ${"x".repeat(20_000)} TAIL-ASSERTION expected 1 got 2`;
    const cut = truncateEvidence(long, 12_000);
    expect(cut.truncated).toBe(true);
    expect(cut.originalLength).toBe(long.length);
    expect(cut.text).toContain("truncated: showing first");
    // The assertion diff at the bottom of check output must survive.
    expect(cut.text).toContain("HEAD-ERROR");
    expect(cut.text).toContain("TAIL-ASSERTION expected 1 got 2");
    const short = truncateEvidence("short", 12_000);
    expect(short).toEqual({ text: "short", truncated: false, originalLength: 5 });
  });

  it("injects warnings/tool errors, notes and the landed-code note for conformance", () => {
    const evidence = formatFailureEvidence({
      ...retained,
      stage: "conformance",
      edits: [],
      warnings: ["tool error: run_shell · cargo: not found"],
      notes: ["kept the old parser as fallback"],
    });
    expect(evidence).toContain("already landed on disk");
    expect(evidence).toContain("cargo: not found");
    expect(evidence).toContain("do not repeat what already failed");
    expect(evidence).toContain("kept the old parser as fallback");
  });

  it("repair history names the round, still-failing checks and prior approach", () => {
    const entry = formatRepairHistoryEntry({
      round: 1,
      failingNames: ["test", "assertion: $ cargo test"],
      summary: "bumped the timeout",
      editCount: 2,
    });
    expect(entry).toContain("Repair round 1");
    expect(entry).toContain("assertion: $ cargo test");
    expect(entry).toContain("bumped the timeout");
    expect(entry).toContain("Do not repeat");
  });
});

describe("runVerificationPipeline cancellation", () => {
  it("aborted during checks never reaches acceptance or commit", async () => {
    let aborted = false;
    const { deps: d, order } = deps({
      runChecks: async () => {
        order.push("checks");
        aborted = true;
        return [pass("test")];
      },
      isAborted: () => aborted,
    });
    await expect(runVerificationPipeline(["a.ts"], d)).rejects.toThrow(/cancelled/i);
    expect(order).toEqual(["materialize", "checks"]);
  });

  it("aborted during acceptance never commits", async () => {
    let aborted = false;
    const { deps: d, order } = deps({
      acceptance: async () => {
        order.push("acceptance");
        aborted = true;
        return pass("proposal acceptance");
      },
      isAborted: () => aborted,
    });
    await expect(runVerificationPipeline(["a.ts"], d)).rejects.toThrow(/cancelled/i);
    expect(order).not.toContain("commit");
  });
});

describe("deterministic hard failures", () => {
  it("a failing assertion/constraint check never reaches model acceptance or commit", async () => {
    const { deps: d, order } = deps({
      runChecks: async () => {
        order.push("checks");
        return [
          pass("test"),
          fail("assertion: file exists: src/a.ts"),
          fail("constraint: no lodash"),
        ];
      },
      repair: async () => {
        order.push("repair");
        return { edits: [], summary: "", warnings: [] };
      },
    });
    const error = (await runVerificationPipeline(["a.ts"], d).catch(
      (e: unknown) => e,
    )) as ImplementationPipelineError<Edits>;
    expect(error.stage).toBe("project-checks");
    expect(order).not.toContain("acceptance");
    expect(order).not.toContain("commit");
  });

  it("acceptance-only re-run cannot override a prior deterministic failure", async () => {
    const { deps: d, order } = deps();
    const error = (await runVerificationPipeline(["a.ts"], d, {
      skipProjectChecks: true,
      priorProjectChecks: [pass("test"), fail("constraint: no lodash")],
    }).catch((e: unknown) => e)) as ImplementationPipelineError<Edits>;
    expect(error.stage).toBe("project-checks");
    expect(order).toEqual([]);
  });

  it("acceptance-only re-run proceeds when prior deterministic checks passed", async () => {
    const { deps: d, order } = deps();
    const result = await runVerificationPipeline(["a.ts"], d, {
      skipProjectChecks: true,
      priorProjectChecks: [pass("test"), pass("assertion: file exists: src/a.ts")],
    });
    expect(result.projectChecks).toHaveLength(2);
    expect(order).toEqual(["acceptance", "commit"]);
  });
});

describe("frontend runtime evidence gate", () => {
  it("ignores non-frontend changes and accepts build/smoke/command evidence", () => {
    expect(frontendEvidenceCheck(["src/a.ts"], [pass("test")])).toBe(null);
    expect(frontendEvidenceCheck(["src/App.tsx"], [pass("build")])).toBe(null);
    expect(frontendEvidenceCheck(["src/App.tsx"], [pass("packages/ui: build:web")])).toBe(null);
    expect(
      frontendEvidenceCheck(
        ["src/App.tsx"],
        [
          {
            name: "smoke: startup",
            status: "pass",
            detail: "HTTP GET / on 127.0.0.1:5173 answered 200.",
          },
        ],
      ),
    ).toBe(null);
    expect(frontendEvidenceCheck(["src/App.tsx"], [pass("assertion: $ pnpm build (exit 0)")])).toBe(
      null,
    );
    expect(hasFrontendRuntimeEvidence([pass("typecheck"), pass("test"), pass("lint")])).toBe(false);
  });

  it("fails explicitly when only typecheck/test/lint passed", () => {
    const check = frontendEvidenceCheck(
      ["src/App.tsx", "src/app.css"],
      [pass("typecheck"), pass("test"), skip("build")],
    );
    expect(check?.status).toBe("fail");
    expect(check?.detail).toContain("src/App.tsx");
    expect(check?.detail).toMatch(/build script|smoke|command assertion/);
    expect(check?.detail).toMatch(/waiver/);
  });

  it("reports an explicit plan waiver as a visible skip quoting it", () => {
    const waiver = frontendEvidenceWaiver([
      "Loading state shows a spinner",
      "Frontend runtime evidence waived: design-only mock, no build in this repo",
    ]);
    expect(waiver).toContain("waived");
    const check = frontendEvidenceCheck(["src/App.tsx"], [pass("test")], waiver);
    expect(check?.status).toBe("skip");
    expect(check?.detail).toContain("design-only mock");
    expect(frontendEvidenceWaiver(["Waive the migration step"])).toBeUndefined();
  });

  it("does not count name-only evidence or negated waivers", () => {
    // build:docs / arbitrary labelled build / echo assertion / liveness smoke
    expect(hasFrontendRuntimeEvidence([pass("build:docs")])).toBe(false);
    expect(hasFrontendRuntimeEvidence([pass("constraint: build")])).toBe(false);
    expect(hasFrontendRuntimeEvidence([pass("assertion: $ echo build (exit 0)")])).toBe(false);
    expect(hasFrontendRuntimeEvidence([pass("assertion: $ true (exit 0)")])).toBe(false);
    expect(
      hasFrontendRuntimeEvidence([
        { name: "smoke: startup", status: "pass", detail: "stayed alive; No HTTP answer" },
      ]),
    ).toBe(false);
    expect(hasFrontendRuntimeEvidence([pass("browser: / @desktop")])).toBe(true);
    for (const negated of [
      "Do not waive frontend runtime evidence",
      "Frontend runtime evidence must not be waived",
      "不豁免前端运行证据",
      "禁止豁免 UI 运行证据",
    ]) {
      expect(frontendEvidenceWaiver([negated])).toBeUndefined();
    }
    expect(frontendEvidenceWaiver(["豁免前端运行证据：纯设计稿，无构建"])).toContain("豁免");
  });
});
