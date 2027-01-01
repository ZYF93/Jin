import { describe, expect, it } from "vite-plus/test";
import {
  canEditArchitecture,
  isScanning,
  showArchitectureToolbar,
  workspaceToolsDisabled,
} from "./scan-gate";

const editable = {
  compact: false,
  demo: false,
  liveMode: true,
  hasSnapshot: true,
  nodeCount: 12,
  hasProposal: false,
  phase: "ready" as const,
};

describe("scan gating", () => {
  it("only the scanning phase counts as scanning", () => {
    expect(isScanning("scanning")).toBe(true);
    expect(isScanning("idle")).toBe(false);
    expect(isScanning("ready")).toBe(false);
    expect(isScanning("failed")).toBe(false);
    expect(isScanning(undefined)).toBe(false);
  });

  it("hides the architecture toolbar over an empty snapshot", () => {
    // First scan: snapshot object exists with 0 nodes.
    expect(showArchitectureToolbar({ compact: false, hasSnapshot: true, nodeCount: 0 })).toBe(
      false,
    );
    expect(showArchitectureToolbar({ compact: false, hasSnapshot: false, nodeCount: 0 })).toBe(
      false,
    );
    expect(showArchitectureToolbar({ compact: true, hasSnapshot: true, nodeCount: 12 })).toBe(
      false,
    );
    // Rescan keeps the old nodes: read-only toolbar stays.
    expect(showArchitectureToolbar({ compact: false, hasSnapshot: true, nodeCount: 12 })).toBe(
      true,
    );
  });

  it("forbids canvas editing while scanning or with no nodes", () => {
    expect(canEditArchitecture(editable)).toBe(true);
    expect(canEditArchitecture({ ...editable, phase: "scanning" })).toBe(false);
    expect(canEditArchitecture({ ...editable, nodeCount: 0 })).toBe(false);
    expect(canEditArchitecture({ ...editable, hasSnapshot: false })).toBe(false);
    expect(canEditArchitecture({ ...editable, hasProposal: true })).toBe(false);
    expect(canEditArchitecture({ ...editable, liveMode: false })).toBe(false);
    expect(canEditArchitecture({ ...editable, demo: true })).toBe(false);
    expect(canEditArchitecture({ ...editable, compact: true })).toBe(false);
    // A failed scan leaves the settled snapshot editable again.
    expect(canEditArchitecture({ ...editable, phase: "failed" })).toBe(true);
    expect(canEditArchitecture({ ...editable, phase: undefined })).toBe(true);
  });

  it("disables workspace tools only while scanning", () => {
    expect(workspaceToolsDisabled("scanning")).toBe(true);
    expect(workspaceToolsDisabled("ready")).toBe(false);
    expect(workspaceToolsDisabled("idle")).toBe(false);
    expect(workspaceToolsDisabled("failed")).toBe(false);
    expect(workspaceToolsDisabled(undefined)).toBe(false);
  });
});
