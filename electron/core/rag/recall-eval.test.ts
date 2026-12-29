import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type { JinConfig } from "../project/config";
import { scanProject } from "../scan/scanner";
import { RagService } from "./rag";
import {
  RECALL_FIXTURE_CASES,
  RECALL_FIXTURE_FILES,
  evaluateRecall,
  formatRecallReport,
  scoreCase,
} from "./recall-eval";

const CONFIG: JinConfig = {
  version: 1,
  project: { name: "recall fixture", languages: ["typescript"] },
  scan: { roots: ["src"], ignore: [] },
  approval: { mode: "single", required: 1 },
  ui: { theme: "dark", glass: "subtle" },
};

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("recall evaluation", () => {
  it("scores recall, reciprocal rank and nDCG per case", () => {
    const perfect = scoreCase({ query: "q", relevant: ["a", "b"] }, ["a", "b", "c"], 3);
    expect(perfect.recallAtK).toBe(1);
    expect(perfect.reciprocalRank).toBe(1);
    expect(perfect.ndcgAtK).toBe(1);
    const partial = scoreCase({ query: "q", relevant: ["a", "b"] }, ["c", "b"], 2);
    expect(partial.recallAtK).toBe(0.5);
    expect(partial.reciprocalRank).toBe(0.5);
    expect(partial.missed).toEqual(["a"]);
    expect(partial.ndcgAtK).toBeLessThan(1);
  });

  it("gates aggregate recall on the labeled fixture corpus (en + zh)", async () => {
    const root = mkdtempSync(join(tmpdir(), "jin-rag-recall-"));
    roots.push(root);
    mkdirSync(join(root, "src"), { recursive: true });
    for (const [name, content] of Object.entries(RECALL_FIXTURE_FILES)) {
      writeFileSync(join(root, "src", name), content, "utf8");
    }
    const service = new RagService();
    await service.update(root, scanProject(root, CONFIG), null);
    const report = await evaluateRecall(
      (query, limit) => service.search(query, limit),
      RECALL_FIXTURE_CASES,
      5,
    );
    // The report is the diagnostic when this gate trips.
    expect(formatRecallReport(report)).toContain("recall@5=");
    expect(report.meanRecallAtK).toBeGreaterThanOrEqual(0.9);
    expect(report.meanReciprocalRank).toBeGreaterThanOrEqual(0.8);
    expect(report.meanNdcgAtK).toBeGreaterThanOrEqual(0.8);
  });
});
