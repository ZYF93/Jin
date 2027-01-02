import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import type { RetainedImplementation } from "../agent/implementation-pipeline";
import {
  loadRetained,
  MAX_RETAINED_EDITS_BYTES,
  prepareRetainedForPersist,
  pruneRetained,
  retainedPath,
  writeRetained,
} from "./retained-store";

let cacheDir: string;

beforeEach(() => {
  cacheDir = join(tmpdir(), `jin-retained-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(cacheDir, { recursive: true });
});

afterEach(() => {
  if (existsSync(cacheDir))
    rmSync(cacheDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function entry(overrides: Partial<RetainedImplementation> = {}): RetainedImplementation {
  return {
    versionId: "v1",
    stage: "acceptance-call",
    reason: "429 rate limited",
    projectChecks: [{ name: "test", status: "pass", detail: "ok" }],
    edits: [
      {
        path: "src/a.ts",
        content: "export const a = 2;\n",
        originalExists: true,
        originalContent: "export const a = 1;\n",
      },
    ],
    summary: "did the thing",
    notes: [],
    warnings: [],
    reacceptOnly: true,
    retainedAt: new Date().toISOString(),
    ...overrides,
  };
}

describe("retained-store persistence", () => {
  it("round-trips edits + evidence through disk (restart recovery)", () => {
    writeRetained(cacheDir, [entry()]);
    const loaded = loadRetained(cacheDir);
    expect(loaded.corrupt).toBeUndefined();
    expect(loaded.entries).toHaveLength(1);
    expect(loaded.entries[0]?.edits[0]?.content).toBe("export const a = 2;\n");
    expect(loaded.entries[0]?.reason).toBe("429 rate limited");
    expect(loaded.entries[0]?.reacceptOnly).toBe(true);
  });

  it("round-trips check evidence artifacts through disk", () => {
    const hash = "a".repeat(64);
    writeRetained(cacheDir, [
      entry({
        projectChecks: [
          {
            name: "browser: /",
            status: "fail",
            detail: "console error: boom",
            artifacts: [{ kind: "screenshot", path: ".jin/cache/shot.png", hash }],
          },
        ],
      }),
    ]);
    const loaded = loadRetained(cacheDir);
    expect(loaded.entries[0]?.projectChecks[0]?.artifacts).toEqual([
      { kind: "screenshot", path: ".jin/cache/shot.png", hash },
    ]);
  });

  it("writing an empty set removes only Jin's retained file", () => {
    writeRetained(cacheDir, [entry()]);
    writeFileSync(join(cacheDir, "chat.json"), "{}", "utf8");
    writeRetained(cacheDir, []);
    expect(existsSync(retainedPath(cacheDir))).toBe(false);
    expect(readFileSync(join(cacheDir, "chat.json"), "utf8")).toBe("{}");
  });

  it("corrupt file is backed up, reported, and left untouched", () => {
    writeFileSync(retainedPath(cacheDir), "{not json", "utf8");
    const loaded = loadRetained(cacheDir);
    expect(loaded.entries).toEqual([]);
    expect(loaded.corrupt?.backup).toMatch(/^retained\.json\.corrupt-.*\.bak$/);
    expect(readFileSync(retainedPath(cacheDir), "utf8")).toBe("{not json");
    const backup = readdirSync(cacheDir).find((name) => name.includes(".corrupt-"));
    expect(backup).toBeTruthy();
    expect(readFileSync(join(cacheDir, backup as string), "utf8")).toBe("{not json");
  });

  it("structurally invalid entries (unsafe edit path) count as corrupt, never seeded", () => {
    const bad = entry({
      edits: [{ path: "../escape.ts", content: "x", originalExists: false, originalContent: "" }],
    });
    writeFileSync(
      retainedPath(cacheDir),
      JSON.stringify({ version: 1, savedAt: new Date().toISOString(), entries: [bad] }),
      "utf8",
    );
    const loaded = loadRetained(cacheDir);
    expect(loaded.entries).toEqual([]);
    expect(loaded.corrupt).toBeTruthy();
  });

  it("a newer format version is preserved, not downgraded by this build", () => {
    writeFileSync(
      retainedPath(cacheDir),
      JSON.stringify({ version: 99, savedAt: new Date().toISOString(), entries: [] }),
      "utf8",
    );
    const loaded = loadRetained(cacheDir);
    expect(loaded.corrupt).toBeTruthy();
    expect(readFileSync(retainedPath(cacheDir), "utf8")).toContain('"version":99');
  });
});

describe("pruneRetained (WAL alignment + expiry + count cap)", () => {
  const now = Date.now();
  const statusOf = (map: Record<string, string>) => (id: string) => map[id];

  it("keeps pending/approved, drops cancelled/rolled_back/implemented/missing", () => {
    const entries = ["keep", "cancel", "rollback", "done", "gone"].map((id) =>
      entry({ versionId: id }),
    );
    const { kept, dropped } = pruneRetained(entries, {
      now,
      versionStatus: statusOf({
        keep: "pending_implementation",
        cancel: "cancelled",
        rollback: "rolled_back",
        done: "verified",
      }),
    });
    expect(kept.map((e) => e.versionId)).toEqual(["keep"]);
    expect(dropped.map((d) => `${d.versionId}:${d.reason}`)).toEqual([
      "cancel:cancelled",
      "rollback:rolled_back",
      "done:verified",
      "gone:missing",
    ]);
  });

  it("keeps post-commit conformance evidence for an implemented version, drops verified", () => {
    const evidenceOnly = entry({
      versionId: "landed",
      stage: "conformance",
      edits: [],
      reacceptOnly: false,
    });
    const withEdits = entry({ versionId: "staged", stage: "conformance" });
    const verified = entry({
      versionId: "done",
      stage: "conformance",
      edits: [],
      reacceptOnly: false,
    });
    const { kept, dropped } = pruneRetained([evidenceOnly, withEdits, verified], {
      now,
      versionStatus: statusOf({
        landed: "implemented",
        staged: "implemented",
        done: "verified",
      }),
    });
    expect(kept.map((e) => e.versionId)).toEqual(["landed"]);
    expect(dropped.map((d) => d.versionId).sort()).toEqual(["done", "staged"]);
  });

  it("expires entries older than the retention window", () => {
    const old = entry({
      retainedAt: new Date(now - 31 * 24 * 60 * 60 * 1000).toISOString(),
    });
    const { kept, dropped } = pruneRetained([old], {
      now,
      versionStatus: () => "pending_implementation",
    });
    expect(kept).toEqual([]);
    expect(dropped[0]?.reason).toBe("expired");
  });

  it("caps the number of retained versions, newest first", () => {
    const entries = Array.from({ length: 25 }, (_, i) =>
      entry({
        versionId: `v${i}`,
        retainedAt: new Date(now - i * 1000).toISOString(),
      }),
    );
    const { kept, dropped } = pruneRetained(entries, {
      now,
      versionStatus: () => "pending_implementation",
    });
    expect(kept).toHaveLength(20);
    expect(kept[0]?.versionId).toBe("v0");
    expect(dropped.every((d) => d.reason === "over-count")).toBe(true);
  });
});

describe("prepareRetainedForPersist (size cap degradation)", () => {
  it("degrades oversized edits to evidence-only and says so on the entry", () => {
    const big = entry({
      edits: [
        {
          path: "src/big.ts",
          content: "x".repeat(MAX_RETAINED_EDITS_BYTES + 1),
          originalExists: false,
          originalContent: "",
        },
      ],
    });
    const { entries, degraded } = prepareRetainedForPersist([big]);
    expect(degraded).toEqual(["v1"]);
    expect(entries[0]?.edits).toEqual([]);
    expect(entries[0]?.reacceptOnly).toBe(false);
    expect(entries[0]?.editsDropped?.bytes).toBeGreaterThan(MAX_RETAINED_EDITS_BYTES);
    // Evidence survives the degradation.
    expect(entries[0]?.reason).toBe("429 rate limited");
  });

  it("keeps edits under the cap untouched", () => {
    const { entries, degraded } = prepareRetainedForPersist([entry()]);
    expect(degraded).toEqual([]);
    expect(entries[0]?.edits).toHaveLength(1);
    expect(entries[0]?.editsDropped).toBeUndefined();
  });
});
