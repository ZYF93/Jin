import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import {
  CHECKPOINT_TTL_MS,
  MAX_CHECKPOINTS,
  checkpointsPath,
  loadCheckpoints,
  pruneCheckpoints,
  writeCheckpoints,
  type CheckpointEntry,
} from "./checkpoint-store";

let cacheDir = "";

function entry(versionId: string, createdAt = new Date().toISOString()): CheckpointEntry {
  return { versionId, hash: "a".repeat(40), createdAt };
}

beforeEach(() => {
  cacheDir = join(
    tmpdir(),
    `jin-checkpoint-store-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    "cache",
  );
  mkdirSync(cacheDir, { recursive: true });
});

afterEach(() => {
  rmSync(join(cacheDir, ".."), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("checkpoint store", () => {
  it("round-trips entries and removes the file when empty", () => {
    writeCheckpoints(cacheDir, [entry("v1"), entry("v2")]);
    const loaded = loadCheckpoints(cacheDir);
    expect(loaded.corrupt).toBeUndefined();
    expect(loaded.entries.map((item) => item.versionId)).toEqual(["v1", "v2"]);
    writeCheckpoints(cacheDir, []);
    expect(existsSync(checkpointsPath(cacheDir))).toBe(false);
    expect(loadCheckpoints(cacheDir).entries).toEqual([]);
  });

  it("missing file loads as empty, not corrupt", () => {
    expect(loadCheckpoints(cacheDir)).toEqual({ entries: [] });
  });

  it("corrupt file is backed up and reported, never silently empty", () => {
    writeFileSync(checkpointsPath(cacheDir), "{not json", "utf8");
    const loaded = loadCheckpoints(cacheDir);
    expect(loaded.entries).toEqual([]);
    expect(loaded.corrupt?.backup).toMatch(/^checkpoints\.json\.corrupt-.*\.bak$/);
    // Original bytes stay put; the backup holds the same bytes.
    expect(readFileSync(checkpointsPath(cacheDir), "utf8")).toBe("{not json");
    const backup = readdirSync(cacheDir).find((name) => name.endsWith(".bak"));
    expect(backup).toBeDefined();
    expect(readFileSync(join(cacheDir, backup as string), "utf8")).toBe("{not json");
  });

  it("rejects a newer format version and invalid hashes as corrupt", () => {
    writeFileSync(checkpointsPath(cacheDir), JSON.stringify({ version: 2, entries: [] }), "utf8");
    expect(loadCheckpoints(cacheDir).corrupt).toBeDefined();
    writeFileSync(
      checkpointsPath(cacheDir),
      JSON.stringify({
        version: 1,
        entries: [
          {
            versionId: "v1",
            hash: "--upload-pack=touch /tmp/pwn",
            createdAt: new Date().toISOString(),
          },
        ],
      }),
      "utf8",
    );
    expect(loadCheckpoints(cacheDir).corrupt).toBeDefined();
  });

  it("prune keeps live statuses and drops dead, expired and over-count entries", () => {
    const now = Date.now();
    const statuses: Record<string, string> = {
      vApproved: "approved",
      vPending: "pending_implementation",
      vImplemented: "implemented",
      vVerified: "verified",
      vCancelled: "cancelled",
      vRolledBack: "rolled_back",
      vRejected: "rejected",
      vExpired: "implemented",
    };
    const entries = [
      ...Object.keys(statuses).map((id) =>
        entry(
          id,
          id === "vExpired"
            ? new Date(now - CHECKPOINT_TTL_MS - 1).toISOString()
            : new Date(now).toISOString(),
        ),
      ),
      entry("vMissing"),
    ];
    const { kept, dropped } = pruneCheckpoints(entries, {
      now,
      versionStatus: (id) => statuses[id],
    });
    expect(kept.map((item) => item.versionId).sort()).toEqual([
      "vApproved",
      "vImplemented",
      "vPending",
      "vVerified",
    ]);
    expect(Object.fromEntries(dropped.map((drop) => [drop.versionId, drop.reason]))).toEqual({
      vCancelled: "cancelled",
      vRolledBack: "rolled_back",
      vRejected: "rejected",
      vExpired: "expired",
      vMissing: "missing",
    });
  });

  it("prune keeps only the newest entries over the count cap", () => {
    const now = Date.now();
    const entries = Array.from({ length: MAX_CHECKPOINTS + 3 }, (_, index) =>
      entry(`v${index}`, new Date(now - index * 1000).toISOString()),
    );
    const { kept, dropped } = pruneCheckpoints(entries, {
      now,
      versionStatus: () => "implemented",
    });
    expect(kept).toHaveLength(MAX_CHECKPOINTS);
    expect(kept[0]?.versionId).toBe("v0");
    expect(dropped).toHaveLength(3);
    expect(dropped.every((drop) => drop.reason === "over-count")).toBe(true);
  });
});
