/**
 * Architecture model shared by the Electron main process and the renderer.
 *
 * The model is intentionally boring: nodes are stable identities, files and
 * symbols are attributes, and every change is expressed as an op. The current
 * snapshot is a fold of approved WAL records, never the source of truth.
 */

import type { BrowserAssertion, DeterministicAssertion } from "../constraints";

export type ActorKind = "user" | "agent" | "system";

export interface Actor {
  id: string;
  kind: ActorKind;
  name: string;
  email?: string;
}

/**
 * Single source for the architecture enums: the const arrays below are the
 * only place level/kind/status/edge values are listed. Types are derived
 * from them, and every runtime validator/parser (scan, planner, normalize,
 * WAL record, checkpoint) must consume these arrays/guards instead of
 * re-listing literals — re-listed copies drifted before (e.g. facet kinds
 * leaking into the L1 set).
 */
export const NODE_LEVELS = ["L0", "L1", "facet"] as const;
export type NodeLevel = (typeof NODE_LEVELS)[number];

export const L0_KINDS = ["system", "domain", "module", "layer", "external"] as const;
export type L0Kind = (typeof L0_KINDS)[number];

export const L1_KINDS = [
  "component",
  "hook",
  "entity",
  "service",
  "repository",
  "route",
  "store",
  "type",
  "module",
  "function",
  "table",
  "schema",
  "config",
  "document",
] as const;
export type L1Kind = (typeof L1_KINDS)[number];

export const FACET_KINDS = ["method", "field", "property", "section"] as const;
export type FacetKind = (typeof FACET_KINDS)[number];

/** Every node kind across levels ("module" is both an L0 and an L1 kind). */
export const NODE_KINDS = [...new Set([...L0_KINDS, ...L1_KINDS, ...FACET_KINDS])] as const;
export type NodeKind = L0Kind | L1Kind | FacetKind;

export const NODE_STATUSES = ["active", "planned", "deprecated"] as const;
export type NodeStatus = (typeof NODE_STATUSES)[number];

export const EDGE_KINDS = [
  "contains",
  "depends_on",
  "uses",
  "implements",
  "extends",
  "references",
  "renders",
  "reads",
  "writes",
  "constrains",
] as const;
export type EdgeKind = (typeof EDGE_KINDS)[number];

const NODE_LEVEL_SET: ReadonlySet<string> = new Set(NODE_LEVELS);
const L0_KIND_SET: ReadonlySet<string> = new Set(L0_KINDS);
const L1_KIND_SET: ReadonlySet<string> = new Set(L1_KINDS);
const FACET_KIND_SET: ReadonlySet<string> = new Set(FACET_KINDS);
const NODE_KIND_SET: ReadonlySet<string> = new Set(NODE_KINDS);
const NODE_STATUS_SET: ReadonlySet<string> = new Set(NODE_STATUSES);
const EDGE_KIND_SET: ReadonlySet<string> = new Set(EDGE_KINDS);

export function isNodeLevel(value: unknown): value is NodeLevel {
  return typeof value === "string" && NODE_LEVEL_SET.has(value);
}

export function isNodeKind(value: unknown): value is NodeKind {
  return typeof value === "string" && NODE_KIND_SET.has(value);
}

/** Kind valid *for that level* (an L1 node may not be a facet kind, etc.). */
export function isKindForLevel(level: unknown, kind: unknown): kind is NodeKind {
  if (typeof kind !== "string") return false;
  if (level === "L0") return L0_KIND_SET.has(kind);
  if (level === "L1") return L1_KIND_SET.has(kind);
  if (level === "facet") return FACET_KIND_SET.has(kind);
  return false;
}

export function isNodeStatus(value: unknown): value is NodeStatus {
  return typeof value === "string" && NODE_STATUS_SET.has(value);
}

export function isEdgeKind(value: unknown): value is EdgeKind {
  return typeof value === "string" && EDGE_KIND_SET.has(value);
}

export interface ArchNode {
  /** Stable identity. Never derive this from a file path. */
  id: string;
  level: NodeLevel;
  kind: NodeKind;
  parentId: string | null;
  name: string;
  /** Module path, e.g. `src/features/chat`. */
  path: string;
  /** Source file, when the node maps to one. */
  file: string;
  /** LSP symbol, when the node maps to one. */
  symbol: string;
  responsibility: string;
  /** Current approved intent targeting this node/facet. */
  intentId: string | null;
  status: NodeStatus;
  metadata: Record<string, unknown>;
  /** Version that introduced this node. */
  introducedIn: string;
  /** Version that last changed a structural field. */
  updatedIn: string;
  /** Version that last touched code without changing structure. */
  lastTouchedIn: string | null;
}

/** A node before it is materialized into a snapshot. */
export type ArchNodeDraft = Omit<ArchNode, "introducedIn" | "updatedIn" | "lastTouchedIn">;

export interface ArchEdge {
  id: string;
  from: string;
  to: string;
  kind: EdgeKind;
  metadata: Record<string, unknown>;
  introducedIn: string;
}

export type ArchEdgeDraft = Omit<ArchEdge, "introducedIn">;

