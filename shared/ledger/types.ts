/**
 * Public type boundary for the architecture ledger.
 *
 * WAL records are the durable source of truth; architecture snapshots are the
 * read model folded from approved WAL records. Consumers use this module for
 * both sides of that contract instead of depending on either internal type
 * file directly.
 */
export * from "../arch/types";
export * from "../wal/types";
export * from "../constraints";

/**
 * Evidence carrier for one check: a file produced while verifying (browser
 * screenshot, console/network log, DOM snapshot) referenced by path + content
 * hash instead of inlined into the check detail. The hash lets a reader prove
 * the file on disk is the one the check produced; the path is wherever the
 * caller chose to persist evidence (absolute, or relative to the project).
 */
export type CheckArtifactKind =
  | "screenshot"
  | "console-log"
  | "network-log"
  | "dom-snapshot"
  | "other";

export interface CheckArtifact {
  kind: CheckArtifactKind;
  /** Path of the evidence file, as written by the producing check. */
  path: string;
  /** Hex content hash of the file (sha256 for artifacts Jin writes). */
  hash: string;
  /** Optional human label, e.g. the route the screenshot was taken on. */
  label?: string;
}

declare module "../arch/types" {
  interface ImplementationCheck {
    /**
     * Evidence files backing this check (see {@link CheckArtifact}).
     * Optional: records written before artifacts existed simply have none,
     * and readers must treat absence as "no evidence files", never as a
     * failure. Declared here, at the ledger boundary, so the carrier type
     * lives next to the WAL/snapshot contract it is persisted through.
     */
    artifacts?: CheckArtifact[];
  }
}

const CHECK_ARTIFACT_KINDS: ReadonlySet<string> = new Set([
  "screenshot",
  "console-log",
  "network-log",
  "dom-snapshot",
  "other",
]);

/**
 * Sanitize artifacts read back from a persisted record (WAL, chat.json).
 * Malformed entries drop individually; a missing/non-array value yields []
 * so pre-artifact records read exactly as before.
 */
export function parseCheckArtifacts(value: unknown): CheckArtifact[] {
  if (!Array.isArray(value)) return [];
  const artifacts: CheckArtifact[] = [];
  for (const raw of value) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    const kind = typeof item.kind === "string" ? item.kind : "";
    const path = typeof item.path === "string" ? item.path.trim() : "";
    const hash = typeof item.hash === "string" ? item.hash.trim().toLowerCase() : "";
    if (!CHECK_ARTIFACT_KINDS.has(kind)) continue;
    if (!path || path.length > 1_000 || path.includes("\0")) continue;
    // Hex digest; sha256 is 64 chars, the range leaves room for other
    // algorithms without accepting arbitrary strings as a "hash".
    if (!/^[a-f0-9]{32,128}$/.test(hash)) continue;
    const label =
      typeof item.label === "string" && item.label.trim()
        ? item.label.trim().slice(0, 200)
        : undefined;
    artifacts.push({
      kind: kind as CheckArtifactKind,
      path,
      hash,
      ...(label ? { label } : {}),
    });
  }
  return artifacts;
}
