# Implementation checkpoints

[简体中文](checkpoints.zh-CN.md)

Before an approved implementation edits the project, Jin snapshots the
working tree so the turn can be undone / rolled back. The snapshot is a
Git commit pinned under `refs/jin/checkpoints/<hash>` (local-only refs;
not pushed or fetched unless you configure refspecs for them), capped
at the newest 20 pins. Pinning means `git gc` cannot collect a
checkpoint that undo still offers.

## What is captured

- Tracked edits, staged edits, deletions, and **untracked
  non-ignored files** — built with a throwaway index, so HEAD, your
  real index and the working tree are untouched while capturing.
- A clean tree still checkpoints, so files the implementation creates
  can be undone even when it started clean.
- The index is snapshotted separately, so restore reproduces the exact
  pre-turn `git status`: untracked stays untracked, staged stays staged.

## What restore does

Restore is truly reversible over the non-ignored tree: modified files
revert, deleted files come back, and **files created after the
checkpoint are deleted** (including unstaging them). HEAD never moves.

Never touched: `.jin/` (the WAL must not rewind under its own rollback
record), ignored files (build output, `.env`, caches — neither captured
nor deleted), empty directories (Git cannot represent them), and
submodules (skipped with a warning). If the project is a subdirectory
of a larger repo, only that subtree is captured and restored.

Checkpoints created by older Jin versions (`git stash create`, no
untracked capture, no pin) still restore their captured files, but
files created after them are kept and a warning says so — deleting
"new" files for them would delete work that predated the checkpoint.
