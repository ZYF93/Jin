import { execFile, spawn } from "node:child_process";
import { lstatSync, mkdtempSync, rmSync, rmdirSync } from "node:fs";
import { canonicalExistingPath, isPathInside } from "../canonical-path";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Pre-implementation checkpoints (v2): a full working-tree snapshot pinned
 * under `refs/jin/checkpoints/<hash>` so `git gc` cannot collect it while
 * the checkpoint is still offered as an undo path.
 *
 * How it differs from the old `git stash create` checkpoint:
 * - Untracked (non-ignored) files are included, not just tracked edits.
 *   The snapshot is built with a throwaway index (`GIT_INDEX_FILE` in the
 *   OS temp dir): `git add -A` into that index, `git write-tree`, then
 *   `git commit-tree`. HEAD, the real index and the working tree are
 *   never touched, and a clean tree still checkpoints (so undo can delete
 *   files the implementation created even when it started clean).
 * - `.jin/` is excluded from the snapshot and from restore. The WAL and
 *   config live there; reverting them would erase the very history the
 *   rollback is about to append to. Ignored files are likewise neither
 *   captured nor deleted (build output, `.env`, caches): restore is
 *   truly reversible over the non-ignored tree, and says so.
 * - Restore deletes files created after the checkpoint (non-ignored,
 *   inside the project prefix) and restores the worktree from the
 *   snapshot plus the index from a separate index snapshot (a second
 *   commit named in a trailer), so `git status` afterwards matches the
 *   pre-turn state exactly — untracked stays untracked, staged stays
 *   staged, and the implementation does not linger in the index.
 *   HEAD never moves.
 * - The commit carries a `Jin-Checkpoint: v2` trailer. Legacy stash
 *   checkpoints have no trailer and restore with the old, non-deleting
 *   behaviour plus a warning — they never captured untracked files, so
 *   deleting "new" files for them would delete pre-existing work.
 * - Pinning writes into the user's repository namespace
 *   (`refs/jin/checkpoints/*`). Those refs are local-only by default
 *   (not pushed/fetched unless the user configures refspecs for them),
 *   are capped at the newest {@link MAX_PINNED_CHECKPOINTS}, and can be
 *   released with {@link releaseCheckpoint}. Empty directories are not
 *   captured (Git cannot represent them) and submodules are skipped with
 *   a warning; both are named limits, not silent gaps.
 */

export const CHECKPOINT_REF_PREFIX = "refs/jin/checkpoints/";
export const MAX_PINNED_CHECKPOINTS = 20;
const CHECKPOINT_TRAILER = "Jin-Checkpoint: v2";
const PREFIX_TRAILER = "Jin-Checkpoint-Prefix:";
const INDEX_TRAILER = "Jin-Checkpoint-Index-Commit:";

interface GitOptions {
  env?: NodeJS.ProcessEnv;
  /** Return stdout even on non-zero exit (for probes). */
  allowFailure?: boolean;
  input?: string;
}

async function git(root: string, args: string[], options: GitOptions = {}): Promise<string> {
  try {
    if (options.input !== undefined) {
      // execFile does not feed stdin; batch modes need spawn + end().
      return await new Promise<string>((resolvePromise, rejectPromise) => {
        const child = spawn("git", ["-C", root, ...args], {
          ...(options.env ? { env: options.env } : {}),
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
        });
        child.on("error", (error) => {
          clearTimeout(timer);
          rejectPromise(error);
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          if (code === 0 || options.allowFailure) resolvePromise(stdout);
          else rejectPromise(new Error(`git ${args[0]} exited with code ${code}`));
        });
        child.stdin.end(options.input);
      });
    }
    const { stdout } = await execFileAsync("git", ["-C", root, ...args], {
      timeout: 60_000,
      maxBuffer: 16 * 1024 * 1024,
      ...(options.env ? { env: options.env } : {}),
    });
    return stdout;
  } catch (error) {
    if (options.allowFailure) {
      const stdout = (error as { stdout?: string }).stdout;
      return typeof stdout === "string" ? stdout : "";
    }
    throw error;
  }
}

