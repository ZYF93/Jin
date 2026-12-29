import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  checkpointRef,
  createCheckpoint,
  releaseCheckpoint,
  restoreCheckpoint,
} from "./checkpoint";

const roots: string[] = [];

function git(root: string, args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });
}

function makeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "jin-checkpoint-"));
  roots.push(root);
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, ".jin", "cache"), { recursive: true });
  writeFileSync(join(root, ".jin", ".gitignore"), "cache/\n", "utf8");
  writeFileSync(join(root, ".jin", "wal.jsonl"), "{}\n", "utf8");
  writeFileSync(join(root, ".gitignore"), "*.log\n", "utf8");
  writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n", "utf8");
  git(root, ["init", "-q"]);
  git(root, ["config", "core.autocrlf", "false"]);
  git(root, ["config", "user.email", "test@example.com"]);
  git(root, ["config", "user.name", "tester"]);
  git(root, ["add", "src/a.ts", ".gitignore"]);
  git(root, ["commit", "-q", "-m", "v1"]);
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// Git-heavy tests: tier the timeout like session.checkpoints.test.ts.
describe("checkpoint v2", { timeout: 15_000 }, () => {
  it("pins the snapshot under refs/jin/checkpoints and includes untracked files", async () => {
    const root = makeRepo();
    writeFileSync(join(root, "src", "a.ts"), "export const a = 2;\n", "utf8");
    writeFileSync(join(root, "notes.txt"), "untracked\n", "utf8");
    const hash = await createCheckpoint(root, "jin: test");
    expect(hash).toBeTruthy();
    // Pinned: gc cannot collect it while the ref exists.
    expect(git(root, ["rev-parse", checkpointRef(hash as string)]).trim()).toBe(hash);
    // Untracked file is in the snapshot; .jin is not.
    const tree = git(root, ["ls-tree", "-r", "--name-only", hash as string]);
    expect(tree).toContain("notes.txt");
    expect(tree).not.toContain(".jin/wal.jsonl");
    // Real index and HEAD untouched by checkpointing.
    expect(git(root, ["status", "--porcelain"])).toContain("?? notes.txt");
    expect(git(root, ["log", "-1", "--format=%s"]).trim()).toBe("v1");
  });

  it("restore is truly reversible: deletes created files, revives deleted, reverts modified", async () => {
    const root = makeRepo();
    writeFileSync(join(root, "keep.txt"), "before\n", "utf8");
    const hash = await createCheckpoint(root, "jin: test");
    expect(hash).toBeTruthy();
    // Implementation turn: modify, delete, create (incl. nested), stage one.
    writeFileSync(join(root, "src", "a.ts"), "export const a = 3;\n", "utf8");
    rmSync(join(root, "keep.txt"));
    mkdirSync(join(root, "src", "new"), { recursive: true });
    writeFileSync(join(root, "src", "new", "b.ts"), "export const b = 1;\n", "utf8");
    writeFileSync(join(root, "staged.txt"), "staged\n", "utf8");
    git(root, ["add", "staged.txt", "src/a.ts"]);
    // Ignored + .jin files created after must survive.
    writeFileSync(join(root, "debug.log"), "ignored\n", "utf8");
    writeFileSync(join(root, ".jin", "wal.jsonl"), '{"after":true}\n', "utf8");

    const result = await restoreCheckpoint(root, hash as string);
    expect(readFileSync(join(root, "src", "a.ts"), "utf8")).toBe("export const a = 1;\n");
    expect(readFileSync(join(root, "keep.txt"), "utf8")).toBe("before\n");
    expect(existsSync(join(root, "src", "new", "b.ts"))).toBe(false);
    expect(existsSync(join(root, "src", "new"))).toBe(false);
    expect(existsSync(join(root, "staged.txt"))).toBe(false);
    expect(result.deleted).toBe(2);
    expect(result.deletedPaths).toContain("src/new/b.ts");
    expect(existsSync(join(root, "debug.log"))).toBe(true);
    expect(readFileSync(join(root, ".jin", "wal.jsonl"), "utf8")).toBe('{"after":true}\n');
    // Index matches the snapshot: nothing staged from the undone turn.
    expect(git(root, ["diff", "--cached", "--name-only"]).trim()).toBe("");
  });

  it("checkpoints a clean tree so created files can still be undone", async () => {
    const root = makeRepo();
    const hash = await createCheckpoint(root, "jin: clean");
    expect(hash).toBeTruthy();
    writeFileSync(join(root, "created.ts"), "export {};\n", "utf8");
    const result = await restoreCheckpoint(root, hash as string);
    expect(existsSync(join(root, "created.ts"))).toBe(false);
    expect(result.deleted).toBe(1);
  });

  it("legacy stash checkpoints restore captured files without deleting newer ones", async () => {
    const root = makeRepo();
    writeFileSync(join(root, "src", "a.ts"), "export const a = 2;\n", "utf8");
    const legacy = git(root, ["stash", "create", "old"]).trim();
    expect(legacy).toBeTruthy();
    writeFileSync(join(root, "src", "a.ts"), "export const a = 3;\n", "utf8");
    writeFileSync(join(root, "pre-existing-untracked.txt"), "mine\n", "utf8");
    const result = await restoreCheckpoint(root, legacy);
    expect(readFileSync(join(root, "src", "a.ts"), "utf8")).toBe("export const a = 2;\n");
    expect(existsSync(join(root, "pre-existing-untracked.txt"))).toBe(true);
    expect(result.deleted).toBe(0);
    expect(result.warnings.join(" ")).toMatch(/Legacy checkpoint/);
  });

  it("releaseCheckpoint drops the pin; non-repo returns null", async () => {
    const root = makeRepo();
    const hash = await createCheckpoint(root, "jin: test");
    expect(await releaseCheckpoint(root, hash as string)).toBe(true);
    expect(() =>
      git(root, ["rev-parse", "--verify", "-q", checkpointRef(hash as string)]),
    ).toThrow();
    const plain = mkdtempSync(join(tmpdir(), "jin-notrepo-"));
    roots.push(plain);
    expect(await createCheckpoint(plain)).toBeNull();
  });

  it("forged v2 trailer does not delete files; index snapshot is a pinned parent", async () => {
    const root = makeRepo();
    const hash = await createCheckpoint(root, "jin: test");
    expect(hash).toBeTruthy();
    // Index snapshot is reachable from the checkpoint (parent), not just
    // named in a trailer, so gc cannot collect it separately.
    const parents = git(root, ["log", "-1", "--format=%P", hash as string])
      .trim()
      .split(/\s+/);
    expect(parents.length).toBeGreaterThanOrEqual(2);
    // Forge a v2-looking commit by hand.
    writeFileSync(join(root, "src", "a.ts"), "export const a = 9;\n", "utf8");
    git(root, ["add", "src/a.ts"]);
    const tree = git(root, ["write-tree"]).trim();
    const forged = git(root, [
      "commit-tree",
      tree,
      "-m",
      "fake\n\nJin-Checkpoint: v2\nJin-Checkpoint-Prefix: \n",
    ]).trim();
    writeFileSync(join(root, "mine.txt"), "keep me\n", "utf8");
    const result = await restoreCheckpoint(root, forged);
    expect(existsSync(join(root, "mine.txt"))).toBe(true);
    expect(result.deleted).toBe(0);
    expect(result.warnings.join(" ")).toMatch(/not pinned/);
  });

  it("restore never deletes a credential file made non-ignored after capture", async () => {
    const root = makeRepo();
    writeFileSync(join(root, ".gitignore"), "*.log\n.env\n", "utf8");
    const hash = await createCheckpoint(root, "jin: test");
    // Implementation un-ignores .env and the user has a real one.
    writeFileSync(join(root, ".gitignore"), "*.log\n", "utf8");
    writeFileSync(join(root, ".env"), "REAL_SECRET=1\n", "utf8");
    writeFileSync(join(root, "created.ts"), "export {};\n", "utf8");
    const result = await restoreCheckpoint(root, hash as string);
    expect(existsSync(join(root, ".env"))).toBe(true);
    expect(existsSync(join(root, "created.ts"))).toBe(false);
    expect(result.warnings.join(" ")).toMatch(/credential file/);
  });
});
