import type {
  Actor,
  ArchOp,
  Decision,
  FoldResult,
  ImplementationRecord,
  Intent,
  Touch,
} from "../arch/types";
import type { ConstraintAudit } from "../constraints";

/**
 * WAL record types.
 *
 * A record is content-addressed. `parents` describe causal ancestry and are
 * the only thing that makes two independently appended log files mergeable.
 */
export interface WalRecordBase {
  id: string;
  versionId: string;
  actor: Actor;
  /** Hybrid logical clock, formatted as wall:counter:actor. */
  hlc: string;
  parents: string[];
  hash: string;
}

export interface IntentWalRecord extends WalRecordBase {
  t: "intent";
  payload: Intent;
}

export interface OpWalRecord extends WalRecordBase {
  t: "op";
  payload: ArchOp;
}

export interface TouchWalRecord extends WalRecordBase {
  t: "touch";
  payload: Touch;
}

export interface DecisionWalRecord extends WalRecordBase {
  t: "decision";
  payload: Decision;
}

export interface ImplementationWalRecord extends WalRecordBase {
  t: "implementation";
  payload: ImplementationRecord;
}

/**
 * Audit record for a standing constraint rule change (proposed / approved /
 * rejected / toggled / deleted). It is not a version: `versionId` is a fresh
 * ULID minted for the record, the fold skips it, and the rule itself lives in
 * `.jin/constraints.json`. The WAL entry exists so rule changes are part of
 * the same content-addressed, mergeable history as everything else instead
 * of an unrecorded side file edit.
 */
export interface ConstraintWalRecord extends WalRecordBase {
  t: "constraint";
  payload: ConstraintAudit;
}

export type WalRecord =
  | IntentWalRecord
  | OpWalRecord
  | TouchWalRecord
  | DecisionWalRecord
  | ImplementationWalRecord
  | ConstraintWalRecord;

export type WalRecordType = WalRecord["t"];

export type WalRecordDraft =
  | Omit<IntentWalRecord, "hash">
  | Omit<OpWalRecord, "hash">
  | Omit<TouchWalRecord, "hash">
  | Omit<DecisionWalRecord, "hash">
  | Omit<ImplementationWalRecord, "hash">
  | Omit<ConstraintWalRecord, "hash">;

export interface WalParseError {
  line: number;
  message: string;
}

export interface WalParseResult {
  records: WalRecord[];
  errors: WalParseError[];
}

export interface WalMergeResult extends FoldResult {
  /** Deterministic merged JSONL, ready to write to the merge-driver output. */
  text: string;
  records: WalRecord[];
  parseErrors: WalParseError[];
}
