import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  parseConstraintProposal,
  parseConstraintRule,
  validateConstraintRule,
  type ConstraintProposal,
  type ConstraintRule,
  type ConstraintState,
  type ConstraintStoreFile,
} from "../../../shared/constraints";
import { validateShellCommand } from "../agent/shell";
import { ulid } from "../ids/ulid";

/**
 * Persistence for standing constraint rules: `.jin/constraints.json`, next
 * to `config.yaml` and the WAL, so the rules version with the project.
 *
 * The file is user-editable, so loading is defensive: a missing file is an
 * empty store, a corrupt file is a visible error state (never a crash, and
 * never silently treated as "no rules" — a standing rule the user approved
 * must not vanish because of a typo). Mutations refuse to overwrite a
 * corrupt file for the same reason. Writes are atomic (tmp + rename).
 */

export function constraintsPath(root: string): string {
  return join(root, ".jin", "constraints.json");
}

export interface LoadedConstraints {
  file: ConstraintStoreFile;
  /** Non-null when the file exists but could not be used as-is. */
  error: string | null;
  /** Entries dropped while parsing (malformed rules/proposals). */
  dropped: number;
  /** True when the file exists but is unusable as a whole (not just entries). */
  corrupt: boolean;
}

const EMPTY_FILE: ConstraintStoreFile = { version: 1, rules: [], proposals: [] };

export function loadConstraints(root: string): LoadedConstraints {
  const path = constraintsPath(root);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { file: structuredClone(EMPTY_FILE), error: null, dropped: 0, corrupt: false };
    }
    return {
      file: structuredClone(EMPTY_FILE),
      error: `.jin/constraints.json could not be read: ${error instanceof Error ? error.message : String(error)}`,
      dropped: 0,
      corrupt: true,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      file: structuredClone(EMPTY_FILE),
      error: `.jin/constraints.json is not valid JSON (${error instanceof Error ? error.message : String(error)}); constraint rules are not being enforced until it is fixed.`,
      dropped: 0,
      corrupt: true,
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      file: structuredClone(EMPTY_FILE),
      error:
        ".jin/constraints.json must contain a JSON object; constraint rules are not being enforced until it is fixed.",
      dropped: 0,
      corrupt: true,
    };
  }
  const record = parsed as Record<string, unknown>;
  // M13: a wrong version or non-array rules/proposals used to read as an
  // empty store — approved standing rules silently stopped being
  // enforced and the next mutate rewrote the file empty, unrecoverable.
  // That is corrupt, not empty: surface it and refuse to overwrite.
  if (record.version !== 1) {
    return {
      file: structuredClone(EMPTY_FILE),
      error:
        `.jin/constraints.json has unsupported version ${JSON.stringify(record.version ?? null)} ` +
        "(expected 1); constraint rules are not being enforced until it is fixed.",
      dropped: 0,
      corrupt: true,
    };
  }
  if (!Array.isArray(record.rules) || !Array.isArray(record.proposals)) {
    return {
      file: structuredClone(EMPTY_FILE),
      error:
        ".jin/constraints.json rules/proposals must be arrays; constraint rules are " +
        "not being enforced until it is fixed.",
      dropped: 0,
      corrupt: true,
    };
  }
  const rules: ConstraintRule[] = [];
  const proposals: ConstraintProposal[] = [];
  let dropped = 0;
  const seenRuleIds = new Set<string>();
  for (const raw of record.rules) {
    const rule = parseConstraintRule(raw);
    if (!rule || seenRuleIds.has(rule.id)) {
      dropped += 1;
      continue;
    }
    seenRuleIds.add(rule.id);
    rules.push(rule);
  }
  const seenProposalIds = new Set<string>();
  for (const raw of record.proposals) {
    const proposal = parseConstraintProposal(raw);
    if (!proposal || seenProposalIds.has(proposal.id)) {
      dropped += 1;
      continue;
    }
    seenProposalIds.add(proposal.id);
    proposals.push(proposal);
  }
  return {
    file: { version: 1, rules, proposals },
    error:
      dropped > 0
        ? `.jin/constraints.json contained ${dropped} malformed constraint entr${dropped === 1 ? "y" : "ies"} that were ignored.`
        : null,
    dropped,
    corrupt: false,
  };
}

export function constraintState(root: string): ConstraintState {
  const loaded = loadConstraints(root);
  return { rules: loaded.file.rules, proposals: loaded.file.proposals, error: loaded.error };
}

/**
 * Full rule validation, including the shell guard for command rules. The
 * guard needs an existing root to resolve the working directory, so command
 * rules are validated against the project root here and again (in the
 * isolated workspace) when they run.
 */
export function validateRuleForProject(root: string, rule: ConstraintRule): string | null {
  const structural = validateConstraintRule(rule);
  if (structural) return structural;
  if (rule.kind === "command") {
    try {
      validateShellCommand(rule.command, root);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }
  return null;
}

function writeConstraints(root: string, file: ConstraintStoreFile): void {
  const path = constraintsPath(root);
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${ulid()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(file, null, 2)}\n`, "utf8");
    renameSync(temp, path);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // best effort
    }
    throw error;
  }
}

/**
 * Load → mutate → atomic write. Refuses when the current file is corrupt
 * (error with no usable entries): overwriting it would destroy rules the
 * user may still recover by hand. A file with some dropped entries is
 * rewritten clean, which is the visible-error path resolving itself.
 */
export function mutateConstraints<T>(
  root: string,
  mutate: (file: ConstraintStoreFile) => T,
): { result: T; state: ConstraintState } {
  const loaded = loadConstraints(root);
  if (loaded.corrupt && loaded.error) throw new Error(loaded.error);
  // M13: rewriting a file that had malformed entries would permanently
  // delete them. Back the original up first and keep the warning in the
  // returned state so the loss is visible and recoverable.
  let backupNote: string | null = null;
  if (loaded.dropped > 0 && existsSync(constraintsPath(root))) {
    const backup = `${constraintsPath(root)}.bak-${Date.now()}`;
    try {
      copyFileSync(constraintsPath(root), backup);
      backupNote =
        `${loaded.dropped} malformed constraint entr${loaded.dropped === 1 ? "y was" : "ies were"} ` +
        `dropped; the original file was backed up to ${backup}.`;
    } catch {
      throw new Error(
        ".jin/constraints.json contains malformed entries and could not be backed up; " +
          "refusing to rewrite it and lose them.",
      );
    }
  }
  const result = mutate(loaded.file);
  writeConstraints(root, loaded.file);
  return {
    result,
    state: { rules: loaded.file.rules, proposals: loaded.file.proposals, error: backupNote },
  };
}

/** True when an identical rule body is already enabled or already proposed. */
export function constraintAlreadyKnown(file: ConstraintStoreFile, rule: ConstraintRule): boolean {
  const body = (candidate: ConstraintRule): string => {
    const {
      id: _id,
      name: _name,
      enabled: _enabled,
      source: _source,
      createdAt: _createdAt,
      approvedBy: _approvedBy,
      approvedAt: _approvedAt,
      disabledAt: _disabledAt,
      disabledReason: _disabledReason,
      interceptCount: _interceptCount,
      lastInterceptAt: _lastInterceptAt,
      ...rest
    } = candidate;
    return JSON.stringify(rest);
  };
  const key = body(rule);
  return (
    file.rules.some((candidate) => body(candidate) === key) ||
    file.proposals.some((proposal) => body(proposal.rule) === key)
  );
}
