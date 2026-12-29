import { describe, expect, it } from "vite-plus/test";
import { runScanReplay, SCAN_REPLAY_SCENARIOS, type ScanReplayScenario } from "./scan-replay";

describe("scan replay harness (four fixtures)", () => {
  it("has exactly the four named scenarios", () => {
    expect(SCAN_REPLAY_SCENARIOS.map((scenario) => scenario.id)).toEqual([
      "code-project",
      "document-project",
      "empty-project",
      "l0-blocked",
    ]);
  });

  // Explicit its (not a loop) so the static test count in the README
  // numbers check equals the runner count.
  const replay = async (id: string) => {
    const scenario = SCAN_REPLAY_SCENARIOS.find((entry) => entry.id === id)!;
    const outcome = await runScanReplay(scenario);
    expect(outcome.violations).toEqual([]);
    expect(outcome.result.tokensUsed).toBe(outcome.replayedTokens);
    if (scenario.files.length > 0) expect(outcome.estimatedTokens).toBeGreaterThan(0);
  };
  it("replays code-project", async () => replay("code-project"));
  it("replays document-project", async () => replay("document-project"));
  it("replays empty-project", async () => replay("empty-project"));
  it("replays l0-blocked", async () => replay("l0-blocked"));

  it("token budget below the L0 estimate stops before any model call", async () => {
    const base = SCAN_REPLAY_SCENARIOS[0];
    const scenario: ScanReplayScenario = {
      ...base,
      id: "budget-stop",
      // Below the pre-flight L0 feed estimate: the pass must stop
      // before spending anything, not discover the budget mid-scan.
      tokenBudget: 2_600,
      expect: {
        applied: false,
        complete: false,
        maxModelCalls: 0,
        maxTokens: 0,
        downstreamCalls: 0,
        pendingFiles: ["src/billing.ts", "src/router.ts", "src/store.ts"],
      },
    };
    const outcome = await runScanReplay(scenario);
    expect(outcome.result.budgetExhausted).toBe(true);
    expect(outcome.result.complete).toBe(false);
    expect(outcome.violations).toEqual([]);
  });

  it("flags accounting drift and downstream calls past a blocked L0", async () => {
    const blocked = SCAN_REPLAY_SCENARIOS.find((scenario) => scenario.id === "l0-blocked")!;
    const outcome = await runScanReplay(blocked);
    expect(outcome.calls.every((call) => call.round === "l0")).toBe(true);
    expect(outcome.result.warnings.join("\n")).toMatch(/L0/);
  });
});