async function repoLayout(root: string): Promise<{ toplevel: string; prefix: string } | null> {
  try {
    const inside = (await git(root, ["rev-parse", "--is-inside-work-tree"])).trim();
    if (inside !== "true") return null;
    const out = await git(root, ["rev-parse", "--show-toplevel", "--show-prefix"]);
    const [toplevel, prefix = ""] = out.split("\n");
    if (!toplevel) return null;
    return { toplevel: toplevel.trim(), prefix: prefix.trim() };
  } catch {
    return null;
  }
}

/** Ref that pins a checkpoint commit against garbage collection. */
export function checkpointRef(hash: string): string {
  return `${CHECKPOINT_REF_PREFIX}${hash.toLowerCase()}`;
}

async function pruneCheckpointRefs(toplevel: string, keepHash?: string): Promise<void> {
  const out = await git(
    toplevel,
    [
      "for-each-ref",
      "--sort=-creatordate",
      "--format=%(refname)",
      CHECKPOINT_REF_PREFIX.replace(/\/$/, ""),
    ],
    { allowFailure: true },
  );
  // Only refs Jin itself created (prefix + full hash) are prunable; a
  // user ref that merely lives under the prefix is never deleted. The
  // just-created checkpoint is always kept, even if clock skew or a
  // burst of same-second checkpoints sorts it past the cap.
  const keepRef = keepHash ? checkpointRef(keepHash) : null;
  const refs = out
    .split("\n")
    .map((line) => line.trim())
    .filter((ref) => new RegExp(`^${CHECKPOINT_REF_PREFIX}[0-9a-f]{40,64}$`).test(ref));
  let kept = 0;
  for (const ref of refs) {
    if (ref === keepRef || kept < MAX_PINNED_CHECKPOINTS) {
      kept += 1;
      continue;
    }
    await git(toplevel, ["update-ref", "-d", ref], { allowFailure: true });
  }
}

/**
 * Create a checkpoint of the current working tree (tracked edits, staged
 * edits, deletions and untracked non-ignored files) without touching
 * HEAD, the real index or the working directory. The commit is pinned
 * under `refs/jin/checkpoints/<hash>`. Returns the commit hash, or null
 * for a non-repository project / any Git failure (checkpointing is
 * best-effort and must not break the turn).
 */
