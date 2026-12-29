# WAL history: decisions that cannot be rewritten

[简体中文](wal-decisions.zh-CN.md)

The format is specified in [wal.md](wal.md). This document records the
**historical decisions** behind it — the choices that are already baked
into existing `.jin/wal.jsonl` files in the wild and therefore cannot
be changed by editing code. Changing any of them is a migration that
must read the old history forever, not a rewrite of it.

## The WAL is append-only; history is never rewritten

- Records are content-addressed (`hash` over the canonical record) and
  causally linked (`parents`). Editing or deleting a past record breaks
  its hash, orphans its children, and diverges every clone that already
  merged it. There is no "fix the old record" operation, in the app or
  by hand.
- Corrections are **new records**: a wrong approval is superseded by a
  `cancelled` / `rolled_back` decision, a wrong structure by a new op
  in a new version. Rejected versions stay in history forever and are
  simply never applied by the fold.
- The only whole-file rewrite allowed is the Git merge driver, and it
  writes the deterministic **union** of both sides — it never drops,
  edits, or reorders semantically (order comes from `parents` + HLC).
- Schema evolution is additive, or ships a migration that rebuilds the
  snapshot **from** the old WAL. The WAL itself is not migrated. The
  `document` node kind (for document projects) was added exactly this
  way: old WALs without it fold unchanged, new WALs may contain it, and
  every enum that validates node kinds must accept it — a validator
  that lags the writer rejects history the writer already produced.

## Decisions already in the data

- **One intent per version; approval binds the change set.**
  `decision.diffHash` covers intent + ordered ops + touches.
  `baseHash`/`targetHash` are audit metadata (what the reviewer saw),
  so a merge that moves the global snapshot warns instead of failing
  when the change set is still disjoint.
- **Agents never append decisions.** The main process writes the
  decision after user approval. `signature` is a placeholder for a real
  signature scheme; existing records carry placeholder values and a
  future scheme must verify old records as "unsigned", not invalid.
- **Constraint changes are WAL records** (`t: "constraint"`) even though
  the rules live in `.jin/constraints.json`, so rule history merges
  with everything else instead of being an unrecorded side edit.
- **SQLite is disposable.** It is a materialization of the WAL and can
  be deleted and rebuilt; the reverse is never true.
- **Secrets never go into `.jin/`.** If one ever does (a user pastes a
  key into a goal, say), the remedy is to rotate the secret — the WAL
  cannot be scrubbed without breaking every hash and clone. Purging is
  a repository-level history rewrite (filter-repo + force-push + every
  clone re-cloned), a human decision outside the app, never an app
  feature.

## Retired panel stubs: removed

The retired panels (`SettingsDialog`, `GitPanel`, `ConstraintPanel`)
once survived as empty stubs (`export {}`) because the snapshot push
channel used to publish this repository cannot delete remote files.
That is no longer the state of the tree: `SettingsDialog.tsx` and
`GitPanel.tsx` have been deleted locally, `ConstraintPanel.tsx` never
existed in this tree, and nothing imports any of the three names
(`builder-config.test.ts` guards both facts). Settings live in
`SettingsPage` / `SettingsSections`, git in `GitPage`.

One caveat remains for whoever publishes the deletion: it must reach
the remote through a channel that can actually delete files (a normal
`git push` of the deletion). Publishing through the snapshot channel
alone would leave the remote stubs in place, and a later snapshot
taken from the remote could resurrect them locally. Once the deletion
is on the remote, this section is pure history and can be dropped.
