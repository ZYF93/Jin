import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { canonicalExistingPath } from "../canonical-path";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import {
  dirtyPorcelainLines,
  parseWorktreeList,
  uniqueWorktreeSlug,
  WorktreeError,
  WorktreeService,
  worktreeBranch,
  worktreeSlug,
  type GitRunner,
} from "./worktree";

// Canonical tmp base: a literal "/home/dev/repo" is rewritten by the
// service's realpath canonicalization on macOS (/home is a firmlink to
// /System/Volumes/Data/home), so the fake root must start canonical.
// Native, not plain realpathSync: plain keeps the Windows 8.3 spelling
// (RUNNER~1) while the service canonicalises natively to the long form
// git registers (runneradmin), so expectations built from the short
// form missed the created path on the Windows runner.
const ROOT = join(canonicalExistingPath(tmpdir()), "jin-dev", "repo");
const WORKTREES = join(dirname(ROOT), "repo-jin-worktrees");

function fakeGit(handlers: Record<string, string>): { run: GitRunner; calls: string[][] } {
  const calls: string[][] = [];
  let listOverride: string | null = null;
  const run: GitRunner = async (_root, args) => {
    calls.push(args);
    const key = args.slice(0, 2).join(" ");
    if (key === "worktree remove") {
      // Stateful: a removed worktree leaves subsequent listings, like
      // real git — remove() now verifies the registration is gone.
      const target = args[args.length - 1];
      const current = listOverride ?? handlers["worktree list"] ?? "";
      listOverride = current
        .split("\n\n")
        .filter((block) => !block.startsWith(`worktree ${target}`))
        .join("\n\n");
    }
    const stdout =
      key === "worktree list" && listOverride !== null
        ? listOverride
        : (handlers[key] ?? handlers[args[0]] ?? "");
    // show-ref --verify fails (code 1) when the branch does not exist;
    // a handler entry for it means "branch exists".
    if (args[0] === "show-ref" && handlers[key] === undefined && handlers[args[0]] === undefined) {
      return { stdout: "", stderr: "", code: 1 };
    }
    return { stdout, stderr: "", code: 0 };
  };
  return { run, calls };
}

const LIST = [
  `worktree ${ROOT}`,
  "HEAD abcdef1234567890",
  "branch refs/heads/main",
  "",
  `worktree ${join(WORKTREES, "fix-login")}`,
  "HEAD 1234567890abcdef",
  "branch refs/heads/jin/fix-login",
  "",
  `worktree ${join(dirname(ROOT), "detached")}`,
  "HEAD 9999999999999999",
  "detached",
  "",
].join("\n");

describe("worktreeSlug / branch", () => {
  it("slugifies task text and falls back for empty input", () => {
    expect(worktreeSlug("Fix Login Redirect!")).toBe("fix-login-redirect");
    expect(worktreeSlug("修复登录")).toBe("task");
    expect(worktreeBranch("fix-login")).toBe("jin/fix-login");
  });

  it("rejects traversal slugs", () => {
    expect(() => worktreeBranch("../evil")).toThrow(WorktreeError);
  });
});

describe("parseWorktreeList", () => {
  it("parses main, branch and detached entries", () => {
    const entries = parseWorktreeList(LIST, ROOT);
    expect(entries).toHaveLength(3);
    expect(entries[0]).toMatchObject({ branch: "main", isMain: true });
    expect(entries[1]).toMatchObject({ branch: "jin/fix-login", isMain: false });
    expect(entries[2]).toMatchObject({ branch: null, detached: true });
  });
});

