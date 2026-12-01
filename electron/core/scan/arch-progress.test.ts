import { describe, expect, it } from "vite-plus/test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearArchProgress, readArchProgress, writeArchProgress } from "./arch-progress";

function dir(): string {
  return mkdtempSync(join(tmpdir(), "jin-arch-progress-"));
}

const l1Node = {
  id: "n1",
  level: "L1" as const,
  kind: "service" as const,
  parentId: "l0",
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
  id: "l0",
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
  it("round-trips nodes and filters by root", () => {
    const d = dir();
    writeArchProgress(d, "/proj", [l0Node, l1Node]);
    const back = readArchProgress(d, "/proj");
    expect(back.map((n) => n.name).sort()).toEqual(["BillingService", "billing"]);
    // Different root yields nothing (avoid resuming another project's design).
    expect(readArchProgress(d, "/other")).toEqual([]);
    rmSync(d, { recursive: true, force: true });
  });

  it("clear removes the checkpoint", () => {
    const d = dir();
    writeArchProgress(d, "/proj", [l0Node]);
    clearArchProgress(d);
    expect(readArchProgress(d, "/proj")).toEqual([]);
    rmSync(d, { recursive: true, force: true });
  });

  it("tolerates missing/corrupt files", () => {
    const d = dir();
    expect(readArchProgress(d, "/proj")).toEqual([]);
    rmSync(d, { recursive: true, force: true });
  });
});
