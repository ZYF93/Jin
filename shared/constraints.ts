/**
 * Deterministic assertions and standing constraint rules.
 *
 * Two related ideas live here because they share one executor:
 *
 * - A {@link DeterministicAssertion} is a machine-checkable acceptance
 *   criterion attached to a plan task or node intent. Unlike the free-text
 *   `acceptance` strings (judged by a model), an assertion is evaluated by
 *   code against the isolated implementation workspace, and a failure is a
 *   hard failure the model acceptance review cannot override.
 * - A {@link ConstraintRule} is a standing, project-level rule distilled
 *   from a user correction ("don't use X", "src/ui must not import the db
 *   layer"). Rules persist in `.jin/constraints.json` (versionable with the
 *   project) and run on every implementation, next to the project checks.
 *   A correction first becomes a {@link ConstraintProposal}; only a human
 *   approval turns it into an enabled rule, so the model can never write
 *   its own standing orders.
 *
 * This module is pure (types + parsing + description) so the renderer, the
 * planner, and the main process share one shape. Execution lives in
 * `electron/core/constraints/`.
 */

export type DeterministicAssertion =
  | {
      kind: "command";
      /** Single-line, project-relative shell command (shell-guarded at run time). */
      command: string;
      /** Expected exit code; defaults to 0. */
      expectExitCode?: number;
      name?: string;
    }
  | { kind: "file-exists"; path: string; name?: string }
  | { kind: "file-absent"; path: string; name?: string }
  | { kind: "export-exists"; path: string; symbol: string; name?: string }
  | {
      kind: "grep";
      /** Regular expression source, tested per file. */
      pattern: string;
      /** Project-relative file or directory prefix to scope the search. */
      path?: string;
      /** Glob over project-relative paths, e.g. `src/**` + `/*.ts`. */
      glob?: string;
      /** True (default): at least one hit required. False: no hit allowed. */
      shouldMatch?: boolean;
      name?: string;
    };

export type AssertionKind = DeterministicAssertion["kind"];

interface ConstraintRuleBase {
  id: string;
  name: string;
  enabled: boolean;
  /** Where the rule came from, e.g. `manual`, `review-feedback`, `acceptance-failure`. */
  source: string;
  createdAt: string;
  /** Who approved (or manually added) the rule; absent on pre-existing rules. */
  approvedBy?: string;
  approvedAt?: string;
  /** When/why the rule was last disabled; cleared on re-enable. */
  disabledAt?: string;
  disabledReason?: string;
  /** Times this rule failed an acceptance check round (since instrumentation). */
  interceptCount?: number;
  lastInterceptAt?: string;
}

export type ConstraintRule = ConstraintRuleBase &
  (
    | {
        kind: "forbidden-import";
        /** Project-relative path prefix of the importing files. */
        from: string;
        /** Regular expression matched against import/require specifiers. */
        to: string;
      }
    | {
        kind: "forbidden-pattern";
        /** Regular expression that must not appear. */
        pattern: string;
        /** Optional project-relative path prefixes / globs scoping the rule. */
        paths?: string[];
      }
    | {
        kind: "command";
        command: string;
        expectExitCode?: number;
      }
  );

export type ConstraintRuleKind = ConstraintRule["kind"];

/**
 * A correction distilled into a draft rule, awaiting human approval.
 * Proposals are stored next to the rules but are never evaluated: the
 * embedded rule stays `enabled: false` and outside the rules list until
 * approval moves it in.
 */
/** A file that approval of a proposal would write (property-test template). */
export interface ConstraintFileDraft {
  /** Project-relative path; validated again at approval time. */
  path: string;
  content: string;
}

export interface ConstraintProposal {
  id: string;
  rule: ConstraintRule;
  /** The correction text the draft was distilled from. */
  correctionText: string;
  source: string;
  createdAt: string;
  /**
   * Optional file draft carried by the proposal (invariant property-test
   * template). It is NOT on disk while pending: approval writes it (refusing
   * to overwrite a differing existing file) and enables the rule; rejection
   * discards it. The model can propose a draft but can never land it alone.
   */
  fileDraft?: ConstraintFileDraft;
}

