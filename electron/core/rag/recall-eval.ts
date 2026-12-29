import type { ReuseCandidate } from "../../../shared/ipc";

/**
 * Retrieval recall evaluation (batch 14).
 *
 * RAG quality used to be asserted by single examples ("invoice ranks
 * first"). This harness scores a labeled query set the way retrieval is
 * actually consumed — the planner sees the top-k candidates — with
 * recall@k, MRR and nDCG@k, per query and aggregated, so a tokenizer,
 * scoring or vectorizer change shows up as a number moving instead of a
 * vibe. `scripts/rag-recall.ts` runs it against a fixture corpus;
 * `recall-eval.test.ts` gates the aggregate so regressions fail CI.
 */

export interface RecallCase {
  query: string;
  /** Paths that should be retrieved, most relevant first. */
  relevant: string[];
}

export interface RecallCaseResult {
  query: string;
  relevant: string[];
  retrieved: string[];
  recallAtK: number;
  reciprocalRank: number;
  ndcgAtK: number;
  missed: string[];
}

export interface RecallReport {
  k: number;
  cases: RecallCaseResult[];
  meanRecallAtK: number;
  meanReciprocalRank: number;
  meanNdcgAtK: number;
}

export function scoreCase(
  recallCase: RecallCase,
  retrievedPaths: readonly string[],
  k: number,
): RecallCaseResult {
  const topK = retrievedPaths.slice(0, k);
  const relevant = new Set(recallCase.relevant);
  const hits = topK.filter((path) => relevant.has(path));
  const recallAtK = relevant.size === 0 ? 1 : hits.length / relevant.size;
  const firstHit = topK.findIndex((path) => relevant.has(path));
  const reciprocalRank = firstHit >= 0 ? 1 / (firstHit + 1) : 0;
  // Graded relevance: earlier in the labeled list = more relevant.
  const grade = new Map(
    recallCase.relevant.map((path, index) => [path, recallCase.relevant.length - index]),
  );
  const dcg = topK.reduce((sum, path, index) => {
    const relevance = grade.get(path) ?? 0;
    return relevance > 0 ? sum + relevance / Math.log2(index + 2) : sum;
  }, 0);
  const ideal = [...recallCase.relevant]
    .slice(0, k)
    .reduce((sum, path, index) => sum + (grade.get(path) ?? 0) / Math.log2(index + 2), 0);
  return {
    query: recallCase.query,
    relevant: [...recallCase.relevant],
    retrieved: [...topK],
    recallAtK,
    reciprocalRank,
    ndcgAtK: ideal === 0 ? 1 : dcg / ideal,
    missed: recallCase.relevant.filter((path) => !topK.includes(path)),
  };
}

export async function evaluateRecall(
  search: (query: string, limit: number) => Promise<ReuseCandidate[]>,
  cases: readonly RecallCase[],
  k = 5,
): Promise<RecallReport> {
  const results: RecallCaseResult[] = [];
  for (const recallCase of cases) {
    const candidates = await search(recallCase.query, k);
    results.push(
      scoreCase(
        recallCase,
        candidates.map((candidate) => candidate.path),
        k,
      ),
    );
  }
  const mean = (pick: (result: RecallCaseResult) => number): number =>
    results.length === 0
      ? 0
      : results.reduce((sum, result) => sum + pick(result), 0) / results.length;
  return {
    k,
    cases: results,
    meanRecallAtK: mean((result) => result.recallAtK),
    meanReciprocalRank: mean((result) => result.reciprocalRank),
    meanNdcgAtK: mean((result) => result.ndcgAtK),
  };
}

export function formatRecallReport(report: RecallReport): string {
  const lines = [
    `recall@${report.k}=${report.meanRecallAtK.toFixed(3)} MRR=${report.meanReciprocalRank.toFixed(3)} nDCG@${report.k}=${report.meanNdcgAtK.toFixed(3)} (${report.cases.length} queries)`,
  ];
  for (const result of report.cases) {
    const mark = result.missed.length === 0 ? "ok  " : "MISS";
    lines.push(
      `${mark} recall=${result.recallAtK.toFixed(2)} rr=${result.reciprocalRank.toFixed(2)} "${result.query}" -> ${result.retrieved.join(", ") || "(none)"}` +
        (result.missed.length ? ` missed: ${result.missed.join(", ")}` : ""),
    );
  }
  return lines.join("\n");
}

/**
 * Labeled fixture corpus shared by the test gate and the recall script:
 * English + Chinese queries over small single-responsibility modules,
 * including near-duplicate distractors (invoice vs billing vs tax).
 */
export const RECALL_FIXTURE_FILES: Record<string, string> = {
  "invoice.ts":
    "/** Calculate invoice totals, tax, and line item amounts. */\nexport function invoiceTotal(lines: readonly number[]): number { return lines.reduce((s, l) => s + l, 0); }\n",
  "billing.ts":
    "/** 发票税额计算，支持多行明细与折扣。 */\nexport function invoiceTax(lines: readonly number[]): number { return lines.length; }\n",
  "theme.ts":
    "/** Resolve the active color theme and glass translucency. */\nexport function resolveTheme(preference: string): string { return preference; }\n",
  "auth.ts":
    "/** Verify session tokens and refresh expired credentials. */\nexport function verifySessionToken(token: string): boolean { return token.length > 0; }\n",
  "cache.ts":
    "/** LRU cache with TTL eviction for parsed documents. */\nexport class DocumentCache { get(key: string): string | null { return key ? null : null; } }\n",
  "retry.ts":
    "/** Exponential backoff retry for flaky network requests. */\nexport async function retryWithBackoff<T>(fn: () => Promise<T>): Promise<T> { return fn(); }\n",
  "csv.ts":
    "/** Parse CSV rows with quoted fields and escaped commas. */\nexport function parseCsv(text: string): string[][] { return text.split('\\n').map((r) => r.split(',')); }\n",
  "i18n.ts":
    "/** 界面文案翻译与语言切换。 */\nexport function translateMessage(key: string): string { return key; }\n",
  "queue.ts":
    "/** 任务队列，支持优先级与取消。 */\nexport class TaskQueue { enqueue(task: string): void { void task; } }\n",
  "markdown.ts":
    "/** Render markdown to sanitized HTML with code highlighting. */\nexport function renderMarkdown(source: string): string { return source; }\n",
};

export const RECALL_FIXTURE_CASES: RecallCase[] = [
  { query: "calculate invoice tax totals", relevant: ["src/invoice.ts", "src/billing.ts"] },
  { query: "发票 税额 明细", relevant: ["src/billing.ts"] },
  { query: "color theme glass", relevant: ["src/theme.ts"] },
  { query: "session token expired credentials", relevant: ["src/auth.ts"] },
  { query: "LRU cache TTL eviction", relevant: ["src/cache.ts"] },
  { query: "retry flaky network backoff", relevant: ["src/retry.ts"] },
  { query: "parse CSV quoted fields", relevant: ["src/csv.ts"] },
  { query: "界面 文案 翻译 语言", relevant: ["src/i18n.ts"] },
  { query: "任务 队列 优先级 取消", relevant: ["src/queue.ts"] },
  { query: "markdown HTML code highlighting", relevant: ["src/markdown.ts"] },
];
