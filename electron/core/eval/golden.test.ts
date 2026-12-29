import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  GOLDEN_TASKS,
  appendGoldenTrend,
  goldenRegression,
  readGoldenTrend,
  runGoldenSuite,
} from "./golden";
describe("D27 golden tasks", () => {
  it("runs suite with injected runner, records trend, flags regression", async () => {
    const good = await runGoldenSuite({
      tasks: GOLDEN_TASKS,
      jinVersion: "0.3.0",
      model: "fake",
      run: async () => ({
        text: "module verified; API does not exist",
        files: { "check-artifacts.json": "{}" },
        exitCode: 0,
        tokens: 100,
        ms: 10,
      }),
    });
    expect(good.passRate).toBe(1);
    const dir = mkdtempSync(join(tmpdir(), "jin-golden-"));
    try {
      const path = join(dir, "trend.jsonl");
      appendGoldenTrend(path, good);
      const bad = await runGoldenSuite({
        tasks: GOLDEN_TASKS,
        jinVersion: "0.3.1",
        model: "fake",
        run: async () => ({ text: "wrote file", files: {}, exitCode: 1, tokens: 1000, ms: 10 }),
      });
      appendGoldenTrend(path, bad);
      const trend = readGoldenTrend(path);
      expect(trend).toHaveLength(2);
      const problems = goldenRegression(trend[0], trend[1]);
      expect(problems.join(" ")).toMatch(/passRate/);
      expect(problems.join(" ")).toMatch(/regressed/);
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