/** On-disk shape of `.jin/constraints.json`. */
export interface ConstraintStoreFile {
  version: 1;
  rules: ConstraintRule[];
  proposals: ConstraintProposal[];
}

/** What the renderer sees: rules + pending proposals + a visible load error. */
export interface ConstraintState {
  rules: ConstraintRule[];
  proposals: ConstraintProposal[];
  /** Non-null when `.jin/constraints.json` exists but could not be used. */
  error: string | null;
}

export const EMPTY_CONSTRAINT_STATE: ConstraintState = { rules: [], proposals: [], error: null };

/** Audit payload for the WAL `constraint` record (see shared/wal/types). */
export interface ConstraintAudit {
  id: string;
  action: "proposed" | "approved" | "rejected" | "toggled" | "deleted";
  ruleId: string;
  proposalId?: string;
  name: string;
  detail: string;
  createdAt: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanString(value: unknown, max = 500): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

/** A project-relative path: no absolute paths, no `..` escape, no NUL. */
export function isRelativeProjectPath(value: string): boolean {
  const slashed = value.replace(/\\/g, "/").trim();
  if (!slashed || slashed.includes("\0") || slashed.startsWith("/") || /^[A-Za-z]:/.test(slashed)) {
    return false;
  }
  return !slashed.split("/").some((part) => part === "..");
}

export function compilesAsRegExp(pattern: string): boolean {
  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}

function exitCode(value: unknown): number | undefined | null {
  if (value === undefined) return undefined;
  return Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 255
    ? (value as number)
    : null;
}

/**
 * Parse one untrusted assertion (planner output, hand-edited JSON).
 * Returns null for anything malformed; callers count the drop instead of
 * silently approving a trimmed plan.
 */
export function parseDeterministicAssertion(value: unknown): DeterministicAssertion | null {
  if (!isRecord(value)) return null;
  const name = cleanString(value.name, 160) || undefined;
  switch (value.kind) {
    case "command": {
      const command = cleanString(value.command, 500);
      const expect = exitCode(value.expectExitCode);
      if (!command || /[\r\n]/.test(command) || expect === null) return null;
      return {
        kind: "command",
        command,
        ...(expect !== undefined ? { expectExitCode: expect } : {}),
        ...(name ? { name } : {}),
      };
    }
    case "file-exists":
    case "file-absent": {
      const path = cleanString(value.path);
      if (!isRelativeProjectPath(path)) return null;
      return { kind: value.kind, path, ...(name ? { name } : {}) };
    }
    case "export-exists": {
      const path = cleanString(value.path);
      const symbol = cleanString(value.symbol, 160);
      if (!isRelativeProjectPath(path) || !/^(?:default|[A-Za-z_$][\w$]*)$/.test(symbol)) {
        return null;
      }
      return { kind: "export-exists", path, symbol, ...(name ? { name } : {}) };
    }
    case "grep": {
      const pattern = typeof value.pattern === "string" ? value.pattern.slice(0, 500) : "";
      if (!pattern || !compilesAsRegExp(pattern)) return null;
      const path = cleanString(value.path) || undefined;
      if (path !== undefined && !isRelativeProjectPath(path)) return null;
      const glob = cleanString(value.glob) || undefined;
      if (glob !== undefined && !isRelativeProjectPath(glob)) return null;
      if (value.shouldMatch !== undefined && typeof value.shouldMatch !== "boolean") return null;
      return {
        kind: "grep",
        pattern,
        ...(path ? { path } : {}),
        ...(glob ? { glob } : {}),
        ...(value.shouldMatch !== undefined ? { shouldMatch: value.shouldMatch } : {}),
        ...(name ? { name } : {}),
      };
    }
    default:
      return null;
  }
}

export const MAX_ASSERTIONS_PER_OWNER = 20;

/** Parse an assertion list, reporting how many entries were dropped. */
export function parseDeterministicAssertions(value: unknown): {
  assertions: DeterministicAssertion[];
  dropped: number;
} {
  if (value === undefined) return { assertions: [], dropped: 0 };
  if (!Array.isArray(value)) return { assertions: [], dropped: 1 };
  const assertions: DeterministicAssertion[] = [];
  let dropped = 0;
  for (const item of value) {
    const parsed = parseDeterministicAssertion(item);
    if (!parsed || assertions.length >= MAX_ASSERTIONS_PER_OWNER) dropped += 1;
    else assertions.push(parsed);
  }
  return { assertions, dropped };
}

/** One-line human description, used as the check name and in review UI. */
export function describeAssertion(assertion: DeterministicAssertion): string {
  if (assertion.name?.trim()) return assertion.name.trim();
  switch (assertion.kind) {
    case "command":
      return `$ ${assertion.command} (exit ${assertion.expectExitCode ?? 0})`;
    case "file-exists":
      return `file exists: ${assertion.path}`;
    case "file-absent":
      return `file absent: ${assertion.path}`;
    case "export-exists":
      return `export ${assertion.symbol} in ${assertion.path}`;
    case "grep": {
      const scope = assertion.path ?? assertion.glob ?? "project";
      return assertion.shouldMatch === false
        ? `grep /${assertion.pattern}/ absent in ${scope}`
        : `grep /${assertion.pattern}/ in ${scope}`;
    }
  }
}

/** Every assertion an intent carries, deduplicated (task + node intent). */
export function intentAssertions(intent: {
  tasks: ReadonlyArray<{ assertions?: readonly DeterministicAssertion[] }>;
  nodeIntents: ReadonlyArray<{ assertions?: readonly DeterministicAssertion[] }>;
}): DeterministicAssertion[] {
  const seen = new Set<string>();
  const assertions: DeterministicAssertion[] = [];
  for (const owner of [...intent.tasks, ...intent.nodeIntents]) {
    for (const assertion of owner.assertions ?? []) {
      const key = JSON.stringify(assertion);
      if (seen.has(key)) continue;
      seen.add(key);
      assertions.push(assertion);
    }
  }
  return assertions;
}

/**
 * Browser assertion: a restricted DSL for frontend runtime acceptance —
 * open a same-origin route in a hidden browser, optionally click/fill, then
 * expect visible text / URL. Deliberately NOT a {@link DeterministicAssertion}
 * kind: the assertion executor (`electron/core/constraints/evaluate.ts`) has
 * no browser route, and a union member it silently skips would let a browser
 * criterion count as acceptance without ever running. Instead intents carry
 * these in a separate `browserAssertions` field, executed by the frontend
 * verification stage (`electron/core/verify/frontend-verify.ts` driving
 * `runBrowserVerify`) in the same deterministic stage as the assertions.
 *
 * The DSL has no script escape hatch: no evaluate/code field exists, the
 * parser rejects one if offered, routes are same-origin paths only (no
 * scheme, no host, no protocol-relative `//host`), and selectors/values are
 * data the evaluator JSON-encodes into its own fixed scripts.
 */
export type BrowserStep =
  | { action: "click"; selector: string }
  | { action: "fill"; selector: string; value: string }
  | {
      action: "expect-text";
      /** Visible text that must appear (whitespace-normalized substring). */
      text: string;
      /** Scope the search to this element; default the whole body. */
      selector?: string;
    }
  | {
      action: "expect-url";
      /**
       * Same-origin path the page must be on. With a query string the full
       * path+query must match; without one only the pathname must match.
       */
      url: string;
    };

export interface BrowserAssertion {
  kind: "browser";
  /** Same-origin route path, e.g. `/settings?tab=api` or `/#/settings`. */
  route: string;
  viewport?: { width: number; height: number };
  steps?: BrowserStep[];
  name?: string;
}

export const MAX_BROWSER_STEPS = 20;
export const MAX_BROWSER_ASSERTIONS = 10;

/** Fields that would turn the DSL into arbitrary script; always rejected. */
const BROWSER_SCRIPT_FIELDS = ["script", "evaluate", "code", "js", "javascript", "expression"];

function hasScriptField(record: Record<string, unknown>): boolean {
  return BROWSER_SCRIPT_FIELDS.some((field) => field in record);
}

/**
 * A same-origin route path: single leading slash (not protocol-relative),
 * no scheme/host, no backslash (browsers treat `\` as `/` in URLs, which
 * would smuggle a host past the slash check), no whitespace/control chars.
 */
function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function isBrowserRoutePath(value: string): boolean {
  if (!value || value.length > 500) return false;
  if (!value.startsWith("/") || value.startsWith("//")) return false;
  if (/[\s\\]/.test(value) || hasControlChar(value)) return false;
  return true;
}

/**
 * A CSS selector as data. Script cannot ride in a selector the evaluator
 * JSON-encodes, so this only rejects shapes that are never valid selectors
 * or smell like markup/script smuggling.
 */
function isBrowserSelector(value: string): boolean {
  if (!value || value.length > 200) return false;
  if (/[<`]/.test(value) || hasControlChar(value)) return false;
  if (/javascript\s*:/i.test(value)) return false;
  return true;
}

function parseBrowserStep(value: unknown): BrowserStep | null {
  if (!isRecord(value) || hasScriptField(value)) return null;
  switch (value.action) {
    case "click": {
      const selector = cleanString(value.selector, 200);
      return isBrowserSelector(selector) ? { action: "click", selector } : null;
    }
    case "fill": {
      const selector = cleanString(value.selector, 200);
      const fillValue = typeof value.value === "string" ? value.value : null;
      if (!isBrowserSelector(selector) || fillValue === null || fillValue.length > 500) {
        return null;
      }
      if (fillValue.includes("\0")) return null;
      return { action: "fill", selector, value: fillValue };
    }
    case "expect-text": {
      const text = cleanString(value.text, 300);
      if (!text) return null;
      const selector = cleanString(value.selector, 200) || undefined;
      if (selector !== undefined && !isBrowserSelector(selector)) return null;
      return { action: "expect-text", text, ...(selector ? { selector } : {}) };
    }
    case "expect-url": {
      const url = cleanString(value.url, 500);
      return isBrowserRoutePath(url) ? { action: "expect-url", url } : null;
    }
    default:
      return null;
  }
}

/**
 * Parse one untrusted browser assertion (planner output, hand-edited JSON).
 * Returns null for anything malformed — including any attempt to attach a
 * script field or an external URL; callers count the drop.
 */
export function parseBrowserAssertion(value: unknown): BrowserAssertion | null {
  if (!isRecord(value) || value.kind !== "browser" || hasScriptField(value)) return null;
  const route = cleanString(value.route, 500);
  if (!isBrowserRoutePath(route)) return null;
  const name = cleanString(value.name, 160) || undefined;
  let viewport: BrowserAssertion["viewport"];
  if (value.viewport !== undefined) {
    if (!isRecord(value.viewport)) return null;
    const { width, height } = value.viewport;
    if (
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      (width as number) < 240 ||
      (width as number) > 3_840 ||
      (height as number) < 240 ||
      (height as number) > 2_160
    ) {
      return null;
    }
    viewport = { width: width as number, height: height as number };
  }
  let steps: BrowserStep[] | undefined;
  if (value.steps !== undefined) {
    if (!Array.isArray(value.steps) || value.steps.length > MAX_BROWSER_STEPS) return null;
    steps = [];
    for (const rawStep of value.steps) {
      const step = parseBrowserStep(rawStep);
      if (!step) return null;
      steps.push(step);
    }
    if (steps.length === 0) steps = undefined;
  }
  return {
    kind: "browser",
    route,
    ...(viewport ? { viewport } : {}),
    ...(steps ? { steps } : {}),
    ...(name ? { name } : {}),
  };
}

/** Parse a browser-assertion list, reporting how many entries were dropped. */
export function parseBrowserAssertions(value: unknown): {
  assertions: BrowserAssertion[];
  dropped: number;
} {
  if (value === undefined) return { assertions: [], dropped: 0 };
  if (!Array.isArray(value)) return { assertions: [], dropped: 1 };
  const assertions: BrowserAssertion[] = [];
  let dropped = 0;
  for (const item of value) {
    const parsed = parseBrowserAssertion(item);
    if (!parsed || assertions.length >= MAX_BROWSER_ASSERTIONS) dropped += 1;
    else assertions.push(parsed);
  }
  return { assertions, dropped };
}

export function isBrowserAssertion(value: unknown): value is BrowserAssertion {
  return parseBrowserAssertion(value) !== null;
}

/**
 * Structural validation of an already-typed assertion (e.g. built in code,
 * bypassing the parser). Returns an error message or null. The evaluator
 * runs this before navigating, so a hand-built assertion cannot smuggle an
 * external route past the parser's checks.
 */
export function validateBrowserAssertion(assertion: BrowserAssertion): string | null {
  if (!isBrowserRoutePath(assertion.route)) {
    return `browser route must be a same-origin path starting with a single "/": ${assertion.route}`;
  }
  if (assertion.viewport) {
    const { width, height } = assertion.viewport;
    if (
      !Number.isInteger(width) ||
      !Number.isInteger(height) ||
      width < 240 ||
      width > 3_840 ||
      height < 240 ||
      height > 2_160
    ) {
      return `browser viewport out of range (240..3840 x 240..2160): ${width}x${height}`;
    }
  }
  const steps = assertion.steps ?? [];
  if (steps.length > MAX_BROWSER_STEPS) {
    return `browser assertion has ${steps.length} steps; at most ${MAX_BROWSER_STEPS} allowed`;
  }
  for (const step of steps) {
    if (parseBrowserStep(step) === null) {
      return `invalid browser step: ${JSON.stringify(step).slice(0, 200)}`;
    }
  }
  return null;
}

/** One-line human description, used as the check name and in review UI. */
export function describeBrowserAssertion(assertion: BrowserAssertion): string {
  if (assertion.name?.trim()) return assertion.name.trim();
  const steps = assertion.steps ?? [];
  const expects = steps.filter(
    (step) => step.action === "expect-text" || step.action === "expect-url",
  ).length;
  const viewport = assertion.viewport
    ? ` @${assertion.viewport.width}x${assertion.viewport.height}`
    : "";
  return `browser ${assertion.route}${viewport} (${steps.length} step(s), ${expects} expectation(s))`;
}

/** Every browser assertion an intent carries, deduplicated (task + node intent). */
export function intentBrowserAssertions(intent: {
  tasks: ReadonlyArray<{ browserAssertions?: readonly BrowserAssertion[] }>;
  nodeIntents: ReadonlyArray<{ browserAssertions?: readonly BrowserAssertion[] }>;
}): BrowserAssertion[] {
  const seen = new Set<string>();
  const assertions: BrowserAssertion[] = [];
  for (const owner of [...intent.tasks, ...intent.nodeIntents]) {
    for (const assertion of owner.browserAssertions ?? []) {
      const key = JSON.stringify(assertion);
      if (seen.has(key)) continue;
      seen.add(key);
      assertions.push(assertion);
    }
  }
  return assertions;
}

/**
 * Structural validation of a rule draft (everything except the shell guard,
 * which only the main process can apply). Returns an error message or null.
 */
export function validateConstraintRule(rule: ConstraintRule): string | null {
  if (!rule.id.trim()) return "constraint rule id is required";
  if (!rule.name.trim()) return "constraint rule name is required";
  switch (rule.kind) {
    case "forbidden-import":
      if (!isRelativeProjectPath(rule.from)) {
        return `forbidden-import "from" must be a project-relative path prefix: ${rule.from}`;
      }
      if (!rule.to.trim() || !compilesAsRegExp(rule.to)) {
        return `forbidden-import "to" must be a valid regular expression: ${rule.to}`;
      }
      return null;
    case "forbidden-pattern":
      if (!rule.pattern || !compilesAsRegExp(rule.pattern)) {
        return `forbidden-pattern pattern must be a valid regular expression: ${rule.pattern}`;
      }
      for (const path of rule.paths ?? []) {
        if (!isRelativeProjectPath(path)) {
          return `forbidden-pattern path must be project-relative: ${path}`;
        }
      }
      return null;
    case "command":
      if (!rule.command.trim() || /[\r\n]/.test(rule.command)) {
        return "constraint command must be a single line";
      }
      if (exitCode(rule.expectExitCode) === null) {
        return "constraint command expectExitCode must be an integer in 0..255";
      }
      return null;
  }
}

/** Parse one untrusted rule; null when malformed or structurally invalid. */
export function parseConstraintRule(value: unknown): ConstraintRule | null {
  if (!isRecord(value)) return null;
  const base: ConstraintRuleBase = {
    id: cleanString(value.id, 160),
    name: cleanString(value.name, 200),
    enabled: value.enabled === true,
    source: cleanString(value.source, 80) || "manual",
    createdAt: cleanString(value.createdAt, 64),
    ...(cleanString(value.approvedBy, 120)
      ? { approvedBy: cleanString(value.approvedBy, 120) }
      : {}),
    ...(cleanString(value.approvedAt, 64) ? { approvedAt: cleanString(value.approvedAt, 64) } : {}),
    ...(cleanString(value.disabledAt, 64) ? { disabledAt: cleanString(value.disabledAt, 64) } : {}),
    ...(cleanString(value.disabledReason, 300)
      ? { disabledReason: cleanString(value.disabledReason, 300) }
      : {}),
    ...(typeof value.interceptCount === "number" &&
    Number.isFinite(value.interceptCount) &&
    value.interceptCount > 0
      ? { interceptCount: Math.round(value.interceptCount) }
      : {}),
    ...(cleanString(value.lastInterceptAt, 64)
      ? { lastInterceptAt: cleanString(value.lastInterceptAt, 64) }
      : {}),
  };
  let rule: ConstraintRule | null = null;
  if (value.kind === "forbidden-import") {
    rule = {
      ...base,
      kind: "forbidden-import",
      from: cleanString(value.from),
      to: cleanString(value.to),
    };
  } else if (value.kind === "forbidden-pattern") {
    const paths = Array.isArray(value.paths)
      ? value.paths.map((path) => cleanString(path)).filter(Boolean)
      : undefined;
    rule = {
      ...base,
      kind: "forbidden-pattern",
      pattern: typeof value.pattern === "string" ? value.pattern.slice(0, 500) : "",
      ...(paths && paths.length > 0 ? { paths } : {}),
    };
  } else if (value.kind === "command") {
    const expect = exitCode(value.expectExitCode);
    if (expect === null) return null;
    rule = {
      ...base,
      kind: "command",
      command: cleanString(value.command, 500),
      ...(expect !== undefined ? { expectExitCode: expect } : {}),
    };
  }
  if (!rule || validateConstraintRule(rule) !== null) return null;
  return rule;
}

export function parseConstraintFileDraft(value: unknown): ConstraintFileDraft | null {
  if (!isRecord(value)) return null;
  const path = cleanString(value.path);
  const content = typeof value.content === "string" ? value.content : "";
  if (!isRelativeProjectPath(path) || !content || content.length > 64_000) return null;
  // Drafts may never target ledger/VCS/dependency internals.
  const first = path.replace(/\\/g, "/").split("/")[0];
  if (first === ".jin" || first === ".git" || first === "node_modules") return null;
  return { path: path.replace(/\\/g, "/"), content };
}

export function parseConstraintProposal(value: unknown): ConstraintProposal | null {
  if (!isRecord(value)) return null;
  const rule = parseConstraintRule(value.rule);
  const id = cleanString(value.id, 160);
  if (!rule || !id) return null;
  const fileDraft =
    value.fileDraft === undefined ? undefined : parseConstraintFileDraft(value.fileDraft);
  // A malformed draft drops the whole proposal: approving it must never
  // write a file the parser could not validate.
  if (value.fileDraft !== undefined && !fileDraft) return null;
  return {
    id,
    // A pending proposal's rule is never enabled, whatever the file says.
    rule: { ...rule, enabled: false },
    correctionText: cleanString(value.correctionText, 2_000),
    source: cleanString(value.source, 80) || rule.source,
    createdAt: cleanString(value.createdAt, 64) || rule.createdAt,
    ...(fileDraft ? { fileDraft } : {}),
  };
}

/** One-line description of a rule body, for lists and audit details. */
export function describeConstraintRule(rule: ConstraintRule): string {
  switch (rule.kind) {
    case "forbidden-import":
      return `${rule.from} must not import /${rule.to}/`;
    case "forbidden-pattern":
      return `/${rule.pattern}/ forbidden${rule.paths?.length ? ` in ${rule.paths.join(", ")}` : ""}`;
    case "command":
      return `$ ${rule.command} (exit ${rule.expectExitCode ?? 0})`;
  }
}
