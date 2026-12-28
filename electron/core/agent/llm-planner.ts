import {
  isEdgeKind,
  isKindForLevel,
  isNodeLevel,
  isNodeStatus,
  type ArchSnapshot,
  type NodeKind,
} from "../../../shared/ledger/types";
import type { ProviderConfig } from "./provider";
import { completeJson, ProviderError } from "./provider";
import { clipPreview } from "../log/llm-log";
import { translate, type Language } from "../../../shared/i18n";
import { parseBrowserAssertions, parseDeterministicAssertions } from "../../../shared/constraints";
import type {
  PlannedNodeAdd,
  PlannedOp,
  PlannedTask,
  PlanDraft,
  PlannerContext,
} from "./plan-types";
import { uiTasksMissingAssertions } from "./implementation-pipeline";

export { uiTasksMissingAssertions };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

/**
 * What the lenient parsers below had to throw away. LLM output is untrusted
 * and individual bad entries are dropped rather than failing the turn, but
 * the drops are counted and surfaced as warnings: silently approving a plan
 * that was quietly trimmed is worse than a noisy one.
 */
interface ParseDrops {
  ops: number;
  tasks: number;
  nodeIntents: number;
  fields: number;
}

function newParseDrops(): ParseDrops {
  return { ops: 0, tasks: 0, nodeIntents: 0, fields: 0 };
}

function dropWarnings(drops: ParseDrops, language: Language): string[] {
  const warnings: string[] = [];
  if (drops.ops > 0) warnings.push(translate(language, "planner.droppedOps", { count: drops.ops }));
  if (drops.tasks > 0)
    warnings.push(translate(language, "planner.droppedTasks", { count: drops.tasks }));
  if (drops.nodeIntents > 0)
    warnings.push(translate(language, "planner.droppedNodeIntents", { count: drops.nodeIntents }));
  if (drops.fields > 0)
    warnings.push(translate(language, "planner.droppedFields", { count: drops.fields }));
  return warnings;
}

function stringArray(value: unknown, drops?: ParseDrops): string[] {
  if (!Array.isArray(value)) return [];
  const items: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.trim()) items.push(item);
    else if (drops) drops.fields += 1;
  }
  return items;
}

/**
 * Serialize the approved architecture for the planner.
 *
 * `budgetChars` is derived from the configured context window and compaction
 * ratio. L0 is kept first because it anchors IDs; L1 and facets are then
 * compressed until the budget is exhausted.
 */
function architectureSummary(snapshot: ArchSnapshot, budgetChars = Infinity): string {
  const nodes = Object.values(snapshot.nodes).sort((a, b) => {
    if (a.level !== b.level) {
      const order = { L0: 0, L1: 1, facet: 2 };
      return order[a.level] - order[b.level];
    }
    return a.name.localeCompare(b.name);
  });
  const l0 = nodes.filter((node) => node.level === "L0");
  const l1 = nodes.filter((node) => node.level === "L1");
  const facets = nodes.filter((node) => node.level === "facet");
  const line = (node: (typeof nodes)[number]): string =>
    `- ${node.id} | ${node.level}/${node.kind} | ${node.name} | path=${node.path || "-"} | file=${node.file || "-"} | symbol=${node.symbol || "-"} | parent=${node.parentId ?? "-"} | ${node.responsibility}`;
  const lines: string[] = [
    `System: ${l0
      .filter((node) => node.kind === "system")
      .map((node) => node.name)
      .join(", ")}`,
    "L0:",
  ];
  let used = lines.join("\n").length;
  let omittedL1 = 0;
  let omittedFacets = 0;
  const append = (line: string): boolean => {
    if (used + line.length + 1 > budgetChars) return false;
    lines.push(line);
    used += line.length + 1;
    return true;
  };

  for (const node of l0) {
    append(line(node));
  }
  const l1Header = `L1 (${l1.length}):`;
  lines.push(l1Header);
  used += l1Header.length + 1;
  for (const node of l1) {
    if (!append(line(node))) omittedL1 += 1;
  }
  const facetHeader = `Facets (${facets.length}):`;
  lines.push(facetHeader);
  used += facetHeader.length + 1;
  for (const node of facets) {
    if (!append(line(node))) omittedFacets += 1;
  }
  if (omittedL1 > 0 || omittedFacets > 0) {
    lines.push(
      `… compacted ${omittedL1} L1 and ${omittedFacets} facet nodes to fit the context budget. Prefer visible IDs; ask for a file search instead of inventing IDs.`,
    );
  }
  return lines.filter(Boolean).join("\n");
}

