import type {
  ArchOp,
  ArchNode,
  ArchSnapshot,
  Intent,
  IntentTask,
  NodeIntent,
  Touch,
} from "../../../shared/ledger/types";
import { normalizeProjectPath } from "./path-safety";

function addFile(paths: Set<string>, value: string | undefined): void {
  if (!value) return;
  if (value.endsWith("/") || ["*", "?", "[", "]"].some((character) => value.includes(character)))
    return;
  try {
    paths.add(normalizeProjectPath(value));
  } catch {
    // An invalid architecture path is not a writable project path.
  }
}

function addNodeFiles(
  paths: Set<string>,
  node: { file?: string; path?: string } | undefined,
): void {
  if (!node) return;
  addFile(paths, node.file);
  if (node.path && /\.[A-Za-z0-9]+$/.test(node.path)) addFile(paths, node.path);
}

function addTestCompanions(paths: Set<string>): void {
  const sourcePaths = new Set(paths);
  for (const file of sourcePaths) {
    if (/\.(?:test|spec)\.[^/]+$/.test(file)) continue;
    const match = /^(?:(.*)\/)?([^/]+?)(\.[^/.]+)$/.exec(file);
    const directory = match?.[1] ?? "";
    const basename = match?.[2] ?? file;
    const extension = match?.[3] ?? "";
    for (const suffix of ["test", "spec"]) {
      const candidate = `${basename}.${suffix}${extension}`;
      addFile(paths, directory ? `${directory}/${candidate}` : candidate);
      addFile(paths, `${directory ? `${directory}/` : ""}__tests__/${candidate}`);
    }
  }
}

export function implementationTaskPaths(files: readonly string[]): ReadonlySet<string> {
  const paths = new Set<string>();
  for (const file of files) addFile(paths, file);
  addTestCompanions(paths);
  return paths;
}

/** Return tasks that can be dispatched as separate workers, or null if scopes overlap. */
export function independentImplementationTasks(
  tasks: readonly IntentTask[],
  maxAgents = 3,
): readonly IntentTask[] | null {
  if (tasks.length < 2 || tasks.length > maxAgents) return null;
  if (
    tasks.some(
      (task) =>
        !task.files?.length ||
        (!task.acceptance.length && !task.assertions?.length && !task.browserAssertions?.length) ||
        task.dependsOn.length > 0,
    )
  ) {
    return null;
  }
  const owned = new Set<string>();
  for (const task of tasks) {
    const paths = implementationTaskPaths(task.files ?? []);
    if (paths.size === 0 || [...paths].some((path) => owned.has(path))) return null;
    for (const path of paths) owned.add(path);
  }
  return tasks;
}

/** Exact source/test paths authorized by the approved architecture version. */
export function implementationScopePaths(
  intent: Intent,
  ops: readonly ArchOp[],
  touches: readonly Touch[],
  snapshot: ArchSnapshot,
  baseSnapshot?: ArchSnapshot,
): ReadonlySet<string> {
  const paths = new Set<string>();
  for (const task of intent.tasks) {
    for (const path of task.files ?? []) addFile(paths, path);
  }
  for (const op of ops) {
    if (op.op === "node.add") addNodeFiles(paths, op.node);
    else if (op.op === "node.update" || op.op === "node.remove") {
      addNodeFiles(paths, snapshot.nodes[op.id]);
      addNodeFiles(paths, baseSnapshot?.nodes[op.id]);
    }
  }
  for (const nodeIntent of intent.nodeIntents) {
    const target = snapshot.nodes[nodeIntent.facetId ?? nodeIntent.nodeId];
    addNodeFiles(paths, target);
    addNodeFiles(paths, baseSnapshot?.nodes[nodeIntent.facetId ?? nodeIntent.nodeId]);
    if (nodeIntent.facetId) addNodeFiles(paths, snapshot.nodes[nodeIntent.nodeId]);
    if (nodeIntent.facetId) addNodeFiles(paths, baseSnapshot?.nodes[nodeIntent.nodeId]);
  }
  for (const touch of touches) {
    for (const path of touch.codeRefs) addFile(paths, path);
    for (const path of touch.tests) addFile(paths, path);
  }
  addTestCompanions(paths);
  return paths;
}

/** Project-relative file for a node id, preferring the reviewed proposal snapshots. */
export function nodeFile(nodeId: string, snapshot: ArchSnapshot, base?: ArchSnapshot): string {
  return snapshot.nodes[nodeId]?.file || base?.nodes[nodeId]?.file || "";
}

/**
 * Keep only the node intents that touch a worker's file scope. When a task has
 * no explicit files, or an intent cannot be mapped to a file, it is kept so the
 * intent is never silently dropped.
 */