describe("WorktreeService", () => {
  it("creates a worktree on a new jin/ branch outside the repo", async () => {
    const { run, calls } = fakeGit({ "worktree list": LIST });
    const service = new WorktreeService(ROOT, run);
    const created = await service.create({ slug: "add-cache" });
    expect(created.path).toBe(join(WORKTREES, "add-cache"));
    expect(calls).toContainEqual([
      "worktree",
      "add",
      "-b",
      "jin/add-cache",
      join(WORKTREES, "add-cache"),
      "HEAD",
    ]);
  });

  it("canonicalises a root spelled through a symlinked ancestor (8.3 class)", async () => {
    // The Windows form of this is an 8.3 short name (RUNNER~1) for a
    // root git registers in long form (runneradmin): the service must
    // create, report and recognise the worktree in ONE canonical
    // spelling whichever spelling the caller or git used.
    const root = mkdtempSync(join(tmpdir(), "jin-worktree-alias-"));
    try {
      mkdirSync(join(root, "real", "repo"), { recursive: true });
      symlinkSync(join(root, "real"), join(root, "alias"));
      const canonicalBase = join(canonicalExistingPath(join(root, "real")), "repo-jin-worktrees");
      const listViaAlias = [
        `worktree ${join(root, "alias", "repo")}`,
        "HEAD abcdef1234567890",
        "branch refs/heads/main",
        "",
        `worktree ${join(root, "alias", "repo-jin-worktrees", "add-cache")}`,
        "HEAD 1234567890abcdef",
        "branch refs/heads/jin/add-cache",
        "",
      ].join("\n");
      const { run, calls } = fakeGit({ "worktree list": listViaAlias });
      const service = new WorktreeService(join(root, "alias", "repo"), run);
      const entries = await service.list();
      expect(entries[0]?.isMain).toBe(true);
      const created = await service.create({ slug: "fresh-task" });
      expect(created.path).toBe(join(canonicalBase, "fresh-task"));
      expect(calls).toContainEqual([
        "worktree",
        "add",
        "-b",
        "jin/fresh-task",
        join(canonicalBase, "fresh-task"),
        "HEAD",
      ]);
      // A worktree git lists under the alias spelling is already
      // registered, not a fresh path to create over.
      await expect(service.create({ slug: "add-cache" })).rejects.toMatchObject({
        code: "already-exists",
      });
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("refuses a base directory inside the repository", async () => {
    const { run } = fakeGit({});
    const service = new WorktreeService(ROOT, run);
    await expect(
      service.create({ slug: "x", baseDir: `${ROOT}/.jin/worktrees` }),
    ).rejects.toMatchObject({ code: "inside-repo" });
  });

  it("refuses a branch already checked out elsewhere", async () => {
    const { run } = fakeGit({ "worktree list": LIST });
    const service = new WorktreeService(ROOT, run);
    await expect(service.create({ slug: "fix-login" })).rejects.toMatchObject({
      code: "already-exists",
    });
  });

  it("refuses to remove the main worktree or a dirty one without force", async () => {
    const dirty: GitRunner = async (_root, args) => {
      if (args[0] === "worktree") return { stdout: LIST, stderr: "", code: 0 };
      return { stdout: " M src/a.ts\n", stderr: "", code: 0 };
    };
    const service = new WorktreeService(ROOT, dirty);
    await expect(service.remove(ROOT)).rejects.toMatchObject({ code: "is-main" });
    await expect(service.remove("fix-login")).rejects.toMatchObject({ code: "dirty" });
  });

  it("refuses removal when only ignored files would be deleted", async () => {
    const ignored: GitRunner = async (_root, args) => {
      if (args[0] === "worktree") return { stdout: LIST, stderr: "", code: 0 };
      expect(args).toContain("--ignored=matching");
      return { stdout: "!! .env\n", stderr: "", code: 0 };
    };
    const service = new WorktreeService(ROOT, ignored);
    await expect(service.remove("fix-login")).rejects.toMatchObject({ code: "dirty" });
  });

  it("refuses removal when git status itself fails", async () => {
    const broken: GitRunner = async (_root, args) => {
      if (args[0] === "worktree") return { stdout: LIST, stderr: "", code: 0 };
      return { stdout: "", stderr: "fatal: not a git repository", code: 128 };
    };
    const service = new WorktreeService(ROOT, broken);
    await expect(service.remove("fix-login")).rejects.toMatchObject({ code: "git-failed" });
  });

  it("sees through a symlinked base directory into the repo", () => {
    const root = mkdtempSync(join(tmpdir(), "jin-worktree-"));
    try {
      mkdirSync(join(root, "repo", "nested"), { recursive: true });
      symlinkSync(join(root, "repo", "nested"), join(root, "link"));
      const { run } = fakeGit({});
      const service = new WorktreeService(join(root, "repo"), run);
      expect(() => service.pathFor("x", join(root, "link"))).toThrowError(
        expect.objectContaining({ code: "inside-repo" }),
      );
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("force-removes a dirty worktree and keeps the branch", async () => {
    const { run, calls } = fakeGit({ "worktree list": LIST });
    const service = new WorktreeService(ROOT, run);
    await service.remove("fix-login", { force: true });
    expect(calls).toContainEqual(["worktree", "remove", "--force", join(WORKTREES, "fix-login")]);
    expect(calls.flat()).not.toContain("branch");
  });
});

describe("H12 worktree self-lock / slug reuse", () => {
  it("ignored .jin/cache does not count as dirty; other work does", () => {
    expect(dirtyPorcelainLines("!! .jin/cache/\n!! .jin/cache/worktree-task.json\n")).toEqual([]);
    expect(dirtyPorcelainLines(" M src/a.ts\n!! .jin/cache/\n")).toEqual([" M src/a.ts"]);
    expect(dirtyPorcelainLines("!! node_modules/\n")).toEqual(["!! node_modules/"]);
    expect(dirtyPorcelainLines(" M .jin/cache/tracked.json\n")).toHaveLength(1);
  });

  it("unique slug skips kept branches and Windows-separator paths", () => {
    expect(uniqueWorktreeSlug("fix-login", [], ["jin/fix-login"])).toBe("fix-login-2");
    expect(uniqueWorktreeSlug("fix-login", ["C:\\dev\\repo-jin-worktrees\\fix-login"], [])).toBe(
      "fix-login-2",
    );
    expect(uniqueWorktreeSlug("fresh", [], ["jin/other"])).toBe("fresh");
  });

  it("create reports already-exists when the kept branch remains", async () => {
    const { run } = fakeGit({ "worktree list": LIST, "show-ref --verify": "abc" });
    const service = new WorktreeService(ROOT, run);
    await expect(service.create({ slug: "fix-login" })).rejects.toMatchObject({
      code: "already-exists",
    });
  });
});