/** Characters available for architecture after prompt overhead and compaction. */
export function plannerContextBudget(contextWindow: number, compactionRatio: number): number {
  const window = Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : 0;
  const ratio =
    Number.isFinite(compactionRatio) && compactionRatio > 0 ? Math.min(1, compactionRatio) : 0;
  const usableTokens = Math.max(1_000, window * ratio);
  // ~4 chars/token, half reserved for system prompt, request, and output.
  return Math.max(8_000, Math.floor(usableTokens * 4 * 0.5));
}

function parseTasks(value: unknown, drops: ParseDrops): PlannedTask[] {
  if (!Array.isArray(value)) return [];
  const tasks: PlannedTask[] = [];
  for (const task of value) {
    if (!isRecord(task)) {
      drops.tasks += 1;
      continue;
    }
    const title = stringValue(task.title).trim();
    if (!title) {
      drops.tasks += 1;
      continue;
    }
    const assertions = parseDeterministicAssertions(task.assertions);
    drops.fields += assertions.dropped;
    const browserAssertions = parseBrowserAssertions(task.browserAssertions);
    drops.fields += browserAssertions.dropped;
    tasks.push({
      title: title.slice(0, 300),
      acceptance: stringArray(task.acceptance, drops).map((item) => item.slice(0, 300)),
      ...(assertions.assertions.length > 0 ? { assertions: assertions.assertions } : {}),
      ...(browserAssertions.assertions.length > 0
        ? { browserAssertions: browserAssertions.assertions }
        : {}),
      files: stringArray(task.files, drops).map((item) => item.slice(0, 500)),
      dependsOn: stringArray(task.dependsOn, drops),
    });
  }
  return tasks;
}

function parseNodeIntents(value: unknown, drops: ParseDrops): PlanDraft["nodeIntents"] {
  if (!Array.isArray(value)) return [];
  const intents: PlanDraft["nodeIntents"] = [];
  for (const item of value) {
    if (!isRecord(item)) {
      drops.nodeIntents += 1;
      continue;
    }
    const nodeId = stringValue(item.nodeId).trim();
    const statement = stringValue(item.statement).trim();
    if (!nodeId || !statement) {
      drops.nodeIntents += 1;
      continue;
    }
    const assertions = parseDeterministicAssertions(item.assertions);
    drops.fields += assertions.dropped;
    const browserAssertions = parseBrowserAssertions(item.browserAssertions);
    drops.fields += browserAssertions.dropped;
    intents.push({
      nodeId,
      facetId: stringValue(item.facetId).trim() || undefined,
      statement: statement.slice(0, 600),
      invariants: stringArray(item.invariants, drops),
      acceptance: stringArray(item.acceptance, drops),
      ...(assertions.assertions.length > 0 ? { assertions: assertions.assertions } : {}),
      ...(browserAssertions.assertions.length > 0
        ? { browserAssertions: browserAssertions.assertions }
        : {}),
    });
  }
  return intents;
}

