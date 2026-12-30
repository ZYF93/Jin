import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isValidBranchName } from "../../../shared/git";

/**
 * Parallel worktree core service (item 8).
 *
 * Jin's implementation runs are serialized behind one operation slot and one
 * isolated snapshot workspace. Worktrees are the missing primitive for
 * parallel work: each task gets a real git worktree on its own branch, so
 * several implementations (or a human + Jin) can proceed without sharing a
 * dirty tree, and results merge through ordinary git.
 *
 * This is the core service only — no UI/IPC yet. Every git invocation goes
 * through an injectable runner so tests never touch a real repository, and
 * every path is validated before it reaches git:
 *
 * - worktrees live under a base directory (default: a sibling
 *   `<repo>-jin-worktrees/`), never inside the main working tree, where the
 *   scanner and `git status` would trip over a nested checkout;
 * - slugs and branch names are validated, so a task title can never become
 *   a path traversal or a git flag;
 * - removal refuses the main worktree and, unless forced, a dirty one.
 */

export interface GitRunResult {
  stdout: string;
  stderr: string;
  code: number;
}

export type GitRunner = (root: string, args: string[]) => Promise<GitRunResult>;

export const defaultGitRunner: GitRunner = (root, args) =>
  new Promise((resolvePromise) => {
    execFile(
      "git",
      ["-c", "core.quotePath=false", "-C", root, ...args],
      {
        cwd: root,
        encoding: "utf8",
        timeout: 60_000,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, GIT_PAGER: "cat", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
      },
      (error, stdout, stderr) => {
        const rawCode = error ? (error as { code?: number | string }).code : undefined;
        resolvePromise({
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
          code: error ? (typeof rawCode === "number" ? rawCode : 1) : 0,
        });
      },
    );
  });

export interface WorktreeInfo {
  path: string;
  /** Short HEAD commit, or null for a bare/detached entry without one. */
  head: string | null;
  /** Branch name without `refs/heads/`, or null when detached/bare. */
  branch: string | null;
  bare: boolean;
  detached: boolean;
  locked: boolean;
  /** True for the repository's main working tree (never removable here). */
  isMain: boolean;
}

export class WorktreeError extends Error {
  constructor(
    message: string,
    readonly code:
      | "invalid-slug"
      | "invalid-branch"
      | "inside-repo"
      | "already-exists"
      | "not-found"
      | "is-main"
      | "dirty"
      | "git-failed",
  ) {
    super(message);
    this.name = "WorktreeError";
  }
}

/** Filesystem- and branch-safe slug from arbitrary task text. */
export function worktreeSlug(text: string): string {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  return slug || "task";
}

const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export function assertWorktreeSlug(slug: string): void {
  if (!SLUG_PATTERN.test(slug) || slug.includes("..")) {
    throw new WorktreeError(`Invalid worktree slug: ${slug}`, "invalid-slug");
  }
}

/**
 * First free slug for a task (H12): a slug is taken when a registered
 * worktree path ends with it (either separator — Windows paths broke
 * the old `endsWith("/"+slug)` check) OR when its `jin/<slug>` branch
 * already exists (removal keeps the branch, so re-creating the same
 * title used to fail on the branch with no rename retry).
 */
export function uniqueWorktreeSlug(
  baseSlug: string,
  existingPaths: readonly string[],
  existingBranches: readonly string[],
): string {
  const takenPaths = new Set(
    existingPaths.map((path) => path.replace(/\\/g, "/").replace(/\/+$/, "").split("/").pop()),
  );
  const takenBranches = new Set(existingBranches);
  let slug = baseSlug || "task";
  for (
    let suffix = 2;
    takenPaths.has(slug) || takenBranches.has(worktreeBranch(slug));
    suffix += 1
  ) {
    slug = `${baseSlug || "task"}-${suffix}`;
  }
  return slug;
}

/**
 * Porcelain lines that count as dirty for removal. Jin's own ignored
 * `.jin/cache/` (worktree-task.json, usage, checkpoints…) is exempt
 * (H12): Jin writes it into every worktree it opens, so counting it
 * made non-force removal impossible — a self-lock. Tracked/modified
 * files under .jin/cache still count; only ignored (`!!`) cache
 * entries are Jin's disposable state.
 */
export function dirtyPorcelainLines(porcelain: string): string[] {
  return porcelain
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .filter((line) => {
      if (!line.startsWith("!! ")) return true;
      const path = line.slice(3).trim().replace(/\\/g, "/").replace(/^"|"$/g, "");
      return !(path === ".jin/cache" || path === ".jin/cache/" || path.startsWith(".jin/cache/"));
    });
}

/** Default branch for a Jin worktree: `jin/<slug>`. */
export function worktreeBranch(slug: string): string {
  assertWorktreeSlug(slug);
  return `jin/${slug}`;
}

/** Default base: sibling of the repo, `<repo>-jin-worktrees/`. */
export function defaultWorktreeBase(root: string): string {
  const absolute = resolve(root);
  return join(dirname(absolute), `${basename(absolute)}-jin-worktrees`);
}