export interface IntentTask {
  id: string;
  title: string;
  status: "pending" | "in_progress" | "done" | "blocked";
  dependsOn: string[];
  acceptance: string[];
  /**
   * Machine-checkable acceptance, evaluated by code in the isolated
   * workspace. A failure is a hard failure; the model acceptance review
   * only judges the free-text `acceptance` strings. Optional so WAL
   * records written before assertions existed fold unchanged.
   */
  assertions?: DeterministicAssertion[];
  /**
   * Browser runtime acceptance (restricted DSL, see BrowserAssertion in
   * shared/constraints), executed by the frontend verification stage in a
   * hidden browser window against the built/served frontend. A failure is
   * a hard failure like `assertions`. Separate field, not an assertion
   * kind, so the non-browser assertion executor can never silently skip
   * one. Optional so WAL records written before it existed fold unchanged.
   */
  browserAssertions?: BrowserAssertion[];
  /** Project-relative implementation paths approved for this task. */
  files?: string[];
}

export interface NodeIntent {
  nodeId: string;
  /** Optional facet under an L1 node. */
  facetId?: string;
  statement: string;
  invariants: string[];
  acceptance: string[];
  /** Deterministic assertions for this node; see IntentTask.assertions. */
  assertions?: DeterministicAssertion[];
  /** Browser assertions for this node; see IntentTask.browserAssertions. */
  browserAssertions?: BrowserAssertion[];
}

export interface Intent {
  id: string;
  versionId: string;
  title: string;
  goal: string;
  tasks: IntentTask[];
  nodeIntents: NodeIntent[];
  author: Actor;
  createdAt: string;
  /** Scans and imports are graph-only; drift amendments also implement code after approval. */
  mode?: "architecture" | "code";
  /**
   * Conflicted version ids reconciled by this merge intent. Once approved, the
   * original conflicts stay in the ledger but are no longer shown as open.
   */
  resolves?: string[];
}

export interface Touch {
  id: string;
  versionId: string;
  intentId: string;
  nodeId: string;
  facetId: string | null;
  reason: string;
  codeRefs: string[];
  tests: string[];
  actor: Actor;
  createdAt: string;
}

export type VersionStatus =
  | "draft"
  | "in_review"
  | "approved"
  | "pending_implementation"
  | "implemented"
  | "verified"
  | "rejected"
  | "cancelled"
  | "rolled_back"
  | "superseded"
  | "conflicted";

export interface Decision {
  id: string;
  versionId: string;
  decision: "approved" | "rejected" | "cancelled" | "rolled_back";
  by: Actor;
  note: string;
  /** Hash of the snapshot the reviewer saw, for audit. */
  baseHash: string;
  /** Hash of the snapshot after the reviewed ops, for audit. */
  targetHash: string;
  /**
   * Hash of the reviewed change set (ops + touches + node intents).
   * This is what approvals bind to, so disjoint concurrent versions can merge.
   */
  diffHash?: string;
  signature: string;
  createdAt: string;
}

export interface ImplementationCheck {
  name: string;
  status: "pass" | "fail" | "skip";
  detail: string;
}

export interface ConformanceResult {
  /** Op record id this result verifies, or the drift sentinel. */
  opId: string;
  /** Optional for records written before this field existed. */
  kind?: "op" | "drift";
  status: "pass" | "fail";
  evidence: string[];
}

export interface ImplementationRecord {
  id: string;
  versionId: string;
  gitCommit: string;
  files: string[];
  checks: ImplementationCheck[];
  conformance: ConformanceResult[];
  actor: Actor;
  createdAt: string;
}

export interface VersionState {
  id: string;
  intentId: string;
  status: VersionStatus;
  /** 1-based UI ordinal. ULID remains the real id. */
  ordinal: number | null;
  /** Record ids for ops in this version. */
  ops: string[];
  /** Record ids for touch records in this version. */
  touches: string[];
  /** Record ids for decisions about this version. */
  decisions: string[];
  /** Record ids for implementation records. */
  implementations: string[];
  baseHash: string | null;
  targetHash: string | null;
  diffHash: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ArchOp =
  | { op: "node.add"; node: ArchNodeDraft }
  | {
      op: "node.update";
      id: string;
      patch: Partial<
        Pick<
          ArchNode,
          | "level"
          | "kind"
          | "parentId"
          | "name"
          | "path"
          | "file"
          | "symbol"
          | "responsibility"
          | "intentId"
          | "status"
          | "metadata"
        >
      >;
      beforeHash: string;
    }
  | { op: "node.remove"; id: string; beforeHash: string }
  | { op: "edge.add"; edge: ArchEdgeDraft }
  | { op: "edge.remove"; id: string; beforeHash: string };

export interface ArchSnapshot {
  schemaVersion: 1;
  nodes: Record<string, ArchNode>;
  edges: Record<string, ArchEdge>;
  intents: Record<string, Intent>;
  touches: Record<string, Touch>;
  versions: Record<string, VersionState>;
  decisions: Record<string, Decision>;
  implementations: Record<string, ImplementationRecord>;
  lastRecordId: string | null;
  recordCount: number;
}

export type WalConflictCode =
  | "duplicate-id"
  | "missing-parent"
  | "cycle"
  | "missing-intent"
  | "missing-node"
  | "missing-edge"
  | "stale-write"
  | "unknown-op"
  | "approval-mismatch"
  | "version-already-decided"
  | "invalid-version";

export interface WalConflict {
  code: WalConflictCode;
  message: string;
  recordIds: string[];
  nodeId?: string;
  /** Version whose application produced this conflict, when known. */
  versionId?: string;
}

export interface FoldResult {
  snapshot: ArchSnapshot;
  conflicts: WalConflict[];
  warnings: string[];
}
