import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  assertIntegrationBaselines,
  createImplementationWorkspace,
  disposeImplementationWorkspace,
  withProjectWriteLock,
} from "./workspace";

const roots: string[] = [];

function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "jin-workspace-test-"));
  roots.push(root);
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, ".jin", "cache"), { recursive: true });
  writeFileSync(join(root, "src", "counter.ts"), "export const count = 0;\n");
  writeFileSync(join(root, ".jin", "wal.jsonl"), "private ledger\n");
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("implementation workspace", () => {
  it("keeps agent edits private and excludes Jin's ledger", async () => {
    const root = fixture();
    const workspace = await createImplementationWorkspace(root);
    try {
      expect(existsSync(join(workspace, ".jin"))).toBe(false);
      writeFileSync(join(workspace, "src", "counter.ts"), "export const count = 1;\n");
      expect(readFileSync(join(root, "src", "counter.ts"), "utf8")).toContain("= 0");
    } finally {
      await disposeImplementationWorkspace(workspace);
    }
    expect(existsSync(workspace)).toBe(false);
  });

  it("excludes symlinks and build directories from the snapshot", async () => {
    const root = fixture();
    mkdirSync(join(root, "dist"), { recursive: true });
    writeFileSync(join(root, "dist", "bundle.js"), "built\n");
    symlinkSync(join(root, "src", "counter.ts"), join(root, "src", "link.ts"));
    const workspace = await createImplementationWorkspace(root);
    try {
      expect(existsSync(join(workspace, "dist"))).toBe(false);
      expect(existsSync(join(workspace, "src", "link.ts"))).toBe(false);
      expect(existsSync(join(workspace, "src", "counter.ts"))).toBe(true);
    } finally {
      await disposeImplementationWorkspace(workspace);
    }
  });

  it("excludes nested package build output and coverage, keeps source build dirs", async () => {
    const root = fixture();
    mkdirSync(join(root, "packages", "web", "dist"), { recursive: true });
    mkdirSync(join(root, "packages", "web", "coverage"), { recursive: true });
    mkdirSync(join(root, "packages", "web", "src", "build"), { recursive: true });
    writeFileSync(join(root, "packages", "web", "package.json"), JSON.stringify({ name: "web" }));
    writeFileSync(join(root, "packages", "web", "dist", "index.html"), "stale");
    writeFileSync(join(root, "packages", "web", "coverage", "lcov.info"), "stale");
    writeFileSync(join(root, "packages", "web", "src", "build", "helper.ts"), "export {};");
    const workspace = await createImplementationWorkspace(root);
    try {
      expect(existsSync(join(workspace, "packages", "web", "dist"))).toBe(false);
      expect(existsSync(join(workspace, "packages", "web", "coverage"))).toBe(false);
      expect(existsSync(join(workspace, "packages", "web", "src", "build", "helper.ts"))).toBe(
        true,
      );
    } finally {
      await disposeImplementationWorkspace(workspace);
    }
  });
  it("rejects an already-aborted copy instead of leaving a partial workspace", async () => {
    const root = fixture();
    const controller = new AbortController();
    controller.abort();
    await expect(createImplementationWorkspace(root, controller.signal)).rejects.toThrow();
  });

  it("serializes concurrent final integrations", async () => {
    const root = fixture();
    const order: number[] = [];
    const signal = new AbortController().signal;
    const first = withProjectWriteLock(root, signal, async () => {
      order.push(1);
      await new Promise((resolve) => setTimeout(resolve, 150));
      order.push(2);
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const second = withProjectWriteLock(root, signal, () => {
      order.push(3);
    });
    await Promise.all([first, second]);
    expect(order).toEqual([1, 2, 3]);
  });

  it("clears corrupt and pid-reused stale locks, and names lock+pid on timeout (P2)", async () => {
    const root = fixture();
    const lockPath = join(root, ".jin", "cache", "implementation-write.lock");
    const signal = new AbortController().signal;
    const old = new Date(Date.now() - 10 * 60_000);
    // Corrupt lock content, old mtime: must not wait out the full deadline.
    writeFileSync(lockPath, "not json{");
    utimesSync(lockPath, old, old);
    await expect(withProjectWriteLock(root, signal, () => "ok")).resolves.toBe("ok");
    // Pid reuse: owner pid is alive (this process) but lock is long stale.
    writeFileSync(lockPath, JSON.stringify({ token: "x", pid: process.pid }));
    utimesSync(lockPath, old, old);
    await expect(withProjectWriteLock(root, signal, () => "ok2")).resolves.toBe("ok2");
    // Fresh lock held by a live pid: timeout error names path and pid.
    writeFileSync(lockPath, JSON.stringify({ token: "y", pid: process.pid }));
    await expect(
      withProjectWriteLock(root, signal, () => "never", { timeoutMs: 300 }),
    ).rejects.toThrow(new RegExp(`implementation-write\\.lock.*${process.pid}`, "s"));
  });

  it("rejects stale file baselines instead of overwriting another agent", () => {
    const edit = {
      path: "src/counter.ts",
      absolute: "/tmp/src/counter.ts",
      content: "export const count = 1;\n",
      originalExists: true,
      originalContent: "export const count = 0;\n",
    };
    expect(() =>
      assertIntegrationBaselines([edit], () => ({
        exists: true,
        content: "export const count = 2;\n",
      })),
    ).toThrow(/Implementation conflict.*src\/counter\.ts/);
  });
});

describe("monorepo isolation workspace", () => {
  it("symlinks nested package node_modules instead of copying them", async () => {
    const root = fixture();
    mkdirSync(join(root, "packages", "ui", "src"), { recursive: true });
    mkdirSync(join(root, "packages", "ui", "node_modules", "dep"), { recursive: true });
    mkdirSync(join(root, "node_modules", "rootdep"), { recursive: true });
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "root" }));
    writeFileSync(join(root, "packages", "ui", "package.json"), JSON.stringify({ name: "@x/ui" }));
    writeFileSync(join(root, "packages", "ui", "src", "Button.tsx"), "export {};\n");
    writeFileSync(
      join(root, "packages", "ui", "node_modules", "dep", "index.js"),
      "module.exports=1;\n",
    );
    writeFileSync(join(root, "node_modules", "rootdep", "index.js"), "module.exports=2;\n");
    const workspace = await createImplementationWorkspace(root);
    try {
      const nested = join(workspace, "packages", "ui", "node_modules");
      expect(lstatSync(nested).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(nested, "dep", "index.js"), "utf8")).toContain("=1");
      expect(lstatSync(join(workspace, "node_modules")).isSymbolicLink()).toBe(true);
      expect(existsSync(join(workspace, "packages", "ui", "src", "Button.tsx"))).toBe(true);
    } finally {
      await disposeImplementationWorkspace(workspace);
    }
    // Disposal must not delete through the symlinks into the real project.
    expect(existsSync(join(root, "packages", "ui", "node_modules", "dep", "index.js"))).toBe(true);
    expect(existsSync(join(root, "node_modules", "rootdep", "index.js"))).toBe(true);
  });
});