/**
 * Canonical form for path comparison: resolve symlinks on the deepest
 * existing ancestor (the leaf may not exist yet), so a base directory
 * that is a symlink INTO the repo is recognised as inside it.
 */
function canonicalPath(path: string): string {
  const absolute = resolve(path);
  const suffix: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      // .native expands 8.3 short names (RUNNER~1 -> runneradmin):
      // plain realpathSync keeps the short form, git registers the
      // long form, and samePath then missed a registered worktree so
      // remove() reported not-found while git still listed it
      // (run 52750651583). Windows realpath may also return a \\?\ long-path prefix git does
      // not recognise as the registered worktree path.
      const real = realpathSync.native(current).replace(/^\\\\\?\\/, "");
      return join(real, ...suffix);
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      suffix.unshift(basename(current));
      current = parent;
    }
  }
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(canonicalPath(parent), canonicalPath(child));
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function samePath(a: string, b: string): boolean {
  const left = canonicalPath(a);
  const right = canonicalPath(b);
  // Windows paths are case-insensitive and git reports them with
  // forward slashes; a case/separator mismatch made remove() report
  // not-found for a registered worktree, which settle counted as
  // removed while git still listed it (run 52693528820).
  return process.platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/**
 * Parse `git worktree list --porcelain`. Entries are blank-line separated
 * blocks of `worktree <path>`, `HEAD <sha>`, `branch refs/heads/<name>`,
 * plus flag lines (`bare`, `detached`, `locked`, `prunable`).
 */
export function parseWorktreeList(porcelain: string, mainRoot: string): WorktreeInfo[] {
  const main = resolve(mainRoot);
  const result: WorktreeInfo[] = [];
  let current: WorktreeInfo | null = null;
  const flush = (): void => {
    if (current) result.push(current);
    current = null;
  };
  for (const line of porcelain.split("\n")) {
    if (!line.trim()) {
      flush();
      continue;
    }
    const space = line.indexOf(" ");
    const key = space >= 0 ? line.slice(0, space) : line;
    const value = space >= 0 ? line.slice(space + 1).trim() : "";
    if (key === "worktree") {
      flush();
      current = {
        path: value,
        head: null,
        branch: null,
        bare: false,
        detached: false,
        locked: false,
        isMain: samePath(value, main),
      };
    } else if (!current) {
      continue;
    } else if (key === "HEAD") {
      current.head = value ? value.slice(0, 12) : null;
    } else if (key === "branch") {
      current.branch = value.replace(/^refs\/heads\//, "") || null;
    } else if (key === "bare") {
      current.bare = true;
    } else if (key === "detached") {
      current.detached = true;
    } else if (key === "locked") {
      current.locked = true;
    }
  }
  flush();
  return result;
}

export interface CreateWorktreeInput {
  /** Task slug (see worktreeSlug); also names the directory. */
  slug: string;
  /** Branch to create/check out. Defaults to `jin/<slug>` (created new). */
  branch?: string;
  /** Start point for a new branch. Defaults to HEAD. */
  baseRef?: string;
  /** Check out an existing branch instead of creating one. */
  existingBranch?: boolean;
  /** Override the worktree base directory. Must stay outside the repo. */
  baseDir?: string;
}

export class WorktreeService {
  private readonly root: string;
  private readonly run: GitRunner;

  constructor(root: string, run: GitRunner = defaultGitRunner) {
    this.root = canonicalPath(root);
    this.run = run;
  }

  private async git(args: string[]): Promise<GitRunResult> {
    const result = await this.run(this.root, args);
    if (result.code !== 0) {
      throw new WorktreeError(
        result.stderr.trim() || result.stdout.trim() || `git ${args[0]} failed`,
        "git-failed",
      );
    }
    return result;
  }

  /** All local branch names (for slug de-duplication after removal). */
  async listBranches(): Promise<string[]> {
    const { stdout } = await this.git(["for-each-ref", "--format=%(refname:short)", "refs/heads"]);
    return stdout
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  }

  /**
   * Uncommitted entries in the MAIN tree (M11): a worktree branches
   * from HEAD, so these do not travel with it — callers must say so
   * instead of letting the user discover missing work in the new tree.
   */
  async mainTreeChangeCount(): Promise<number> {
    const status = await this.run(this.root, ["status", "--porcelain"]);
    if (status.code !== 0) return 0;
    return dirtyPorcelainLines(status.stdout).length;
  }

  async list(): Promise<WorktreeInfo[]> {
    const { stdout } = await this.git(["worktree", "list", "--porcelain"]);
    return parseWorktreeList(stdout, this.root);
  }

  /** Path a slug would occupy, without creating anything. */
  pathFor(slug: string, baseDir?: string): string {
    assertWorktreeSlug(slug);
    const base = canonicalPath(baseDir ?? defaultWorktreeBase(this.root));
    if (isInside(this.root, base)) {
      throw new WorktreeError(
        `Worktree base ${base} is inside the repository; nested checkouts break scanning and git status.`,
        "inside-repo",
      );
    }
    return join(base, slug);
  }

  async create(input: CreateWorktreeInput): Promise<WorktreeInfo> {
    const path = this.pathFor(input.slug, input.baseDir);
    const branch = input.branch ?? worktreeBranch(input.slug);
    if (!isValidBranchName(branch)) {
      throw new WorktreeError(`Invalid branch name: ${branch}`, "invalid-branch");
    }
    if (existsSync(path)) {
      throw new WorktreeError(`Worktree path already exists: ${path}`, "already-exists");
    }
    if (
      input.baseRef !== undefined &&
      (input.baseRef.startsWith("-") || /[\s\0]/.test(input.baseRef) || !input.baseRef)
    ) {
      // A baseRef is a positional commit-ish; a leading dash would be
      // parsed by git as an option.
      throw new WorktreeError(`Invalid base ref: ${input.baseRef}`, "invalid-branch");
    }
    const existing = await this.list();
    if (existing.some((entry) => samePath(entry.path, path))) {
      throw new WorktreeError(`Worktree already registered: ${path}`, "already-exists");
    }
    if (existing.some((entry) => entry.branch === branch)) {
      throw new WorktreeError(
        `Branch ${branch} is already checked out in another worktree.`,
        "already-exists",
      );
    }
    if (!input.existingBranch) {
      // A kept branch from a removed same-title worktree (H12) must be a
      // clear already-exists, not an opaque git failure; callers rename
      // via uniqueWorktreeSlug.
      const probe = await this.run(this.root, [
        "show-ref",
        "--verify",
        "--quiet",
        `refs/heads/${branch}`,
      ]);
      if (probe.code === 0) {
        throw new WorktreeError(
          `Branch ${branch} already exists (kept from a removed worktree); pick a different slug or check it out explicitly.`,
          "already-exists",
        );
      }
    }
    const args = input.existingBranch
      ? ["worktree", "add", path, branch]
      : ["worktree", "add", "-b", branch, path, input.baseRef ?? "HEAD"];
    await this.git(args);
    const created = (await this.list()).find((entry) => samePath(entry.path, path));
    return (
      created ?? {
        path,
        head: null,
        branch,
        bare: false,
        detached: false,
        locked: false,
        isMain: false,
      }
    );
  }

  /**
   * Remove a worktree by path or slug. Refuses the main tree always and a
   * dirty tree unless `force` — parallel work must never vanish silently.
   * The branch is kept (merging/deleting it is a separate decision).
   */
  async remove(
    pathOrSlug: string,
    options: { force?: boolean; baseDir?: string } = {},
  ): Promise<void> {
    const path = SLUG_PATTERN.test(pathOrSlug)
      ? this.pathFor(pathOrSlug, options.baseDir)
      : canonicalPath(pathOrSlug);
    if (samePath(path, this.root)) {
      throw new WorktreeError("Refusing to remove the main worktree.", "is-main");
    }
    const entry = (await this.list()).find((item) => samePath(item.path, path));
    if (!entry) {
      throw new WorktreeError(`No worktree registered at ${path}.`, "not-found");
    }
    if (entry.isMain) {
      throw new WorktreeError("Refusing to remove the main worktree.", "is-main");
    }
    if (entry.locked && !options.force) {
      throw new WorktreeError(`Worktree ${path} is locked; unlock or force-remove.`, "dirty");
    }
    if (!options.force) {
      // --ignored=matching is essential: plain porcelain hides ignored
      // files (.env, local config, build state), and `git worktree
      // remove` deletes them without complaint. They count as dirty
      // here so removal never silently destroys them.
      const status = await this.run(path, ["status", "--porcelain", "--ignored=matching"]);
      if (status.code !== 0) {
        throw new WorktreeError(
          status.stderr.trim() || `git status failed in ${path}; refusing to remove blind.`,
          "git-failed",
        );
      }
      const dirty = dirtyPorcelainLines(status.stdout);
      if (dirty.length > 0) {
        throw new WorktreeError(
          `Worktree ${path} has uncommitted or ignored files (${dirty
            .slice(0, 5)
            .join(
              "; ",
            )}${dirty.length > 5 ? "; …" : ""}); commit, stash, move them, or force-remove.`,
          "dirty",
        );
      }
    }
    await this.git(["worktree", "remove", ...(options.force ? ["--force"] : []), entry.path]);
    // Never report removal git did not perform: if the worktree is
    // still registered, surface it instead of letting callers count
    // a phantom removal.
    const remaining = (await this.list()).find((item) => samePath(item.path, path));
    if (remaining) {
      throw new WorktreeError(
        `git worktree remove reported success but ${path} is still registered.`,
        "git-failed",
      );
    }
  }

  /** Drop registrations whose directories were deleted by hand. */
  async prune(): Promise<void> {
    await this.git(["worktree", "prune"]);
  }
}