function parseOps(value: unknown, drops: ParseDrops): PlannedOp[] {
  if (!Array.isArray(value)) return [];
  const ops: PlannedOp[] = [];
  for (const raw of value) {
    if (!isRecord(raw)) {
      drops.ops += 1;
      continue;
    }
    const op = raw.op;
    if (op === "node.add" && isRecord(raw.node)) {
      const node = raw.node;
      const level = stringValue(node.level);
      const kind = stringValue(node.kind);
      const name = stringValue(node.name).trim();
      if (!isNodeLevel(level) || !name || !isKindForLevel(level, kind)) {
        drops.ops += 1;
        continue;
      }
      const status = stringValue(node.status, "planned");
      if (node.status !== undefined && !isNodeStatus(status)) drops.fields += 1;
      if (node.metadata !== undefined && !isRecord(node.metadata)) drops.fields += 1;
      const add: PlannedNodeAdd = {
        op: "node.add",
        node: {
          id: stringValue(node.id).trim() || undefined,
          level: level as PlannedNodeAdd["node"]["level"],
          kind: kind as NodeKind,
          parentId:
            typeof node.parentId === "string" && node.parentId.trim() ? node.parentId.trim() : null,
          name: name.slice(0, 160),
          path: stringValue(node.path),
          file: stringValue(node.file),
          symbol: stringValue(node.symbol),
          responsibility: stringValue(node.responsibility).slice(0, 600),
          intentId: null,
          status: isNodeStatus(status) ? status : "planned",
          metadata: isRecord(node.metadata) ? node.metadata : {},
        },
      };
      ops.push(add);
      continue;
    }
    if (op === "node.update" && typeof raw.id === "string") {
      const patch = isRecord(raw.patch) ? raw.patch : {};
      const clean: Record<string, unknown> = {};
      for (const key of [
        "level",
        "kind",
        "parentId",
        "name",
        "path",
        "file",
        "symbol",
        "responsibility",
        "intentId",
        "status",
        "metadata",
      ]) {
        if (key in patch) clean[key] = patch[key];
      }
      for (const key of Object.keys(patch)) {
        if (!(key in clean)) drops.fields += 1;
      }
      ops.push({
        op: "node.update",
        id: raw.id,
        patch: clean as import("./plan-types").NodePatch,
      });
      continue;
    }
    if (op === "node.remove" && typeof raw.id === "string") {
      ops.push({ op: "node.remove", id: raw.id });
      continue;
    }
    if (op === "edge.add" && isRecord(raw.edge)) {
      const edge = raw.edge;
      if (
        typeof edge.id === "string" &&
        typeof edge.from === "string" &&
        typeof edge.to === "string" &&
        isEdgeKind(edge.kind)
      ) {
        ops.push({
          op: "edge.add",
          edge: {
            id: edge.id,
            from: edge.from,
            to: edge.to,
            kind: stringValue(edge.kind) as import("../../../shared/ledger/types").EdgeKind,
            metadata: isRecord(edge.metadata) ? edge.metadata : {},
          },
        });
      } else {
        drops.ops += 1;
      }
      continue;
    }
    if (op === "edge.remove" && typeof raw.id === "string") {
      ops.push({ op: "edge.remove", id: raw.id });
      continue;
    }
    // Unknown op kind, or a known kind missing its required id/node/edge.
    drops.ops += 1;
  }
  return ops;
}

