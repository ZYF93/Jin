/**
 * Git churn collection for architecture health (item 38): commits and
 * line churn per file over a trailing window, via one bounded
 * `git log --numstat`. Injectable runner for tests; a non-git project
 * yields empty churn with the reason, never invented numbers.
 */
import { execFile } from "node:child_process";
import type { ChurnEntry } from "../../../shared/arch-health";

export type ChurnRunner = (
  root: string,
  args: string[],
) => Promise<{ stdout: string; code: number; stderr: string }>;

export const defaultChurnRunner: ChurnRunner = (root, args) =>
  new Promise((resolve) => {
    execFile(
      "git",
      ["-C", root, ...args],
      {
        encoding: "utf8",
        timeout: 30_000,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, GIT_PAGER: "cat", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
      },
      (error, stdout, stderr) => {
        const rawCode = error ? (error as { code?: number | string }).code : undefined;
        resolve({
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
          code: error ? (typeof rawCode === "number" ? rawCode : 1) : 0,
        });
      },
    );
  });

/** Parse `git log --numstat --format=commit` output into per-file churn. */
export function parseGitChurn(stdout: string): ChurnEntry[] {
  const byPath = new Map<string, ChurnEntry>();
  const seenInCommit = new Set<string>();
  for (const line of stdout.split("\n")) {
    if (line.startsWith("commit")) {
      seenInCommit.clear();
      continue;
    }
    const match = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line);
    if (!match) continue;
    // Rename rows look like `old => new` or `dir/{old => new}/file`.
    let path = match[3]!.trim();
    const brace = /^(.*)\{[^}]*=>\s*([^}]*)\}(.*)$/.exec(path);
    if (brace) path = `${brace[1]}${brace[2]}${brace[3]}`.replace(/\/{2,}/g, "/");
    else if (path.includes(" => ")) path = path.split(" => ").pop()!.trim();
    if (!path || path.startsWith(".jin/")) continue;
    const entry = byPath.get(path) ?? { path, commits: 0, additions: 0, deletions: 0 };
    if (!seenInCommit.has(path)) {
      entry.commits += 1;
      seenInCommit.add(path);
    }
    entry.additions += match[1] === "-" ? 0 : Number(match[1]);
    entry.deletions += match[2] === "-" ? 0 : Number(match[2]);
    byPath.set(path, entry);
  }
  return [...byPath.values()].sort((a, b) => b.commits - a.commits);
}

export async function collectGitChurn(
  root: string,
  options: { days?: number; maxCommits?: number; run?: ChurnRunner } = {},
): Promise<{ churn: ChurnEntry[]; warning: string | null }> {
  const run = options.run ?? defaultChurnRunner;
  const days = Math.max(1, Math.min(730, options.days ?? 90));
  const maxCommits = Math.max(1, Math.min(5_000, options.maxCommits ?? 1_000));
  const result = await run(root, [
    "-c",
    "core.quotePath=false",
    "log",
    `--since=${days}.days.ago`,
    `--max-count=${maxCommits}`,
    "--numstat",
    "--format=commit %H",
    "--no-merges",
  ]);
  if (result.code !== 0) {
    return {
      churn: [],
      warning: `Git churn unavailable: ${result.stderr.trim().split("\n")[0] ?? "not a git repository"}`,
    };
  }
  return { churn: parseGitChurn(result.stdout), warning: null };
}
