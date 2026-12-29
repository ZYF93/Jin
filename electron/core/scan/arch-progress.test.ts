import { describe, expect, it } from "vite-plus/test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearArchProgress,
  readArchProgress,
  readArchProgressWithStatus,
  writeArchProgress,
} from "./arch-progress";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join as joinPath } from "node:path";

function dir(): string {
  return mkdtempSync(join(tmpdir(), "jin-arch-progress-"));
}

const l1Node = {
  id: "01ARZ3NDEKTSV4RRFFQ69G5FAW",
  level: "L1" as const,
  kind: "service" as const,
  parentId: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
  name: "BillingService",
  path: "src/billing/charge.ts",
  file: "src/billing/charge.ts",
  symbol: "",
  responsibility: "charges",
  intentId: null,
  status: "active" as const,
  metadata: {
    origin: "scan",
    scanned: true,
    semantic: true,
    files: ["src/billing/charge.ts"],
    module: "src/billing",
  },
};
const l0Node = {
  id: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
  level: "L0" as const,
  kind: "module" as const,
  parentId: null,
  name: "billing",
  path: "src/billing",
  file: "",
  symbol: "",
  responsibility: "billing module",
  intentId: null,
  status: "active" as const,
  metadata: { origin: "scan", scanned: true, semantic: true },
};

describe("arch progress checkpoint", () => {
  it("writes atomically (no tmp file left behind)", () => {
    const d = dir();
    writeArchProgress(d, "/proj", [l0Node]);
    expect(existsSync(joinPath(d, "arch-progress.json"))).toBe(true);
    expect(readdirSync(d).filter((name) => name.includes(".tmp-"))).toEqual([]);
    rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("round-trips nodes and filters by root", () => {
    const d = dir();
    writeArchProgress(d, "/proj", [l0Node, l1Node], {
      pending: { l1Files: ["src/router.ts"], facetEntities: ["Router"] },
      attempted: { l1Files: { "src/billing/charge.ts": "1:2" }, facetEntities: {} },
    });
    const back = readArchProgress(d, "/proj");
    expect(back.nodes.map((n) => n.name).sort()).toEqual(["BillingService", "billing"]);
    // Pending queue + attempted record survive the round trip (restart resume).
    expect(back.pending).toEqual({ l1Files: ["src/router.ts"], facetEntities: ["Router"] });
    expect(back.attempted.l1Files).toEqual({ "src/billing/charge.ts": "1:2" });
    // Different root yields nothing (avoid resuming another project's design).
    expect(readArchProgress(d, "/other").nodes).toEqual([]);
    rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("refuses to persist nodes that fail WAL validation, keeping the prior checkpoint", () => {
    const d = dir();
    writeArchProgress(d, "/proj", [l0Node]);
    const badKind = { ...l1Node, kind: "bogus" as never };
    expect(() => writeArchProgress(d, "/proj", [l0Node, badKind])).toThrow(/WAL|checkpoint/);
    const badStatus = { ...l1Node, status: "bogus" as never };
    expect(() => writeArchProgress(d, "/proj", [badStatus])).toThrow(/status is invalid/);
    const badLevel = { ...l1Node, level: "L9" as never };
    expect(() => writeArchProgress(d, "/proj", [badLevel])).toThrow(/level is invalid/);
    // Prior checkpoint untouched by the refused writes.
    expect(readArchProgress(d, "/proj").nodes.map((n) => n.name)).toEqual(["billing"]);
    rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("discards a checkpoint whose nodes fail WAL validation on read", () => {
    const d = dir();
    writeFileSync(
      joinPath(d, "arch-progress.json"),
      JSON.stringify({ root: "/proj", nodes: [{ ...l1Node, kind: "bogus" }] }),
      "utf8",
    );
    const read = readArchProgressWithStatus(d, "/proj");
    expect(read.state.nodes).toEqual([]);
    expect(read.discarded?.reason).toBe("invalid-shape");
    expect(read.discarded?.detail).toContain("kind is invalid");
    rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("clear removes the checkpoint", () => {
    const d = dir();
    writeArchProgress(d, "/proj", [l0Node]);
    clearArchProgress(d);
    expect(readArchProgress(d, "/proj").nodes).toEqual([]);
    rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("tolerates missing/corrupt files", () => {
    const d = dir();
    expect(readArchProgress(d, "/proj").nodes).toEqual([]);
    writeFileSync(joinPath(d, "arch-progress.json"), "{not json", "utf8");
    expect(readArchProgress(d, "/proj").nodes).toEqual([]);
    rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
});

describe("arch progress discard reporting", () => {
  it("reports corrupt, root-mismatch, and invalid-shape discards", () => {
    const d = dir();
    writeFileSync(joinPath(d, "arch-progress.json"), "{broken", "utf8");
    expect(readArchProgressWithStatus(d, "/proj").discarded?.reason).toBe("corrupt");
    writeArchProgress(d, "/proj", [l0Node]);
    const mismatch = readArchProgressWithStatus(d, "/other");
    expect(mismatch.discarded?.reason).toBe("root-mismatch");
    expect(mismatch.state.nodes).toEqual([]);
    writeFileSync(joinPath(d, "arch-progress.json"), JSON.stringify({ root: "/proj" }), "utf8");
    expect(readArchProgressWithStatus(d, "/proj").discarded?.reason).toBe("invalid-shape");
    rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
});
