import { uniqueWorktreeSlug, WorktreeError, WorktreeService, worktreeSlug } from "../git/worktree";
/**
 * Multi-proposal bidding (D36): N candidate implementations of the same
 * task run in parallel, each in its own git worktree/branch, each
 * acceptance-checked independently; the user (or a scoring rule) picks
 * one winner, losers' worktrees are removed but branches kept for audit.
 * The implementer and acceptor are injected — in production they are the
 * session's implementation pipeline + acceptance; in tests, fakes. This
 * module owns orchestration, scoring and cleanup, never model calls.
 */
export interface BidCandidate {
  id: string;
  /** Strategy label, e.g. model name or approach ("minimal", "rewrite"). */
  strategy: string;
}
export interface BidAcceptance {
  passed: boolean;
  /** 0..1 quality score from acceptance (tests, lint, review). */
  score: number;
  checks: Array<{ name: string; passed: boolean; detail?: string }>;
  diffStat: { files: number; insertions: number; deletions: number };
  tokens: number;
  ms: number;
}
export interface BidResult {
  candidate: BidCandidate;
  worktreePath: string;
  branch: string | null;
  acceptance: BidAcceptance | null;
  error: string | null;
  /** Ranking score; failed/errored bids rank below any passing bid. */
  rank: number;
}
export interface BiddingOutcome {
  task: string;
  results: BidResult[];
  /** Best passing bid, or null when none passed (never auto-pick a failure). */
  winner: BidResult | null;
}
export function rankBid(acceptance: BidAcceptance | null, error: string | null): number {
  if (error || !acceptance) return -1;
  if (!acceptance.passed) return acceptance.score * 0.1;
  // Passing bids: quality first, then smaller diff, then fewer tokens.
  const diffPenalty = Math.min(
    0.2,
    (acceptance.diffStat.insertions + acceptance.diffStat.deletions) / 5000,
  );
  const tokenPenalty = Math.min(0.1, acceptance.tokens / 1_000_000);
  return 1 + acceptance.score - diffPenalty - tokenPenalty;
}
export async function runBidding(input: {
  root: string;
  task: string;
  candidates: BidCandidate[];
  implement: (candidate: BidCandidate, worktreePath: string) => Promise<void>;
  accept: (candidate: BidCandidate, worktreePath: string) => Promise<BidAcceptance>;
  worktrees?: WorktreeService;
  concurrency?: number;
  /** Abort: no new candidate starts; in-flight ones settle as errors. */
  signal?: AbortSignal;
  /**
   * Token ceiling across candidates (M15): once recorded acceptance
   * tokens reach it, remaining candidates are not started. Without a
   * budget, N candidates is N unbounded implementation runs.
   */
  tokenBudget?: number;
}): Promise<BiddingOutcome> {
  if (input.candidates.length < 2) throw new Error("bidding needs at least 2 candidates");
  const ids = new Set<string>();
  for (const candidate of input.candidates) {
    if (ids.has(candidate.id)) throw new Error(`duplicate bid candidate id: ${candidate.id}`);
    ids.add(candidate.id);
  }
  const service = input.worktrees ?? new WorktreeService(input.root);
  const taskSlug = worktreeSlug(input.task).slice(0, 32) || "task";
  // Pre-assign unique slugs sequentially (M15): duplicate candidate ids
  // or a kept branch from an earlier bidding round used to collide
  // concurrently on the same slug/branch.
  const existing = await service.list().catch(() => []);
  const branches = await service.listBranches().catch(() => [] as string[]);
  const takenPaths = existing.map((entry) => entry.path);
  const takenBranches = [...branches];
  const slugById = new Map<string, string>();
  for (const candidate of input.candidates) {
    const slug = uniqueWorktreeSlug(
      `${taskSlug}-${worktreeSlug(candidate.id)}`.slice(0, 48),
      takenPaths,
      takenBranches,
    );
    slugById.set(candidate.id, slug);
    takenPaths.push(`/${slug}`);
    takenBranches.push(`jin/${slug}`);
  }
  const results: BidResult[] = [];
  const queue = [...input.candidates];
  let spentTokens = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const candidate = queue.shift();
      if (!candidate) return;
      const slug = slugById.get(candidate.id)!;
      if (input.signal?.aborted) {
        results.push({
          candidate,
          worktreePath: "",
          branch: null,
          acceptance: null,
          error: "bidding aborted before this candidate started",
          rank: rankBid(null, "aborted"),
        });
        continue;
      }
      if (input.tokenBudget !== undefined && spentTokens >= input.tokenBudget) {
        results.push({
          candidate,
          worktreePath: "",
          branch: null,
          acceptance: null,
          error: `bidding token budget exhausted (${spentTokens}/${input.tokenBudget}) before this candidate started`,
          rank: rankBid(null, "budget"),
        });
        continue;
      }
      let worktreePath = "";
      let branch: string | null = null;
      try {
        const created = await service.create({ slug });
        worktreePath = created.path;
        branch = created.branch;
        await input.implement(candidate, worktreePath);
        const acceptance = await input.accept(candidate, worktreePath);
        spentTokens += Math.max(0, acceptance.tokens || 0);
        results.push({
          candidate,
          worktreePath,
          branch,
          acceptance,
          error: null,
          rank: rankBid(acceptance, null),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        results.push({
          candidate,
          worktreePath,
          branch,
          acceptance: null,
          error: message,
          rank: rankBid(null, message),
        });
      }
    }
  };
  const lanes = Math.max(
    1,
    Math.min(input.concurrency ?? input.candidates.length, input.candidates.length),
  );
  await Promise.all(Array.from({ length: lanes }, () => worker()));
  results.sort((a, b) => b.rank - a.rank);
  const winner = results.find((r) => r.acceptance?.passed) ?? null;
  return { task: input.task, results, winner };
}
/**
 * Pick a winner explicitly (user choice overrides ranking): remove loser
 * worktrees (branches kept), keep the winner's worktree for merge/review.
 * Refuses to pick a bid that did not pass acceptance unless forced.
 */