export async function createCheckpoint(
  root: string,
  message = "jin checkpoint",
): Promise<string | null> {
  const layout = await repoLayout(root);
  if (!layout) return null;
  const indexDir = mkdtempSync(join(tmpdir(), "jin-checkpoint-index-"));
  try {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_INDEX_FILE: join(indexDir, "index"),
      // The checkpoint commit is Jin's, not the user's: a fixed identity
      // also keeps commit-tree working in repos with no user configured.
      GIT_AUTHOR_NAME: "Jin Checkpoint",
      GIT_AUTHOR_EMAIL: "jin-checkpoint@localhost",
      GIT_COMMITTER_NAME: "Jin Checkpoint",
      GIT_COMMITTER_EMAIL: "jin-checkpoint@localhost",
    };
    // Snapshot the project subtree only (root may be a subdirectory of
    // the repo); `.jin/` is Jin's own ledger and stays out (see header).
    await git(root, ["add", "-A", "--", ".", ":(exclude).jin"], { env });
    const tree = (await git(layout.toplevel, ["write-tree"], { env })).trim();
    if (!tree) return null;
    const head = (
      await git(layout.toplevel, ["rev-parse", "--verify", "-q", "HEAD"], {
        allowFailure: true,
      })
    ).trim();
    // Separate index snapshot: the worktree tree conflates staged and
    // unstaged, so restoring the index from it would turn untracked
    // files staged. write-tree on the real index captures it as-is;
    // unmerged entries make it fail, in which case restore falls back
    // to worktree-only and warns.
    let indexCommit = "";
    try {
      const realIndexEnv: NodeJS.ProcessEnv = { ...env };
      delete realIndexEnv.GIT_INDEX_FILE;
      const indexTree = (
        await git(layout.toplevel, ["write-tree"], {
          env: realIndexEnv,
        })
      ).trim();
      if (indexTree) {
        indexCommit = (
          await git(
            layout.toplevel,
            ["commit-tree", indexTree, "-m", "jin checkpoint index\n\nJin-Checkpoint-Index: v2\n"],
            { env },
          )
        ).trim();
      }
    } catch {
      indexCommit = "";
    }
    const subject = message.split("\n")[0]?.slice(0, 200) || "jin checkpoint";
    const fullMessage =
      `${subject}\n\n${CHECKPOINT_TRAILER}\n${PREFIX_TRAILER} ${layout.prefix}\n` +
      (indexCommit ? `${INDEX_TRAILER} ${indexCommit}\n` : "");
    // The index snapshot is a second parent, not just a trailer mention:
    // a trailer-only commit is unreachable and `git gc` collects it while
    // the checkpoint ref still pins the main commit, silently losing the
    // staged-state snapshot. As a parent it is pinned transitively.
    const parents = [head, indexCommit].filter(Boolean);
    const commitArgs = [
      "commit-tree",
      tree,
      ...parents.flatMap((parent) => ["-p", parent]),
      "-m",
      fullMessage,
    ];
    const hash = (await git(layout.toplevel, commitArgs, { env })).trim();
    if (!/^[0-9a-f]{40,64}$/i.test(hash)) return null;
    // Pin it. A pin failure still returns the hash (the object exists and
    // restore may work), but it is no longer GC-proof — say so loudly in
    // the log rather than pretending.
    try {
      await git(layout.toplevel, ["update-ref", checkpointRef(hash), hash]);
      await pruneCheckpointRefs(layout.toplevel, hash);
    } catch (error) {
      console.warn(
        `[jin] checkpoint ${hash.slice(0, 12)} could not be pinned under ` +
          `${checkpointRef(hash)}; git gc may collect it: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return hash;
  } catch {
    return null;
  } finally {
    rmSync(indexDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/**
 * Release a checkpoint's pinning ref. The commit becomes GC-eligible;
 * nothing else is touched. Safe to call for legacy checkpoints (no ref).
 */
export async function releaseCheckpoint(root: string, hash: string): Promise<boolean> {
  if (!/^[0-9a-f]{7,64}$/i.test(hash)) return false;
  const layout = await repoLayout(root);
  if (!layout) return false;
  try {
    // Resolve short hashes so the ref name matches the full-hash ref.
    const full = (
      await git(layout.toplevel, ["rev-parse", "--verify", "-q", `${hash}^{commit}`], {
        allowFailure: true,
      })
    ).trim();
    await git(layout.toplevel, ["update-ref", "-d", checkpointRef(full || hash)]);
    return true;
  } catch {
    return false;
  }
}

export interface RestoreResult {
  /** Checkpoint files written back to worktree + index. */
  restored: number;
  /** Files created after the checkpoint that restore deleted (v2 only). */
  deleted: number;
  /** Bounded list of deleted paths (project-relative). */
  deletedPaths: string[];
  warnings: string[];
}

const MAX_REPORTED_DELETED = 50;
const GIT_CHUNK = 200;

function isSafeRepoPath(path: string): boolean {
  if (!path || path.startsWith("/") || path.includes("\0")) return false;
  const segments = path.split("/");
  // Any .git segment (nested repo hooks included), not just the first.
  return !segments.includes("..") && !segments.includes(".git");
}

/** Credential files restore must never delete as "created after" extras:
 * an implementation that edits .gitignore to un-ignore .env would
 * otherwise make restore delete the user's real .env. */
function isProtectedFromDeletion(path: string): boolean {
  const base = (path.split("/").pop() ?? "").toLowerCase();
  if (/^\.env\.(?:example|sample|template|dist)$/.test(base)) return false;
  return (
    base === ".env" ||
    base.startsWith(".env.") ||
    [".npmrc", ".netrc", ".git-credentials", ".pypirc", "credentials.json"].includes(base) ||
    /\.(?:pem|key|p12|pfx|keystore)$/.test(base) ||
    /^id_(?:rsa|ed25519|ecdsa|dsa)$/.test(base)
  );
}

/** True when an existing parent component of `path` is a symlink escaping
 * the repo: deleting/restoring through it would touch files outside. */
function parentSymlinkEscapes(toplevel: string, path: string): boolean {
  const segments = path.split("/").slice(0, -1);
  let cursor = toplevel;
  for (const segment of segments) {
    cursor = join(cursor, segment);
    let stat;
    try {
      stat = lstatSync(cursor);
    } catch {
      return false; // missing tail will be created as real dirs
    }
    if (stat.isSymbolicLink()) {
      try {
        // Canonical both sides natively: toplevel comes from git in
        // long form, a symlink target may be spelled 8.3 or in
        // different case, and a spelling mismatch must not brand an
        // in-repo link an escape (or miss a real one).
        const real = canonicalExistingPath(cursor);
        if (!isPathInside(toplevel, real)) return true;
      } catch {
        return true; // broken symlink parent: do not write through it
      }
    }
  }
  return false;
}

async function gitChunked(toplevel: string, baseArgs: string[], paths: string[]): Promise<void> {
  for (let i = 0; i < paths.length; i += GIT_CHUNK) {
    await git(toplevel, [...baseArgs, "--", ...paths.slice(i, i + GIT_CHUNK)]);
  }
}

/**
 * Restore the working tree (and index) to a checkpoint. HEAD is left
 * untouched. For v2 checkpoints this is truly reversible over the
 * non-ignored tree: files created after the checkpoint are deleted,
 * deleted files come back, modified files revert. Ignored files and
 * `.jin/` are never touched. Legacy (stash) checkpoints restore their
 * captured files only and warn that newer files were kept.
 */
export async function restoreCheckpoint(root: string, hash: string): Promise<RestoreResult> {
  const layout = await repoLayout(root);
  if (!layout)
    throw new Error(
      "Git repository is unavailable (missing, corrupt, or ownership refused); checkpoint cannot be restored. See the Git page for the specific cause.",
    );
  if (!/^[0-9a-f]{7,64}$/i.test(hash)) throw new Error("Invalid checkpoint id.");
  const { toplevel } = layout;
  const full = (
    await git(toplevel, ["rev-parse", "--verify", "-q", `${hash}^{commit}`], {
      allowFailure: true,
    })
  ).trim();
  if (!full)
    throw new Error(`Checkpoint ${hash.slice(0, 12)} no longer exists in this repository.`);
  const warnings: string[] = [];

  const message = await git(toplevel, ["log", "-1", "--format=%B", full]);
  const claimsV2 = message.split("\n").some((line) => line.trim() === CHECKPOINT_TRAILER);
  const prefixLine = message.split("\n").find((line) => line.startsWith(PREFIX_TRAILER));
  const claimedPrefix = prefixLine?.slice(PREFIX_TRAILER.length).trim() ?? "";
  const indexLine = message.split("\n").find((line) => line.startsWith(INDEX_TRAILER));
  const claimedIndex = indexLine?.slice(INDEX_TRAILER.length).trim() ?? "";
  // A trailer is just commit-message text anyone (or any model with shell
  // access) can forge; v2 restore DELETES files, so it requires more:
  // the pinning ref Jin wrote must point at this commit, the author must
  // be the checkpoint identity, and the claimed prefix must be this
  // project's prefix. Anything else is treated as legacy (no deletion).
  let isV2 = false;
  if (claimsV2) {
    const pinned = (
      await git(toplevel, ["rev-parse", "--verify", "-q", checkpointRef(full)], {
        allowFailure: true,
      })
    ).trim();
    const author = (
      await git(toplevel, ["log", "-1", "--format=%an <%ae>", full], { allowFailure: true })
    ).trim();
    isV2 =
      pinned === full &&
      author === "Jin Checkpoint <jin-checkpoint@localhost>" &&
      claimedPrefix === layout.prefix;
    if (!isV2) {
      warnings.push(
        "Checkpoint claims the v2 trailer but is not pinned/attributed as a Jin " +
          "checkpoint for this project (forged trailer, pruned pin, or different " +
          "prefix): restored captured files only, nothing was deleted.",
      );
    }
  }
  const prefix = layout.prefix;
  // The index snapshot must be a parent of the checkpoint (pinned
  // transitively) carrying its own trailer; a trailer-only hash could
  // point at any commit in the repo.
  let indexCommit = "";
  if (isV2 && /^[0-9a-f]{40,64}$/i.test(claimedIndex)) {
    const parents = (
      await git(toplevel, ["log", "-1", "--format=%P", full], { allowFailure: true })
    )
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (parents.includes(claimedIndex)) {
      const indexMessage = await git(toplevel, ["log", "-1", "--format=%B", claimedIndex], {
        allowFailure: true,
      });
      if (indexMessage.split("\n").some((line) => line.trim() === "Jin-Checkpoint-Index: v2")) {
        indexCommit = claimedIndex;
      }
    }
    if (!indexCommit) {
      warnings.push(
        "Checkpoint index snapshot is not a pinned parent of the checkpoint; " +
          "the worktree was restored but staged state may differ.",
      );
    }
  }
  if (!claimsV2) {
    warnings.push(
      "Legacy checkpoint (created before untracked-file capture): files created " +
        "after it were kept, not deleted. Only captured files were restored.",
    );
  }

  // Checkpoint file set (repo-relative). Submodule gitlinks are skipped:
  // restoring them would need a submodule checkout, not a file restore.
  const treeOut = await git(toplevel, ["ls-tree", "-r", "-z", full]);
  const checkpointFiles: string[] = [];
  const checkpointBlobs: string[] = [];
  for (const entry of treeOut.split("\0").filter(Boolean)) {
    const tab = entry.indexOf("\t");
    if (tab < 0) continue;
    const meta = entry.slice(0, tab).split(" ");
    const path = entry.slice(tab + 1);
    if (meta[0] === "160000") {
      warnings.push(`Submodule ${path} was not restored (checkpoint skips gitlinks).`);
      continue;
    }
    if (!isSafeRepoPath(path)) {
      warnings.push(`Skipped unsafe checkpoint path: ${path}`);
      continue;
    }
    // `.jin/` is never part of a v2 snapshot; a legacy stash may contain
    // tracked .jin edits — restoring them would rewind the WAL. Skip.
    if (path === `${prefix}.jin` || path.startsWith(`${prefix}.jin/`)) continue;
    if (parentSymlinkEscapes(toplevel, path)) {
      warnings.push(`Skipped checkpoint path through an escaping symlink: ${path}`);
      continue;
    }
    checkpointFiles.push(path);
    if (meta[2]) checkpointBlobs.push(meta[2]);
  }
  const checkpointSet = new Set(checkpointFiles);
  // Corruption preflight BEFORE deleting anything: every blob restore is
  // about to write must exist. Discovering a missing object mid-restore,
  // after extras were already deleted, would compound the damage.
  for (let i = 0; i < checkpointBlobs.length; i += GIT_CHUNK) {
    const chunk = checkpointBlobs.slice(i, i + GIT_CHUNK);
    const checked = await git(toplevel, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], {
      allowFailure: true,
      input: `${chunk.join("\n")}\n`,
    });
    const lines = checked.split("\n").filter(Boolean);
    if (lines.length !== chunk.length || lines.some((line) => line.includes("missing"))) {
      throw new Error(
        "Checkpoint is corrupt (missing objects in the repository); " +
          "nothing was deleted or restored. Run git fsck for details.",
      );
    }
  }

  let deletedPaths: string[] = [];
  let deletablePaths: string[] = [];
  if (isV2) {
    // Current non-ignored file set inside the project prefix. Ignored
    // files are absent here by design and therefore survive restore.
    const currentOut = await git(root, [
      "ls-files",
      "-co",
      "--exclude-standard",
      "-z",
      "--full-name",
      "--",
      ".",
    ]);
    const extras = currentOut
      .split("\0")
      .filter(Boolean)
      .filter(
        (path) =>
          isSafeRepoPath(path) &&
          !checkpointSet.has(path) &&
          path !== `${prefix}.jin` &&
          !path.startsWith(`${prefix}.jin/`),
      );
    const deletable: string[] = [];
    deletablePaths = deletable;
    for (const path of extras) {
      const absolute = join(toplevel, ...path.split("/"));
      let stat;
      try {
        stat = lstatSync(absolute);
      } catch {
        continue; // In the index but already gone from disk.
      }
      if (stat.isDirectory()) {
        warnings.push(
          `Kept directory ${path} (submodule or nested repo) created after the checkpoint.`,
        );
        continue;
      }
      if (isProtectedFromDeletion(path)) {
        warnings.push(`Kept credential file ${path} (restore never deletes credential files).`);
        continue;
      }
      if (parentSymlinkEscapes(toplevel, path)) {
        warnings.push(`Kept ${path}: its parent is a symlink escaping the repository.`);
        continue;
      }
      deletable.push(path);
    }
    if (deletable.length > 0) {
      // Unstage first so a staged new file does not linger in the index
      // after its worktree copy is deleted.
      await gitChunked(
        toplevel,
        ["rm", "-f", "--cached", "--ignore-unmatch", "-q"],
        deletable,
      ).catch((error: unknown) => {
        warnings.push(
          `Could not unstage deleted files: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
      const prefixRoot = resolve(toplevel, ...prefix.split("/").filter(Boolean));
      for (const path of deletable) {
        const absolute = join(toplevel, ...path.split("/"));
        try {
          rmSync(absolute, { force: true });
          deletedPaths.push(path.slice(prefix.length));
        } catch (error) {
          warnings.push(
            `Could not delete ${path}: ${error instanceof Error ? error.message : String(error)}`,
          );
          continue;
        }
        // Prune directories left empty, up to (not including) the root.
        let dir = dirname(absolute);
        while (dir !== prefixRoot && dir.startsWith(`${prefixRoot}${sep}`)) {
          try {
            rmdirSync(dir);
          } catch {
            break;
          }
          dir = dirname(dir);
        }
      }
    }
  }

  if (checkpointFiles.length > 0) {
    // A checkpoint file whose path is now a directory (type change):
    // remove the directory so restore can write the file. Its contents
    // are post-checkpoint files; non-ignored ones were deleted above,
    // ignored ones inside are lost — name that in a warning.
    for (const path of checkpointFiles) {
      const absolute = join(toplevel, ...path.split("/"));
      try {
        const stat = lstatSync(absolute);
        if (stat.isDirectory() && !stat.isSymbolicLink()) {
          rmSync(absolute, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
          warnings.push(
            `Replaced directory ${path} with the checkpoint file (ignored files inside it were removed).`,
          );
        }
      } catch {
        // Missing is the normal case for a deleted file.
      }
    }
    try {
      await gitChunked(toplevel, ["restore", "--source", full, "--worktree"], checkpointFiles);
    } catch (error) {
      warnings.push(error instanceof Error ? error.message : String(error));
      // Fall back to checkout for older Git versions without `restore`.
      // Checkout also stages; the index fix-up below re-aligns it.
      await gitChunked(toplevel, ["checkout", full], checkpointFiles);
    }
  }

  if (isV2 && indexCommit && /^[0-9a-f]{40,64}$/i.test(indexCommit)) {
    // Re-align the index with its pre-turn snapshot over the union of
    // paths this restore touched. Paths outside the prefix and `.jin/`
    // are never touched.
    try {
      const indexOut = await git(toplevel, ["ls-tree", "-r", "-z", indexCommit]);
      const indexFiles = new Set<string>();
      for (const entry of indexOut.split("\0").filter(Boolean)) {
        const tab = entry.indexOf("\t");
        if (tab < 0) continue;
        const path = entry.slice(tab + 1);
        if (!path.startsWith(prefix)) continue;
        if (path === `${prefix}.jin` || path.startsWith(`${prefix}.jin/`)) continue;
        if (isSafeRepoPath(path)) indexFiles.add(path);
      }
      const union = new Set([...checkpointFiles, ...deletablePaths, ...indexFiles]);
      const stagedRestore = [...union].filter((path) => indexFiles.has(path));
      const unstage = [...union].filter((path) => !indexFiles.has(path));
      if (stagedRestore.length > 0) {
        await gitChunked(toplevel, ["restore", "--source", indexCommit, "--staged"], stagedRestore);
      }
      if (unstage.length > 0) {
        await gitChunked(toplevel, ["rm", "-f", "--cached", "--ignore-unmatch", "-q"], unstage);
      }
    } catch (error) {
      warnings.push(
        `Worktree restored but the index could not be re-aligned: ` +
          `${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } else if (isV2) {
    warnings.push(
      "Checkpoint has no index snapshot (unmerged index at capture); " +
        "the worktree was restored but staged state may differ.",
    );
  }

  return {
    restored: checkpointFiles.length,
    deleted: deletedPaths.length,
    deletedPaths: deletedPaths.slice(0, MAX_REPORTED_DELETED),
    warnings,
  };
}

/** Current short HEAD, used to show which commit a checkpoint belongs to. */
export async function currentCommit(root: string): Promise<string | null> {
  const layout = await repoLayout(root);
  if (!layout) return null;
  try {
    return (await git(layout.toplevel, ["rev-parse", "--short", "HEAD"])).trim() || null;
  } catch {
    return null;
  }
}
