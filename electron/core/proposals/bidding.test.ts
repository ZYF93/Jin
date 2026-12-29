import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { formatBidding, runBidding, settleBidding, type BidAcceptance } from "./bidding";
function gitRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "jin-bid-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "-q");
  git("config", "core.autocrlf", "false");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  writeFileSync(join(root, "a.txt"), "base\n");
  git("add", ".");
  git("commit", "-qm", "base");
  return root;
}
const acceptance = (passed: boolean, score: number, insertions: number): BidAcceptance => ({
  passed,
  score,
  checks: [{ name: "tests", passed }],
  diffStat: { files: 1, insertions, deletions: 0 },
  tokens: 1000,
  ms: 10,
});
describe("D36 multi-proposal bidding", () => {
  it("runs candidates in parallel worktrees, ranks, settles losers away", async () => {
    const root = gitRepo();
    try {
      const outcome = await runBidding({
        root,
        task: "fix thing",
        candidates: [
          { id: "a", strategy: "minimal" },
          { id: "b", strategy: "rewrite" },
          { id: "c", strategy: "broken" },
        ],
        implement: async (candidate, worktree) => {
          writeFileSync(join(worktree, `${candidate.id}.txt`), candidate.id);
        },
        accept: async (candidate) =>
          candidate.id === "a"
            ? acceptance(true, 0.9, 10)
            : candidate.id === "b"
              ? acceptance(true, 0.9, 900)
              : acceptance(false, 0.5, 5),
      });
      expect(outcome.winner?.candidate.id).toBe("a"); // same score, smaller diff wins
      expect(formatBidding(outcome)).toContain("winner: a");
      await expect(settleBidding({ root, outcome, pickId: "c" })).rejects.toThrow(/did not pass/);
      const settled = await settleBidding({ root, outcome, pickId: "a" });
      expect(settled.removed).toHaveLength(2);
      const worktrees = execFileSync("git", ["worktree", "list"], { cwd: root }).toString();
      expect(worktrees).toContain("fix-thing-a");
      expect(worktrees).not.toContain("fix-thing-b");
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe("M15 bidding guards", () => {
  it("duplicate candidate ids are refused before any worktree work", async () => {
    const root = gitRepo();
    try {
      await expect(
        runBidding({
          root,
          task: "fix thing",
          candidates: [
            { id: "a", strategy: "one" },
            { id: "a", strategy: "two" },
          ],
          implement: async () => undefined,
          accept: async () => acceptance(true, 1, 1),
        }),
      ).rejects.toThrow(/duplicate bid candidate id/);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("token budget stops unstarted candidates; settle is retryable", async () => {
    const root = gitRepo();
    try {
      const outcome = await runBidding({
        root,
        task: "fix thing",
        candidates: [
          { id: "a", strategy: "one" },
          { id: "b", strategy: "two" },
          { id: "c", strategy: "three" },
        ],
        concurrency: 1,
        tokenBudget: 1500,
        implement: async () => undefined,
        accept: async () => acceptance(true, 0.9, 10),
      });
      // a spends 1000, b spends 1000 (crossing), c never starts.
      expect(outcome.results.find((r) => r.candidate.id === "c")?.error).toContain("budget");
      const settled = await settleBidding({ root, outcome, pickId: "a" });
      expect(settled.failed).toEqual([]);
      expect(settled.removed).toHaveLength(1); // c never started (budget), only b had a worktree
      // Retrying settle converges: already-removed losers are not errors.
      const again = await settleBidding({ root, outcome, pickId: "a" });
      expect(again.failed).toEqual([]);
      expect(again.winner.candidate.id).toBe("a");
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