export async function settleBidding(input: {
  root: string;
  outcome: BiddingOutcome;
  pickId: string;
  force?: boolean;
  worktrees?: WorktreeService;
}): Promise<{
  winner: BidResult;
  removed: string[];
  /** Losers that could not be removed; settle is retryable (M15). */
  failed: Array<{ path: string; error: string }>;
}> {
  const winner = input.outcome.results.find((r) => r.candidate.id === input.pickId);
  if (!winner) throw new Error(`unknown bid: ${input.pickId}`);
  if (!winner.acceptance?.passed && !input.force) {
    throw new Error(`bid ${input.pickId} did not pass acceptance; pass force to pick it anyway`);
  }
  const service = input.worktrees ?? new WorktreeService(input.root);
  const removed: string[] = [];
  const failed: Array<{ path: string; error: string }> = [];
  for (const result of input.outcome.results) {
    if (result === winner || !result.worktreePath) continue;
    try {
      await service.remove(result.worktreePath, { force: true });
      removed.push(result.worktreePath);
    } catch (error) {
      // Already gone (a previous settle attempt removed it) counts as
      // removed: retrying settle must converge, not die on not-found
      // with the winner never returned (M15).
      if (error instanceof WorktreeError && error.code === "not-found") {
        removed.push(result.worktreePath);
      } else {
        failed.push({
          path: result.worktreePath,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  return { winner, removed, failed };
}
export function formatBidding(outcome: BiddingOutcome): string {
  const lines = [`Bidding for: ${outcome.task}`];
  for (const result of outcome.results) {
    const a = result.acceptance;
    lines.push(
      `- ${result.candidate.id} (${result.candidate.strategy}) rank=${result.rank.toFixed(3)} ` +
        (result.error
          ? `ERROR ${result.error}`
          : a
            ? `${a.passed ? "PASS" : "FAIL"} score=${a.score.toFixed(2)} diff=+${a.diffStat.insertions}/-${a.diffStat.deletions} (${a.diffStat.files} files) tokens=${a.tokens}`
            : "no acceptance"),
    );
  }
  lines.push(
    outcome.winner ? `winner: ${outcome.winner.candidate.id}` : "winner: none passed acceptance",
  );
  return lines.join("\n");
}