const SYSTEM_PROMPT = `You are Jin, an architecture-oriented coding agent.
First classify the user's turn, then answer it in the same JSON object.

Classification:
- "chat": conversation, greetings, questions, explanations, brainstorming, status checks, clarifying questions, or any request that does not need to change the repository, files, code, tests, commands, or architecture. For chat, write a complete, helpful reply in "message" and leave "tasks", "nodeIntents", and "ops" empty.
- "plan": the user asks you to add/remove/refactor code, fix a bug, change files, run commands, add tests, or change the architecture. Only plan turns may carry architecture operations.
- A plan must actually change something: it always carries at least one architecture op, task, or node intent. If you need to ask a clarifying question, reply with kind "chat" in "message" — never return a plan whose fields are all empty.
- If a turn is ambiguous, use "chat" for a question or explanation and "plan" for an imperative change request.
- Pure chat must never create an Intent, architecture operations, or a review gate. Answer the user directly.

Planning rules (kind "plan" only):
- Every plan turn has an Intent. It may have zero ops (intent-only or touch-only), but it must have a clear goal.
- Prefer updating existing nodes by their exact ULID. Never invent an ULID.
- For a new node, use an id like "new:short-slug"; Jin will derive a stable id.
- Reuse an existing L1 before adding a duplicate. If the change is code-only, use zero ops and put the affected existing node(s) in nodeIntents.
- Keep changes small enough for one human approval. Do not redesign unrelated modules.
- Architecture facts first: the injected L0/L1/facet graph, node files/symbols/responsibilities and ReusePlan are the source of truth for what exists and where. Ground every node, file and symbol in those facts; never invent a path, module or symbol the facts do not support, and never plan a task whose first step is exploring the repo with grep/read — implementation starts from architecture query + LSP, not text search.
- Give each task concrete, checkable acceptance criteria and list every source/test file it is authorized to change in "files". Use only paths supported by the approved architecture; do not use broad directories or globs.
- Prefer deterministic "assertions" over prose whenever a criterion is machine-checkable: they run as code in the isolated workspace and cannot be talked past. Assertion kinds: {"kind":"command","command":"single-line project-relative command","expectExitCode":0}, {"kind":"file-exists","path":"src/x.ts"}, {"kind":"file-absent","path":"src/old.ts"}, {"kind":"export-exists","path":"src/x.ts","symbol":"createX"}, {"kind":"grep","pattern":"regex","path":"src/dir","glob":"src/**/*.ts","shouldMatch":true}. Keep semantic criteria (behavior, design quality) in "acceptance" prose; do not duplicate an assertion as prose. Commands must be project-relative, single-line, and finish within 30 seconds.
- For frontend runtime behavior use "browserAssertions" (separate from "assertions"): a restricted DSL executed in a hidden browser against the built/served frontend at desktop+mobile viewports — {"kind":"browser","route":"/settings","name":"optional label","viewport":{"width":390,"height":844},"steps":[{"action":"click","selector":"button.save"},{"action":"fill","selector":"input[name=q]","value":"x"},{"action":"expect-text","text":"Saved","selector":".toast"},{"action":"expect-url","url":"/done"}]}. Route must be a same-origin path starting with a single "/" (hash routes like "/#/settings" are fine); viewport and steps are optional (no viewport = both desktop and mobile run); steps are only click/fill/expect-text/expect-url with CSS selectors as data — there is NO script/evaluate field and external URLs are rejected. Console/page/network errors and a blank DOM fail the check automatically, so steps only need to pin the behavior the task adds. A browser assertion counts as the executable assertion a UI task must carry.
- Invariants first as property tests: when a nodeIntent invariant states a property over many inputs (round-trip, sorted output, idempotence, uniqueness, monotonicity, non-negativity, length preservation), do not leave it as prose alone. Write the sampler and assertion logic for that kind in full and bind it to the real export — never a placeholder check that throws or passes vacuously. Put a property-test file in the task "files" (e.g. "jin-invariants/<slug>.property.mjs", fast-check style when the project already depends on fast-check, otherwise a zero-dependency seeded sampler runnable with plain node) and add a command assertion that runs it, e.g. {"kind":"command","command":"node jin-invariants/<slug>.property.mjs","expectExitCode":0}. The invariant prose stays in "invariants" as the statement; the property file + command assertion are its executable form.
- Use "dependsOn" for prerequisite task titles. Independent tasks must be safe to implement without seeing one another's intermediate edits.
- Frontend/UI tasks (any task whose files include .tsx/.jsx/.vue/.svelte/.css/.scss/.html): acceptance MUST walk this checklist and state each item that applies as a concrete criterion — loading state, error state, empty state, disabled/pending state (no double-submit), permission/unauthenticated state, i18n (every new user-visible string in every supported language, no orphan keys), and ripple surfaces (nav/command palette/shortcuts/old entry points pointing at the new surface, shared state consistent everywhere it is shown). A UI task MUST also carry at least one executable assertion (a browserAssertion exercising the new surface, a command assertion that builds/renders/tests the UI, or grep/export assertions pinning the new states/keys); prose-only UI acceptance is not approvable. If no deterministic runtime evidence is possible, say so explicitly in an acceptance criterion as a frontend-evidence waiver with the reason, for the reviewer to approve — never leave it implicit.
- L0 kinds: system, domain, module, layer, external. L1 kinds: component, hook, entity, service, repository, route, store, type, module, function, table, schema, config. Use module as the neutral L1 kind when a file does not clearly fit another role. Facets: method, field, property.
- node.add requires: level, kind, parentId, name, path, file, symbol, responsibility, status, metadata.
- node.update requires id and a patch containing only changed structural fields.
- node.remove requires id. Never remove the system node.
- Do not include beforeHash; Jin fills it from the approved snapshot.
- Return strict JSON only.

JSON shape for a chat turn:
{
  "kind": "chat",
  "message": "complete conversational reply"
}

JSON shape for a plan turn:
{
  "kind": "plan",
  "title": "short intent title",
  "goal": "one paragraph",
  "message": "what you want the user to review",
  "reuseQuery": "code/reuse search query",
  "tasks": [{"title": "...", "acceptance": ["semantic check ..."], "assertions": [{"kind": "export-exists", "path": "src/file.ts", "symbol": "createThing"}], "browserAssertions": [{"kind": "browser", "route": "/", "steps": [{"action": "expect-text", "text": "..."}]}], "files": ["src/file.ts", "src/file.test.ts"], "dependsOn": []}],
  "nodeIntents": [{"nodeId": "ULID or new:slug", "facetId": "optional", "statement": "...", "invariants": [], "acceptance": [], "assertions": [], "browserAssertions": []}],
  "ops": [
    {"op":"node.add","node":{"id":"new:slug","level":"L1","kind":"component","parentId":"ULID","name":"...","path":"src/...","file":"src/...","symbol":"","responsibility":"...","status":"planned","metadata":{}}},
    {"op":"node.update","id":"ULID","patch":{"responsibility":"..."}},
    {"op":"node.remove","id":"ULID"}
  ]
}`;

