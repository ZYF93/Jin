/**
 * RAG recall evaluation over the labeled fixture corpus (batch 14).
 * Run: vpx ./scripts/rag-recall.ts [k]
 * Prints recall@k / MRR / nDCG@k per query; exit 1 below the gate.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RagService } from "../electron/core/rag/rag";
import {
  RECALL_FIXTURE_CASES,
  RECALL_FIXTURE_FILES,
  evaluateRecall,
  formatRecallReport,
} from "../electron/core/rag/recall-eval";
import type { JinConfig } from "../electron/core/project/config";
import { scanProject } from "../electron/core/scan/scanner";

const k = Math.max(1, Number(process.argv[2] ?? 5) || 5);
const root = mkdtempSync(join(tmpdir(), "jin-rag-recall-"));
try {
  mkdirSync(join(root, "src"), { recursive: true });
  for (const [name, content] of Object.entries(RECALL_FIXTURE_FILES)) {
    writeFileSync(join(root, "src", name), content, "utf8");
  }
  const config: JinConfig = {
    version: 1,
    project: { name: "recall fixture", languages: ["typescript"] },
    scan: { roots: ["src"], ignore: [] },
    approval: { mode: "single", required: 1 },
    ui: { theme: "dark", glass: "subtle" },
  };
  const service = new RagService();
  await service.update(root, scanProject(root, config), null);
  console.log(`vectorizer: ${JSON.stringify(service.vectorizerStatus())}`);
  const report = await evaluateRecall(
    (q, limit) => service.search(q, limit),
    RECALL_FIXTURE_CASES,
    k,
  );
  console.log(formatRecallReport(report));
  if (report.meanRecallAtK < 0.9 || report.meanReciprocalRank < 0.8) process.exit(1);
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
