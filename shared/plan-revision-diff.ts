import type { ArchOp, Intent } from "./arch/types";

/**
 * Incremental plan-revision diff (big-change 19): when "request changes"
 * (or a stale re-plan) replaces a proposal, the reviewer previously had to
 * re-read the whole new plan to find what actually moved. This computes a
 * compact old-vs-new summary at revision time — tasks added/removed/
 * changed, authorized files added/removed, graph ops added/removed, node
 * intents changed — stored on the new proposal and shown at the top of
 * the review dialog.
 *
 * Matching is by stable identity where one exists (node-intent node/facet,
 * op descriptor, file path) and by normalized task title for tasks, since
 * the planner mints fresh task ids on every revision. A renamed task
 * therefore reads as remove+add, which is honest: that is what changed.
 */

export interface ProposalRevisionTaskChange {
  title: string;
  /** Which facets of the matched task moved. */
  changes: Array<"files" | "acceptance">;
  filesAdded: string[];
  filesRemoved: string[];
}

export interface ProposalRevisionDiff {
  /** Title of the proposal this one replaced. */
  previousTitle: string;
  /** The reviewer's requested changes (or re-plan note), verbatim. */
  feedback: string;
  titleChanged: boolean;
  goalChanged: boolean;
  tasksAdded: string[];
  tasksRemoved: string[];
  tasksChanged: ProposalRevisionTaskChange[];
  /** Matched tasks whose files and acceptance are identical. */
  tasksUnchanged: number;
  /** Authorized write scope movement (exact scope, not just task files). */
  filesAdded: string[];
  filesRemoved: string[];
  /** Graph op descriptors, e.g. "node.add src/auth.ts". */
  opsAdded: string[];
  opsRemoved: string[];
  /** Node-intent keys ("nodeId" or "nodeId/facetId") whose statement moved. */
  nodeIntentsChanged: string[];
  nodeIntentsAdded: string[];
  nodeIntentsRemoved: string[];
}

export interface ProposalRevisionSide {
  intent: Intent;
  ops: readonly ArchOp[];
  /** Exact authorized write paths for this side (implementation scope). */
  authorizedPaths: Iterable<string>;
}

/** Bound every list so the diff stays a summary, not a second plan. */
const MAX_ENTRIES = 30;

function capped(values: string[]): string[] {
  return [...new Set(values)].sort().slice(0, MAX_ENTRIES);
}

function difference(next: Iterable<string>, previous: Iterable<string>): string[] {
  const before = new Set(previous);
  return capped([...next].filter((value) => !before.has(value)));
}

function normalizeTitle(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, " ");
}

function opDescriptor(op: ArchOp): string {
  switch (op.op) {
    case "node.add":
      return `node.add ${op.node.file ?? op.node.path ?? op.node.name}`;
    case "node.update":
      return `node.update ${op.id}`;
    case "node.remove":
      return `node.remove ${op.id}`;
    case "edge.add":
      return `edge.add ${op.edge.from} -> ${op.edge.to}`;
    case "edge.remove":
      return `edge.remove ${op.id}`;
  }
}

function nodeIntentKey(nodeIntent: Intent["nodeIntents"][number]): string {
  return nodeIntent.facetId ? `${nodeIntent.nodeId}/${nodeIntent.facetId}` : nodeIntent.nodeId;
}