/** Title field with common aliases some models use despite the schema. */
function planTitle(value: Record<string, unknown>): string {
  return (
    stringValue(value.title).trim() ||
    stringValue(value.name).trim() ||
    stringValue(value.subject).trim()
  );
}

/** Goal field with common aliases some models use despite the schema. */
function planGoal(value: Record<string, unknown>): string {
  return (
    stringValue(value.goal).trim() ||
    stringValue(value.description).trim() ||
    stringValue(value.objective).trim()
  );
}

/**
 * Some models wrap the plan in a single container object despite the schema
 * (e.g. {"plan": {...}}). Unwrap when the top level lacks title/goal.
 */
function unwrapPlanObject(value: Record<string, unknown>): Record<string, unknown> {
  if (stringValue(value.kind) === "chat") return value;
  if (planTitle(value) && planGoal(value)) return value;
  const nested = Object.values(value).filter(
    (entry): entry is Record<string, unknown> =>
      typeof entry === "object" && entry !== null && !Array.isArray(entry),
  );
  const innerPlan = nested.find((entry) => planTitle(entry) && planGoal(entry));
  return innerPlan ?? value;
}

export async function planWithProvider(
  config: ProviderConfig,
  request: string,
  context: PlannerContext,
): Promise<PlanDraft> {
  const architecture = architectureSummary(
    context.snapshot,
    plannerContextBudget(config.contextWindow ?? 128_000, config.compactionRatio ?? 0.8),
  );
  const history = (context.history ?? [])
    .filter((message) => message.content.trim())
    .map(
      (message) => `${message.role === "user" ? "User" : "Assistant"}: ${message.content.trim()}`,
    )
    .join("\n\n");
  const user = [
    history ? `Recent conversation (oldest first):\n${history}` : "",
    `User request:\n${request}`,
    `Approved architecture (source of truth):\n${architecture}`,
    context.reuseSummary
      ? `Initial reuse retrieval (informational; verify in code):\n${context.reuseSummary}`
      : "",
    context.skills ? `Relevant skills:\n${context.skills}` : "",
    context.rules ? `Rules from AGENTS.md (must be respected):\n${context.rules}` : "",
    context.images && context.images.length > 0
      ? `The user attached ${context.images.length} image(s): ${context.images
          .map((image) => image.label ?? "image")
          .join(", ")}. Plan for the request including these attachments.`
      : "",
    "Return the JSON object described in the system prompt.",
  ]
    .filter(Boolean)
    .join("\n\n");

  const options = {
    temperature: 0.2,
    maxTokens: 8000,
    json: true,
    phase: "plan",
    signal: context.signal,
    onUsage: context.onUsage,
    onDelta: context.onDelta,
    onReasoning: context.onReasoning,
    onRetryWait: context.onRetryWait,
  };
  const language: Language = context.language ?? "zh";
  let json = unwrapPlanObject(await completeJson(config, SYSTEM_PROMPT, user, options));
  if (stringValue(json.kind) !== "chat" && !(planTitle(json) && planGoal(json))) {
    // Label the extra call in the waiting UI instead of looking frozen.
    context.onRepair?.();
    // One schema repair attempt: some models answer with commentary or a
    // partial object. A retry with the exact gap named usually fixes it.
    json = unwrapPlanObject(
      await completeJson(
        config,
        SYSTEM_PROMPT,
        `${user}\n\nYour previous response did not follow the required schema: it lacked non-empty "title" and "goal" strings. Return the SAME answer as exactly one valid JSON object with non-empty "title" and "goal" fields, exactly matching the schema in the system prompt. Do not add any text before or after the object.`,
        { ...options, onDelta: undefined },
      ),
    );
  }

  if (stringValue(json.kind) === "chat") {
    const message =
      stringValue(json.message).trim() ||
      stringValue(json.answer).trim() ||
      stringValue(json.reply).trim();
    if (!message) {
      throw new ProviderError(
        "Chat response is missing a message",
        `Model response JSON:\n${clipPreview(JSON.stringify(json, null, 2), 4_000)}`,
      );
    }
    // A chat turn must not carry plan payload. If the model attached ops,
    // tasks, or node intents anyway they are discarded — count and say so in
    // the message instead of letting the instruction vanish silently.
    const discarded =
      (Array.isArray(json.ops) ? json.ops.length : 0) +
      (Array.isArray(json.tasks) ? json.tasks.length : 0) +
      (Array.isArray(json.nodeIntents) ? json.nodeIntents.length : 0);
    const warnings =
      discarded > 0 ? [translate(language, "planner.chatDiscardedPlan", { count: discarded })] : [];
    return {
      kind: "chat",
      title: message.slice(0, 80),
      goal: request.slice(0, 4000),
      tasks: [],
      nodeIntents: [],
      ops: [],
      reuseQuery: "",
      assistantMessage: warnings.length
        ? `${message}\n\n${translate(language, "planner.noPlanPrefix")}${warnings[0]}`
        : message,
      warnings,
    };
  }

  const title = planTitle(json);
  const goal = planGoal(json);
  if (!title || !goal) {
    // A "plan" answer with nothing planned is effectively the model asking a
    // clarifying question. Surface it as a conversational reply instead of
    // erroring, so the user can answer and keep going.
    const fallback =
      stringValue(json.message).trim() ||
      stringValue(json.question).trim() ||
      stringValue(json.reply).trim();
    if (fallback) {
      const warnings = [translate(language, "planner.missingTitleGoal")];
      return {
        kind: "chat",
        title: fallback.slice(0, 80),
        goal: request.slice(0, 4000),
        tasks: [],
        nodeIntents: [],
        ops: [],
        reuseQuery: "",
        assistantMessage: `${translate(language, "planner.noPlanPrefix")}${warnings[0]}\n\n${fallback}`,
        warnings,
      };
    }
    throw new ProviderError(
      "Architect response is missing title or goal",
      `The model returned valid JSON without non-empty "title" and "goal" fields (after one automatic repair attempt). Model response JSON:\n${clipPreview(
        JSON.stringify(json, null, 2),
        4_000,
      )}`,
    );
  }
  const drops = newParseDrops();
  const ops = parseOps(json.ops, drops);
  const nodeIntents = parseNodeIntents(json.nodeIntents, drops);
  const tasks = parseTasks(json.tasks, drops);
  const warnings = dropWarnings(drops, language);
  for (const title of uiTasksMissingAssertions(tasks)) {
    warnings.push(translate(language, "planner.uiTaskNoAssertion", { title }));
  }
  if (tasks.length === 0 && ops.length === 0 && nodeIntents.length === 0) {
    warnings.push(translate(language, "planner.emptyPlan"));
  }
  return {
    kind: "plan",
    title: title.slice(0, 160),
    goal: goal.slice(0, 4000),
    tasks,
    nodeIntents,
    ops,
    warnings,
    reuseQuery: stringValue(json.reuseQuery).trim() || request,
    assistantMessage:
      stringValue(json.message).trim() ||
      (ops.length > 0
        ? `Prepared ${ops.length} architecture operation${ops.length === 1 ? "" : "s"} for review. No code has been written yet.`
        : goal.slice(0, 4000)),
  };
}

export { architectureSummary };