export function intentsForScope(
  intents: readonly NodeIntent[],
  scope: ReadonlySet<string> | null,
  snapshot: ArchSnapshot,
  base?: ArchSnapshot,
): NodeIntent[] {
  if (!scope || scope.size === 0) return [...intents];
  return intents.filter((nodeIntent) => {
    const targetId = nodeIntent.facetId ?? nodeIntent.nodeId;
    const file = nodeFile(targetId, snapshot, base) || nodeFile(nodeIntent.nodeId, snapshot, base);
    if (!file) return true;
    return scope.has(file);
  });
}

/**
 * Canonicalize an approved write scope for enforcement: equivalent spellings
 * (`./src/a.ts`, `src/./a.ts`) collapse to the path the commit-time check
 * compares against, and entries that are not writable project paths drop out
 * (the write tools reject those paths on safety grounds anyway).
 */
export function normalizeScopePaths(paths: Iterable<string>): ReadonlySet<string> {
  const normalized = new Set<string>();
  for (const path of paths) {
    try {
      normalized.add(normalizeProjectPath(path));
    } catch {
      // Not a writable project path; it can never be a write target.
    }
  }
  return normalized;
}

const MAX_SCOPE_PATHS_IN_REJECTION = 80;

/**
 * Model-visible block injected into the implementation task so the coder knows
 * the exact write whitelist up front — the same set the session enforces when
 * the staged edits are committed — instead of discovering it after a full run
 * is rejected. Reads are not restricted; only writes are.
 */
export function formatApprovedWriteScope(paths: ReadonlySet<string>): string {
  if (paths.size === 0) {
    return [
      "APPROVED WRITE SCOPE (enforced by the write tools):",
      "No paths are approved for writing in this run. Every write_file / apply_patch / delete_file call will be rejected; explain in your summary why the change cannot be made within the approved scope instead of retrying writes.",
    ].join("\n");
  }
  return [
    "APPROVED WRITE SCOPE (enforced by the write tools):",
    "You may create, modify or delete ONLY these exact project-relative paths:",
    ...[...paths].sort().map((path) => `- ${path}`),
    "write_file / apply_patch / delete_file targeting any other path is rejected immediately and stages nothing, so do not create helper files outside this list; put shared code in one of the approved files. Reading other files is allowed.",
  ].join("\n");
}

/**
 * Tool-error text for an out-of-scope write. It names the rejected path and
 * the approved range so the model can redirect the edit in the same run
 * instead of repeating the attempt or losing the whole batch at commit time.
 */
export function outOfScopeMessage(path: string, paths: ReadonlySet<string>): string {
  if (paths.size === 0) {
    return `Path is outside the approved implementation scope: ${path}. No paths are approved for writing in this run, so nothing was staged. Do not retry this write; explain in your summary why the change cannot be made within the approved scope.`;
  }
  const sorted = [...paths].sort();
  const listed = sorted.slice(0, MAX_SCOPE_PATHS_IN_REJECTION).join(", ");
  const remainder =
    sorted.length > MAX_SCOPE_PATHS_IN_REJECTION
      ? `, … and ${sorted.length - MAX_SCOPE_PATHS_IN_REJECTION} more approved paths (see the APPROVED WRITE SCOPE block in the task)`
      : "";
  return `Path is outside the approved implementation scope: ${path}. Nothing was staged. You may only write these approved paths: ${listed}${remainder}. Put the code in one of those files instead of creating a new file, and do not retry ${path}.`;
}

/** Render facet/L1 intents as a prominent, model-visible block. */
export function formatFacetIntents(
  intents: readonly NodeIntent[],
  snapshot: ArchSnapshot,
  base?: ArchSnapshot,
): string {
  if (intents.length === 0) return "";
  const lookup = (id: string): ArchNode | undefined => snapshot.nodes[id] ?? base?.nodes[id];
  const lines: string[] = [];
  for (const nodeIntent of intents) {
    const facet = nodeIntent.facetId ? lookup(nodeIntent.facetId) : null;
    const l1 = lookup(nodeIntent.nodeId);
    const label = facet
      ? `${l1?.name ?? nodeIntent.nodeId} > ${facet.name}`
      : (l1?.name ?? nodeIntent.nodeId);
    lines.push(`- ${label}: ${nodeIntent.statement}`);
    for (const invariant of nodeIntent.invariants) lines.push(`    invariant: ${invariant}`);
    for (const criterion of nodeIntent.acceptance) lines.push(`    acceptance: ${criterion}`);
  }
  return lines.join("\n");
}