export function diffProposalRevision(
  previous: ProposalRevisionSide,
  next: ProposalRevisionSide,
  feedback: string,
): ProposalRevisionDiff {
  const previousTasks = new Map(
    previous.intent.tasks.map((task) => [normalizeTitle(task.title), task]),
  );
  const nextTasks = new Map(next.intent.tasks.map((task) => [normalizeTitle(task.title), task]));

  const tasksAdded: string[] = [];
  const tasksChanged: ProposalRevisionTaskChange[] = [];
  let tasksUnchanged = 0;
  for (const [key, task] of nextTasks) {
    const before = previousTasks.get(key);
    if (!before) {
      tasksAdded.push(task.title);
      continue;
    }
    const filesAdded = difference(task.files ?? [], before.files ?? []);
    const filesRemoved = difference(before.files ?? [], task.files ?? []);
    const assertionKeys = (assertions: readonly unknown[] | undefined): string[] =>
      (assertions ?? []).map((assertion) => JSON.stringify(assertion));
    const acceptanceChanged =
      difference(task.acceptance, before.acceptance).length > 0 ||
      difference(before.acceptance, task.acceptance).length > 0 ||
      difference(assertionKeys(task.assertions), assertionKeys(before.assertions)).length > 0 ||
      difference(assertionKeys(before.assertions), assertionKeys(task.assertions)).length > 0 ||
      difference(assertionKeys(task.browserAssertions), assertionKeys(before.browserAssertions))
        .length > 0 ||
      difference(assertionKeys(before.browserAssertions), assertionKeys(task.browserAssertions))
        .length > 0;
    const changes: ProposalRevisionTaskChange["changes"] = [
      ...(filesAdded.length || filesRemoved.length ? (["files"] as const) : []),
      ...(acceptanceChanged ? (["acceptance"] as const) : []),
    ];
    if (changes.length === 0) tasksUnchanged += 1;
    else tasksChanged.push({ title: task.title, changes, filesAdded, filesRemoved });
  }
  const tasksRemoved = [...previousTasks]
    .filter(([key]) => !nextTasks.has(key))
    .map(([, task]) => task.title);

  const previousIntents = new Map(
    previous.intent.nodeIntents.map((nodeIntent) => [nodeIntentKey(nodeIntent), nodeIntent]),
  );
  const nextIntents = new Map(
    next.intent.nodeIntents.map((nodeIntent) => [nodeIntentKey(nodeIntent), nodeIntent]),
  );
  const nodeIntentsChanged = [...nextIntents]
    .filter(([key, nodeIntent]) => {
      const before = previousIntents.get(key);
      return (
        before !== undefined &&
        (before.statement !== nodeIntent.statement ||
          difference(nodeIntent.acceptance, before.acceptance).length > 0 ||
          difference(before.acceptance, nodeIntent.acceptance).length > 0 ||
          difference(nodeIntent.invariants, before.invariants).length > 0 ||
          difference(before.invariants, nodeIntent.invariants).length > 0 ||
          JSON.stringify(nodeIntent.assertions ?? []) !== JSON.stringify(before.assertions ?? []) ||
          JSON.stringify(nodeIntent.browserAssertions ?? []) !==
            JSON.stringify(before.browserAssertions ?? []))
      );
    })
    .map(([key]) => key);

  return {
    previousTitle: previous.intent.title,
    feedback: feedback.trim().slice(0, 500),
    titleChanged: previous.intent.title !== next.intent.title,
    goalChanged: previous.intent.goal !== next.intent.goal,
    tasksAdded: capped(tasksAdded),
    tasksRemoved: capped(tasksRemoved),
    tasksChanged: tasksChanged.slice(0, MAX_ENTRIES),
    tasksUnchanged,
    filesAdded: difference(next.authorizedPaths, previous.authorizedPaths),
    filesRemoved: difference(previous.authorizedPaths, next.authorizedPaths),
    opsAdded: difference(next.ops.map(opDescriptor), previous.ops.map(opDescriptor)),
    opsRemoved: difference(previous.ops.map(opDescriptor), next.ops.map(opDescriptor)),
    nodeIntentsChanged: capped(nodeIntentsChanged),
    nodeIntentsAdded: difference(nextIntents.keys(), previousIntents.keys()),
    nodeIntentsRemoved: difference(previousIntents.keys(), nextIntents.keys()),
  };
}

/** True when the revision moved nothing the reviewer can see. */
export function isEmptyRevisionDiff(diff: ProposalRevisionDiff): boolean {
  return (
    !diff.titleChanged &&
    !diff.goalChanged &&
    diff.tasksAdded.length === 0 &&
    diff.tasksRemoved.length === 0 &&
    diff.tasksChanged.length === 0 &&
    diff.filesAdded.length === 0 &&
    diff.filesRemoved.length === 0 &&
    diff.opsAdded.length === 0 &&
    diff.opsRemoved.length === 0 &&
    diff.nodeIntentsChanged.length === 0 &&
    diff.nodeIntentsAdded.length === 0 &&
    diff.nodeIntentsRemoved.length === 0
  );
}
