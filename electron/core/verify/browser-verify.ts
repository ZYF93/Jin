import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { canonicalExistingPathAsync } from "../canonical-path";
import { createServer, type Server } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import type * as Electron from "electron";
import type { CheckArtifact, ImplementationCheck } from "../../../shared/ledger/types";
import {
  describeBrowserAssertion,
  validateBrowserAssertion,
  type BrowserAssertion,
  type BrowserStep,
} from "../../../shared/constraints";
import {
  evaluateDomSnapshot,
  summariseDomFindings,
  type DomNodeSnapshot,
  type DomSnapshot,
} from "./responsive-a11y";

/**
 * Browser runtime verification: load the project's frontend in a hidden
 * browser window, collect runtime evidence (console, uncaught page errors,
 * failed network requests, DOM snapshot, screenshot), and evaluate
 * {@link BrowserAssertion}s (the restricted DSL in shared/constraints)
 * against the live page. This catches the class typecheck/test/lint and
 * the startup smoke check cannot see: "serves HTTP 200, but renders blank /
 * throws on mount / 404s its own API".
 *
 * Layering, so the core is unit-testable without Electron:
 * - Core ({@link runBrowserVerify}): assertion evaluation, evidence
 *   classification, artifact writing. Talks only to the injectable
 *   {@link BrowserDriver} interface; tests drive it with a fake page.
 * - Electron adapter (bottom of file): a hidden BrowserWindow with an
 *   in-memory session partition, navigation locked to the target origin.
 *   Electron is loaded dynamically and only inside the adapter, so importing
 *   this module in plain Node (tests, CLI) never loads Electron.
 *
 * Honest limits:
 * - No Electron (headless test process, CLI) or no display: every check is
 *   an explicit `skip` naming the reason — never a pass. A skip does not
 *   verify anything; the usual skipped-check semantics apply.
 * - The target must be a loopback http(s) origin (dev server or
 *   {@link serveStaticDirectory} over build output). External origins are
 *   refused: acceptance must not depend on, or leak clicks/fills to, a
 *   third-party site. Cross-origin subresource failures are warnings, not
 *   hard failures (offline CDN/fonts are environment, not the change);
 *   same-origin failures are hard. `favicon.ico` 404s are warnings.
 * - Page-error capture is console-message + an injected error collector;
 *   an unhandled rejection before injection can be missed. Uncaught
 *   exceptions still surface as console errors and fail the check.
 * - A screenshot artifact is evidence for a human/repair agent to open;
 *   nothing here judges pixels.
 */

export interface BrowserConsoleEntry {
  level: "error" | "warning" | "info" | "log" | "debug";
  message: string;
  source?: string;
  line?: number;
}

export interface BrowserPageError {
  message: string;
  stack?: string;
}

export interface BrowserNetworkFailure {
  url: string;
  method?: string;
  /** HTTP status when the request completed with an error status. */
  status?: number;
  /** Transport error (e.g. `net::ERR_CONNECTION_REFUSED`) when it did not. */
  error?: string;
  resourceType?: string;
}

export interface BrowserPageSnapshot {
  url: string;
  title: string;
  /** Visible body text (innerText), truncated by the driver. */
  bodyText: string;
  elementCount: number;
  visibleElementCount: number;
  /** True when bodyText hit the driver cap and is a prefix of the page text. */
  bodyTextTruncated?: boolean;
  /** True when the visible-element scan hit its cap (count is a floor). */
  visibleCountTruncated?: boolean;
}

export interface BrowserActionResult {
  ok: boolean;
  error?: string;
  /** `not-found`/`not-actionable` are retried until the step timeout. */
  errorKind?: "not-found" | "not-actionable" | "invalid-selector" | "error";
}

/**
 * The page operations the core needs. The Electron adapter implements this
 * over a hidden BrowserWindow; tests implement it over a fake page. All
 * page-side script lives behind this interface — assertion data (selectors,
 * fill values) crosses it as data, never as code.
 */
export interface BrowserDriver {
  navigate(url: string): Promise<void>;
  setViewport(viewport: { width: number; height: number }): Promise<void>;
  click(selector: string): Promise<BrowserActionResult>;
  fill(selector: string, value: string): Promise<BrowserActionResult>;
  /** Visible text of the element (or body when omitted); null if absent. */
  pageText(selector?: string): Promise<string | null>;
  snapshot(): Promise<BrowserPageSnapshot>;
  /**
   * Optional responsive/a11y DOM snapshot (see responsive-a11y.ts). When
   * the driver provides it, the core evaluates the subset rules and merges
   * findings into the check; drivers without it simply skip that layer
   * (the detail says the subset did not run — never a silent pass).
   */
  domSnapshot?(viewportName: string): Promise<DomSnapshot>;
  /** PNG bytes of the current viewport. */
  screenshot(): Promise<Uint8Array>;
  currentUrl(): string;
  onConsole(listener: (entry: BrowserConsoleEntry) => void): void;
  onPageError(listener: (error: BrowserPageError) => void): void;
  onNetworkFailure(listener: (failure: BrowserNetworkFailure) => void): void;
  close(): Promise<void> | void;
}

/**
 * Login material resolved from the environment at run time (frontend-config
 * `auth.envVar`). The value transits memory only: it is injected into the
 * driver's isolated session and must never be logged, written to an
 * artifact, or included in a check detail.
 */
export interface BrowserAuthInjection {
  mode: "cookie-env" | "header-env" | "storage-state-env";
  material: string;
}

export interface BrowserDriverCreateOptions {
  viewport?: { width: number; height: number };
  /** Navigation outside this origin must be blocked and reported. */
  allowedOrigin: string;
  navigationTimeoutMs: number;
  auth?: BrowserAuthInjection;
}

export interface BrowserDriverFactory {
  create(options: BrowserDriverCreateOptions): Promise<BrowserDriver>;
}

/**
 * The browser cannot run in this process/environment (no Electron, no
 * display, app not ready). Distinct from a page failure: the core turns it
 * into an explicit skip, never a pass and never a project failure.
 */
export class BrowserUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BrowserUnavailableError";
  }
}

export interface BrowserVerifyOptions {
  /** Loopback origin serving the frontend, e.g. `http://127.0.0.1:5173`. */
  baseUrl: string;
  /**
   * Assertions to evaluate, one check each. Empty/absent: a single runtime
   * evidence check on `route` (default `/`).
   */
  assertions?: readonly BrowserAssertion[];
  route?: string;
  viewport?: { width: number; height: number };
  /** Per-navigation / per-step timeout. Clamped to 1s..60s, default 10s. */
  timeoutMs?: number;
  /** Wait after load/steps for async errors to surface. Default 500ms. */
  settleMs?: number;
  /**
   * Directory for evidence artifacts (screenshot PNG, console/network JSON,
   * DOM text). Without it, evidence lives only in the check detail and no
   * artifacts are attached — the detail says so.
   */
  artifactDir?: string;
  /** Make cross-origin network failures hard failures too. Default false. */
  failOnExternalNetwork?: boolean;
  signal?: AbortSignal;
  /** Injectable for tests; defaults to the Electron adapter. */
  driverFactory?: BrowserDriverFactory;
  /** Login material to inject into the driver session; see BrowserAuthInjection. */
  auth?: BrowserAuthInjection;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_SETTLE_MS = 500;
const POLL_MS = 100;
const MAX_EVIDENCE_ENTRIES = 100;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function abortError(): Error {
  const error = new Error("Browser verification cancelled");
  error.name = "AbortError";
  return error;
}

function clamp(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolveSleep, rejectSleep) => {
    if (signal?.aborted) {
      rejectSleep(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolveSleep();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      rejectSleep(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Race one driver call against its deadline and the caller's signal.
 * A hung driver (dead renderer, wedged executeJavaScript) must never
 * hang the whole verification — and Stop must interrupt a driver call
 * already in flight, not only the sleeps between polls. The losing
 * driver promise may still settle later; its result is discarded and
 * the caller closes the driver, which destroys the hidden window.
 */
async function withDriverDeadline<T>(
  label: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  run: () => Promise<T> | T,
): Promise<T> {
  if (signal?.aborted) throw abortError();
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(run),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(`${label} timed out after ${timeoutMs}ms (browser driver unresponsive)`),
            ),
          Math.max(1, timeoutMs),
        );
        if (signal) {
          onAbort = () => reject(abortError());
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/** Parse + validate the target origin; null with reason when refused. */
function parseBaseUrl(baseUrl: string): { origin: string } | { error: string } {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return { error: `baseUrl is not a valid URL: ${baseUrl}` };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { error: `baseUrl must be http(s), got ${url.protocol}//…: ${baseUrl}` };
  }
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    return {
      error:
        `baseUrl host must be loopback (127.0.0.1/localhost/::1), got ${url.hostname}: ` +
        "browser acceptance only runs against a locally served frontend, never an external site",
    };
  }
  return { origin: url.origin };
}

interface CollectedEvidence {
  console: BrowserConsoleEntry[];
  pageErrors: BrowserPageError[];
  networkFailures: BrowserNetworkFailure[];
  /** Non-error entries dropped at the cap. */
  overflow: number;
  /** Error-class entries dropped even after error priority (hard cap). */
  droppedErrors: number;
}

/** Absolute ceiling per evidence class, error priority included (OOM guard). */
const MAX_EVIDENCE_HARD_CAP = 1_000;

/**
 * Evidence collection with error priority (audit M2): the old FIFO cap
 * dropped a console error that arrived after 100 info entries, and the
 * check could pass. Error-class entries (console error, page error,
 * network failure) now evict the oldest non-error entry or extend past
 * the soft cap up to a hard ceiling; anything error-class still dropped
 * is counted in droppedErrors and makes the verdict incomplete, never
 * a pass.
 */
function collect(driver: BrowserDriver): CollectedEvidence {
  const evidence: CollectedEvidence = {
    console: [],
    pageErrors: [],
    networkFailures: [],
    overflow: 0,
    droppedErrors: 0,
  };
  const push = <T>(list: T[], item: T, isError: (entry: T) => boolean): void => {
    if (list.length < MAX_EVIDENCE_ENTRIES) {
      list.push(item);
      return;
    }
    if (!isError(item)) {
      evidence.overflow += 1;
      return;
    }
    const evictAt = list.findIndex((entry) => !isError(entry));
    if (evictAt >= 0) {
      list.splice(evictAt, 1);
      evidence.overflow += 1;
      list.push(item);
    } else if (list.length < MAX_EVIDENCE_HARD_CAP) {
      list.push(item);
    } else {
      evidence.droppedErrors += 1;
    }
  };
  driver.onConsole((entry) => push(evidence.console, entry, (e) => e.level === "error"));
  driver.onPageError((error) => push(evidence.pageErrors, error, () => true));
  driver.onNetworkFailure((failure) => push(evidence.networkFailures, failure, () => true));
  return evidence;
}

function normalizeText(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function isFavicon(url: string): boolean {
  try {
    return new URL(url).pathname.endsWith("/favicon.ico");
  } catch {
    return url.endsWith("favicon.ico");
  }
}

function isSameOrigin(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

interface StepOutcome {
  ok: boolean;
  detail: string;
}

/** Poll an action until it succeeds, fails hard, or the step timeout hits. */
async function pollAction(
  attempt: () => Promise<BrowserActionResult>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<BrowserActionResult> {
  const deadline = Date.now() + timeoutMs;
  let last: BrowserActionResult = { ok: false, error: "not attempted", errorKind: "error" };
  for (;;) {
    if (signal?.aborted) throw abortError();
    try {
      last = await withDriverDeadline(
        "browser step",
        Math.max(1, deadline - Date.now()),
        signal,
        attempt,
      );
    } catch (error) {
      if (signal?.aborted) throw abortError();
      // Driver-level throw (execution context destroyed by a navigation,
      // page crashed): a step failure with the reason, not a crashed run.
      return {
        ok: false,
        errorKind: "error",
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (last.ok || last.errorKind === "invalid-selector" || last.errorKind === "error") {
      return last;
    }
    if (Date.now() >= deadline) return last;
    await sleep(Math.min(POLL_MS, Math.max(0, deadline - Date.now())), signal);
  }
}

async function runStep(
  driver: BrowserDriver,
  step: BrowserStep,
  origin: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<StepOutcome> {
  switch (step.action) {
    case "click": {
      const result = await pollAction(() => driver.click(step.selector), timeoutMs, signal);
      return result.ok
        ? { ok: true, detail: `click ${step.selector}` }
        : { ok: false, detail: `click ${step.selector} failed: ${result.error ?? "unknown"}` };
    }
    case "fill": {
      const result = await pollAction(
        () => driver.fill(step.selector, step.value),
        timeoutMs,
        signal,
      );
      return result.ok
        ? { ok: true, detail: `fill ${step.selector}` }
        : { ok: false, detail: `fill ${step.selector} failed: ${result.error ?? "unknown"}` };
    }
    case "expect-text": {
      const wanted = normalizeText(step.text);
      const deadline = Date.now() + timeoutMs;
      let actual: string | null = null;
      for (;;) {
        if (signal?.aborted) throw abortError();
        try {
          actual = await withDriverDeadline(
            "browser pageText",
            Math.max(1, deadline - Date.now()),
            signal,
            () => driver.pageText(step.selector),
          );
        } catch (error) {
          if (signal?.aborted) throw abortError();
          return {
            ok: false,
            detail: `expected text “${step.text}” could not be read: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
        if (actual !== null && normalizeText(actual).includes(wanted)) {
          return { ok: true, detail: `text present: “${step.text}”` };
        }
        if (Date.now() >= deadline) break;
        await sleep(Math.min(POLL_MS, Math.max(0, deadline - Date.now())), signal);
      }
      const excerpt =
        actual === null
          ? step.selector
            ? `element ${step.selector} not found`
            : "no body text"
          : `actual text starts: “${normalizeText(actual).slice(0, 300)}”`;
      return {
        ok: false,
        detail: `expected text “${step.text}”${step.selector ? ` in ${step.selector}` : ""} within ${timeoutMs}ms; ${excerpt}`,
      };
    }
    case "expect-url": {
      const deadline = Date.now() + timeoutMs;
      const readUrl = (): string => {
        try {
          return driver.currentUrl();
        } catch {
          return "";
        }
      };
      let current = readUrl();
      for (;;) {
        if (signal?.aborted) throw abortError();
        current = readUrl();
        let matches = false;
        try {
          const parsed = new URL(current);
          matches =
            parsed.origin === origin &&
            (step.url.includes("?")
              ? `${parsed.pathname}${parsed.search}` === step.url
              : parsed.pathname === step.url);
        } catch {
          matches = false;
        }
        if (matches) return { ok: true, detail: `url is ${step.url}` };
        if (Date.now() >= deadline) break;
        await sleep(Math.min(POLL_MS, Math.max(0, deadline - Date.now())), signal);
      }
      return {
        ok: false,
        detail: `expected url ${step.url} within ${timeoutMs}ms; actual: ${current}`,
      };
    }
  }
}

function slugFor(route: string, index: number): string {
  const slug = route
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return `browser-${index + 1}${slug ? `-${slug}` : ""}`;
}

async function writeArtifact(
  dir: string,
  fileName: string,
  kind: CheckArtifact["kind"],
  label: string,
  content: Uint8Array | string,
): Promise<CheckArtifact> {
  const path = join(dir, fileName);
  await writeFile(path, content);
  const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  return { kind, path, hash: createHash("sha256").update(bytes).digest("hex"), label };
}

interface OneRun {
  assertion: BrowserAssertion;
  name: string;
}

/**
 * Run browser verification. Returns one check per assertion (or one runtime
 * evidence check when no assertions are given). Cancellation throws an
 * AbortError, like the other project checks, so a stopped run records
 * nothing.
 */
export async function runBrowserVerify(
  options: BrowserVerifyOptions,
): Promise<ImplementationCheck[]> {
  if (options.signal?.aborted) throw abortError();
  const timeoutMs = clamp(options.timeoutMs, DEFAULT_TIMEOUT_MS, 1_000, 60_000);
  const settleMs = clamp(options.settleMs, DEFAULT_SETTLE_MS, 0, 5_000);
  const runs: OneRun[] =
    options.assertions && options.assertions.length > 0
      ? options.assertions.map((assertion) => ({
          assertion,
          name: `browser: ${describeBrowserAssertion(assertion)}`,
        }))
      : [
          {
            assertion: {
              kind: "browser",
              route: options.route ?? "/",
              ...(options.viewport ? { viewport: options.viewport } : {}),
            },
            name: `browser: runtime ${options.route ?? "/"}`,
          },
        ];

  const base = parseBaseUrl(options.baseUrl);
  if ("error" in base) {
    return runs.map((run) => ({
      name: run.name,
      status: "fail" as const,
      detail: `Browser verification misconfigured (not a page failure): ${base.error}`,
    }));
  }
  const factory = options.driverFactory ?? electronBrowserDriverFactory;
  const checks: ImplementationCheck[] = [];
  let unavailable: string | null = null;

  for (const [index, run] of runs.entries()) {
    if (options.signal?.aborted) throw abortError();
    if (unavailable !== null) {
      checks.push({ name: run.name, status: "skip", detail: unavailable });
      continue;
    }
    const invalid = validateBrowserAssertion(run.assertion);
    if (invalid) {
      checks.push({
        name: run.name,
        status: "fail",
        detail: `Invalid browser assertion (rejected before navigating): ${invalid}`,
      });
      continue;
    }
    let driver: BrowserDriver;
    try {
      let createSettled = false;
      const creating = factory.create({
        viewport: run.assertion.viewport ?? options.viewport,
        allowedOrigin: base.origin,
        navigationTimeoutMs: timeoutMs,
        ...(options.auth ? { auth: options.auth } : {}),
      });
      // If create loses the deadline/abort race but later resolves, close
      // the late driver instead of leaking a hidden window.
      void creating.then(
        (late) => {
          if (!createSettled) void Promise.resolve(late.close()).catch(() => undefined);
        },
        () => undefined,
      );
      try {
        driver = await withDriverDeadline(
          "browser driver start",
          Math.max(timeoutMs, 5_000),
          options.signal,
          () => creating,
        );
        createSettled = true;
      } catch (error) {
        if (options.signal?.aborted) throw abortError();
        throw error;
      }
    } catch (error) {
      if (options.signal?.aborted) throw abortError();
      if (error instanceof BrowserUnavailableError) {
        unavailable =
          `Browser verification NOT run: ${error.message} ` +
          "This skip is not evidence the frontend works; run where Electron with a display is available.";
        checks.push({ name: run.name, status: "skip", detail: unavailable });
        continue;
      }
      checks.push({
        name: run.name,
        status: "fail",
        detail: `Browser driver failed to start: ${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }
    try {
      checks.push(
        await verifyOne(driver, run, index, {
          origin: base.origin,
          timeoutMs,
          settleMs,
          artifactDir: options.artifactDir,
          failOnExternalNetwork: options.failOnExternalNetwork === true,
          signal: options.signal,
          viewport: run.assertion.viewport ?? options.viewport,
        }),
      );
    } catch (error) {
      if (options.signal?.aborted) throw abortError();
      checks.push({
        name: run.name,
        status: "fail",
        detail: `Browser verification crashed: ${error instanceof Error ? error.message : String(error)}`,
      });
    } finally {
      try {
        // Bounded close: a wedged driver must not hang the run in
        // teardown, and close runs even after Stop.
        await withDriverDeadline("browser driver close", 2_000, undefined, () => driver.close());
      } catch {
        // Closing a hidden window must not mask the check result.
      }
    }
  }
  return checks;
}

function viewportNameFor(viewport: { width: number; height: number } | undefined): string {
  if (!viewport) return "default";
  if (viewport.width === 1440 && viewport.height === 900) return "desktop";
  if (viewport.width === 390 && viewport.height === 844) return "mobile";
  if (viewport.width === 834 && viewport.height === 1112) return "tablet";
  return `${viewport.width}x${viewport.height}`;
}

const MAX_DOM_NODES = 3_000;

/**
 * Coerce a driver-collected DOM snapshot into the typed shape. The collector
 * runs in the page under test, so its output is untrusted data: wrong types
 * drop per-field, the node list is capped, and a fundamentally malformed
 * value returns null (the caller fails the check rather than judging
 * garbage as a pass).
 */
export function sanitizeDomSnapshot(value: unknown): DomSnapshot | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (!Array.isArray(record.nodes)) return null;
  const num = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) ? v : undefined;
  const str = (v: unknown, max: number): string | undefined =>
    typeof v === "string" && v ? v.slice(0, max) : undefined;
  const viewportRecord =
    typeof record.viewport === "object" && record.viewport !== null
      ? (record.viewport as Record<string, unknown>)
      : {};
  const nodes: DomNodeSnapshot[] = [];
  for (const raw of record.nodes.slice(0, MAX_DOM_NODES)) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
    const node = raw as Record<string, unknown>;
    const tag = str(node.tag, 40)?.toLowerCase();
    const selector = str(node.selector, 300);
    if (!tag || !selector) continue;
    const rectRecord =
      typeof node.rect === "object" && node.rect !== null
        ? (node.rect as Record<string, unknown>)
        : null;
    const rect =
      rectRecord &&
      num(rectRecord.x) !== undefined &&
      num(rectRecord.y) !== undefined &&
      num(rectRecord.width) !== undefined &&
      num(rectRecord.height) !== undefined
        ? {
            x: num(rectRecord.x) as number,
            y: num(rectRecord.y) as number,
            width: num(rectRecord.width) as number,
            height: num(rectRecord.height) as number,
          }
        : undefined;
    const attrs: Record<string, string> = {};
    if (typeof node.attrs === "object" && node.attrs !== null && !Array.isArray(node.attrs)) {
      for (const [key, attrValue] of Object.entries(node.attrs as Record<string, unknown>)) {
        if (typeof attrValue === "string") attrs[key.slice(0, 60)] = attrValue.slice(0, 300);
      }
    }
    nodes.push({
      tag,
      selector,
      ...(str(node.id, 120) ? { id: str(node.id, 120) } : {}),
      ...(str(node.role, 60) ? { role: str(node.role, 60) } : {}),
      ...(Object.keys(attrs).length > 0 ? { attrs } : {}),
      ...(typeof node.text === "string" ? { text: node.text.slice(0, 300) } : {}),
      ...(rect ? { rect } : {}),
      ...(num(node.clientWidth) !== undefined ? { clientWidth: num(node.clientWidth) } : {}),
      ...(num(node.clientHeight) !== undefined ? { clientHeight: num(node.clientHeight) } : {}),
      ...(num(node.scrollWidth) !== undefined ? { scrollWidth: num(node.scrollWidth) } : {}),
      ...(num(node.scrollHeight) !== undefined ? { scrollHeight: num(node.scrollHeight) } : {}),
      ...(str(node.overflowX, 30) ? { overflowX: str(node.overflowX, 30) } : {}),
      ...(str(node.overflowY, 30) ? { overflowY: str(node.overflowY, 30) } : {}),
      ...(str(node.textOverflow, 30) ? { textOverflow: str(node.textOverflow, 30) } : {}),
      ...(num(node.tabIndex) !== undefined ? { tabIndex: num(node.tabIndex) } : {}),
      ...(typeof node.visible === "boolean" ? { visible: node.visible } : {}),
      ...(typeof node.hasClickHandler === "boolean"
        ? { hasClickHandler: node.hasClickHandler }
        : {}),
      ...(typeof node.inScrollableContainer === "boolean"
        ? { inScrollableContainer: node.inScrollableContainer }
        : {}),
    });
  }
  return {
    url: str(record.url, 500) ?? "",
    viewport: {
      name: str(viewportRecord.name, 40) ?? "default",
      width: num(viewportRecord.width) ?? 0,
      height: num(viewportRecord.height) ?? 0,
    },
    ...(num(record.documentScrollWidth) !== undefined
      ? { documentScrollWidth: num(record.documentScrollWidth) }
      : {}),
    ...(num(record.documentClientWidth) !== undefined
      ? { documentClientWidth: num(record.documentClientWidth) }
      : {}),
    ...(str(record.lang, 40) ? { lang: str(record.lang, 40) } : {}),
    nodes,
    // Truncation is explicit data, not inferred from length downstream:
    // the collector flag, or the raw list exceeding the cap here.
    truncated: record.truncated === true || (record.nodes as unknown[]).length > MAX_DOM_NODES,
    ...(num(record.totalNodeCount) !== undefined
      ? { totalNodeCount: Math.max(0, Math.round(num(record.totalNodeCount) as number)) }
      : {}),
  };
}

async function verifyOne(
  driver: BrowserDriver,
  run: OneRun,
  index: number,
  config: {
    origin: string;
    timeoutMs: number;
    settleMs: number;
    artifactDir?: string;
    failOnExternalNetwork: boolean;
    signal?: AbortSignal;
    viewport?: { width: number; height: number };
  },
): Promise<ImplementationCheck> {
  const { assertion } = run;
  const evidence = collect(driver);
  const hardFailures: string[] = [];
  const warnings: string[] = [];
  /** Evidence known incomplete: verdict is warn/skip, never pass (M2). */
  const incomplete: string[] = [];
  const stepLog: string[] = [];
  let snapshot: BrowserPageSnapshot | null = null;
  let domSnapshot: DomSnapshot | null = null;
  let domNote: string | null = null;
  let screenshot: Uint8Array | null = null;

  try {
    if (assertion.viewport) {
      await withDriverDeadline("browser setViewport", config.timeoutMs, config.signal, () =>
        driver.setViewport(assertion.viewport!),
      );
    }
    await withDriverDeadline("browser navigation", config.timeoutMs, config.signal, () =>
      driver.navigate(`${config.origin}${assertion.route}`),
    );
  } catch (error) {
    if (config.signal?.aborted) throw abortError();
    hardFailures.push(
      `navigation to ${assertion.route} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (hardFailures.length === 0) {
    if (config.settleMs > 0) await sleep(config.settleMs, config.signal);
    for (const step of assertion.steps ?? []) {
      const outcome = await runStep(driver, step, config.origin, config.timeoutMs, config.signal);
      stepLog.push(`${outcome.ok ? "ok" : "FAIL"} ${outcome.detail}`);
      if (!outcome.ok) {
        hardFailures.push(outcome.detail);
        break;
      }
      if (config.settleMs > 0) await sleep(Math.min(config.settleMs, 250), config.signal);
    }
    if (config.settleMs > 0) await sleep(config.settleMs, config.signal);
    try {
      snapshot = await withDriverDeadline(
        "browser DOM snapshot",
        config.timeoutMs,
        config.signal,
        () => driver.snapshot(),
      );
    } catch (error) {
      if (config.signal?.aborted) throw abortError();
      hardFailures.push(
        `DOM snapshot failed (page crashed or unresponsive?): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    // Responsive/a11y subset over a structured DOM snapshot, when the
    // driver can collect one. Collection failure is a hard failure: the
    // layer was expected to run, and a silent skip would read as a pass.
    // A driver without domSnapshot is named in the detail instead.
    if (snapshot && driver.domSnapshot) {
      try {
        const collected = sanitizeDomSnapshot(
          await withDriverDeadline(
            "browser responsive/a11y snapshot",
            config.timeoutMs,
            config.signal,
            () => driver.domSnapshot!(viewportNameFor(config.viewport)),
          ),
        );
        if (!collected) {
          hardFailures.push("responsive/a11y DOM snapshot was malformed; subset not evaluated");
        } else {
          domSnapshot = collected;
          const result = evaluateDomSnapshot(collected);
          domNote =
            `responsive/a11y subset @${collected.viewport.name}: ${result.errorCount} error(s), ` +
            `${result.warnCount} warning(s) over ${collected.nodes.length} node(s)` +
            (collected.truncated
              ? ` [TRUNCATED at node cap${collected.totalNodeCount !== undefined ? `: ${collected.nodes.length}/${collected.totalNodeCount} nodes` : ""}; remainder unchecked]`
              : "") +
            " (subset rules, not full WCAG)";
          if (result.truncated) {
            incomplete.push(
              "responsive/a11y DOM snapshot truncated at the collector cap; " +
                "nodes past the cap were not checked",
            );
          }
          for (const finding of result.findings) {
            const line = `[${finding.severity}] ${finding.rule} at ${finding.selector}: ${finding.message}`;
            if (finding.severity === "error") hardFailures.push(line);
            else warnings.push(line);
          }
          if (result.findings.length > 0) {
            domNote += `\n${summariseDomFindings(result)}`;
          }
        }
      } catch (error) {
        if (config.signal?.aborted) throw abortError();
        hardFailures.push(
          `responsive/a11y DOM snapshot collection failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } else if (snapshot) {
      domNote = "responsive/a11y subset NOT run: this browser driver has no DOM snapshot collector";
    }
  }

  // Evidence classification: hard errors fail, the rest is reported.
  for (const pageError of evidence.pageErrors) {
    hardFailures.push(`uncaught page error: ${pageError.message}`);
  }
  for (const entry of evidence.console) {
    if (entry.level === "error") {
      hardFailures.push(
        `console error: ${entry.message}${entry.source ? ` (${entry.source}${entry.line ? `:${entry.line}` : ""})` : ""}`,
      );
    } else if (entry.level === "warning") {
      warnings.push(`console warning: ${entry.message}`);
    }
  }
  for (const failure of evidence.networkFailures) {
    const what = `${failure.method ?? "GET"} ${failure.url} ${failure.status ? `HTTP ${failure.status}` : (failure.error ?? "failed")}`;
    if (isFavicon(failure.url)) {
      warnings.push(`network (favicon, ignored): ${what}`);
    } else if (isSameOrigin(failure.url, config.origin) || config.failOnExternalNetwork) {
      hardFailures.push(`failed network request: ${what}`);
    } else {
      warnings.push(`failed cross-origin request (not a hard failure): ${what}`);
    }
  }
  if (evidence.overflow > 0) {
    warnings.push(
      `${evidence.overflow} further non-error console/network entries were dropped at the ${MAX_EVIDENCE_ENTRIES}-entry cap (error entries are retained with priority)`,
    );
  }
  if (evidence.droppedErrors > 0) {
    incomplete.push(
      `${evidence.droppedErrors} error-class evidence entr${evidence.droppedErrors === 1 ? "y was" : "ies were"} ` +
        `dropped at the ${MAX_EVIDENCE_HARD_CAP}-entry hard cap; the full error set is unknown`,
    );
  }
  let finalUrl = "";
  try {
    finalUrl = driver.currentUrl();
  } catch {
    finalUrl = "";
  }
  if (snapshot) {
    if (!isSameOrigin(finalUrl, config.origin)) {
      hardFailures.push(`page ended on an external origin: ${finalUrl}`);
    }
    if (!normalizeText(snapshot.bodyText) && snapshot.visibleElementCount === 0) {
      hardFailures.push(
        `DOM is empty/blank at ${finalUrl}: no visible text and no visible elements (${snapshot.elementCount} element(s) total)`,
      );
    }
  }

  const artifacts: CheckArtifact[] = [];
  if (config.artifactDir) {
    try {
      screenshot = await withDriverDeadline(
        "browser screenshot",
        config.timeoutMs,
        config.signal,
        () => driver.screenshot(),
      );
    } catch (error) {
      if (config.signal?.aborted) throw abortError();
      warnings.push(
        `screenshot capture failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const slug = slugFor(assertion.route, index);
    try {
      await mkdir(config.artifactDir, { recursive: true });
      if (screenshot) {
        artifacts.push(
          await writeArtifact(
            config.artifactDir,
            `${slug}-screenshot.png`,
            "screenshot",
            assertion.route,
            screenshot,
          ),
        );
      }
      artifacts.push(
        await writeArtifact(
          config.artifactDir,
          `${slug}-console.json`,
          "console-log",
          assertion.route,
          JSON.stringify(
            {
              route: assertion.route,
              finalUrl,
              console: evidence.console,
              pageErrors: evidence.pageErrors,
              networkFailures: evidence.networkFailures,
              hardFailures,
              warnings,
              incomplete,
              droppedErrors: evidence.droppedErrors,
              steps: stepLog,
            },
            null,
            2,
          ),
        ),
      );
      if (domSnapshot) {
        artifacts.push(
          await writeArtifact(
            config.artifactDir,
            `${slug}-dom-snapshot.json`,
            "dom-snapshot",
            assertion.route,
            JSON.stringify(domSnapshot, null, 2),
          ),
        );
      }
      if (snapshot) {
        artifacts.push(
          await writeArtifact(
            config.artifactDir,
            `${slug}-dom.txt`,
            "dom-snapshot",
            assertion.route,
            `url: ${snapshot.url}\ntitle: ${snapshot.title}\n` +
              `elements: ${snapshot.elementCount} (${snapshot.visibleElementCount} visible` +
              `${snapshot.visibleCountTruncated ? ", visible scan TRUNCATED at cap" : ""})\n` +
              (snapshot.bodyTextTruncated
                ? "bodyText: TRUNCATED at 8000 chars (prefix only)\n"
                : "") +
              `\n` +
              snapshot.bodyText,
          ),
        );
      }
    } catch (error) {
      warnings.push(
        `evidence artifact write failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const status = hardFailures.length > 0 ? "fail" : incomplete.length > 0 ? "skip" : "pass";
  const lines: string[] = [
    status === "pass"
      ? `Loaded ${assertion.route} in a hidden browser window; no console/page/network hard errors and DOM is non-empty.`
      : status === "skip"
        ? `WARN (not a pass): loaded ${assertion.route} with no hard errors in the collected ` +
          `evidence, but the evidence is incomplete: ${incomplete.join("; ")}. ` +
          "This does not count as verified."
        : `Loaded ${assertion.route} in a hidden browser window; ${hardFailures.length} hard failure(s).`,
  ];
  if (stepLog.length > 0) lines.push(`steps:\n${stepLog.map((line) => `  ${line}`).join("\n")}`);
  if (hardFailures.length > 0) {
    lines.push(`hard failures:\n${hardFailures.map((line) => `  - ${line}`).join("\n")}`);
  }
  if (warnings.length > 0) {
    lines.push(
      `warnings:\n${warnings
        .slice(0, 20)
        .map((line) => `  - ${line}`)
        .join("\n")}`,
    );
  }
  if (snapshot?.bodyTextTruncated) {
    lines.push(
      "body text TRUNCATED at the 8000-char driver cap; text assertions saw a prefix only.",
    );
  }
  if (domNote) lines.push(domNote);
  if (snapshot) {
    lines.push(
      `final url: ${finalUrl}; title: “${snapshot.title}”; ` +
        `${snapshot.visibleElementCount}/${snapshot.elementCount} element(s) visible; ` +
        `body text starts: “${normalizeText(snapshot.bodyText).slice(0, 300)}”`,
    );
  }
  if (artifacts.length > 0) {
    lines.push(
      `evidence artifacts:\n${artifacts
        .map((artifact) => `  - ${artifact.kind}: ${artifact.path} (sha256 ${artifact.hash})`)
        .join("\n")}`,
    );
  } else if (!config.artifactDir) {
    lines.push("No artifactDir given: no screenshot/console files were persisted.");
  }
  return {
    name: run.name,
    status,
    detail: lines.join("\n"),
    ...(artifacts.length > 0 ? { artifacts } : {}),
  };
}

/* ------------------------------------------------------------------ */
/* Static file server: serve build output for browser verification.    */
/* ------------------------------------------------------------------ */

export interface StaticServer {
  baseUrl: string;
  close(): Promise<void>;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
};

/**
 * Serve a directory (typically the frontend build output, e.g. `dist/`) on
 * loopback for {@link runBrowserVerify}. This connects to the startup
 * smoke check's world without reusing its kill-after-probe contract: the
 * caller owns the lifecycle and closes the server when verification ends.
 * Extensionless paths fall back to `index.html` (SPA routing) unless
 * `spaFallback: false`. Paths escaping `root` are refused.
 */
export async function serveStaticDirectory(
  root: string,
  options: { spaFallback?: boolean } = {},
): Promise<StaticServer> {
  const rootPath = resolve(root);
  const rootReal = await canonicalExistingPathAsync(rootPath);
  const server: Server = createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        let pathname = decodeURIComponent(url.pathname);
        if (pathname.endsWith("/")) pathname += "index.html";
        let filePath = resolve(join(rootPath, `.${pathname}`));
        if (filePath !== rootPath && !filePath.startsWith(rootPath + sep)) {
          res.writeHead(403).end("forbidden");
          return;
        }
        // A symlink whose target is missing or outside root is an
        // escape attempt, not a 404: stat() alone follows the link,
        // fails on a dangling target, and the request fell through
        // to not-found (macOS /etc/hostname, run 52693528820).
        const linkInfo = await lstat(filePath).catch(() => null);
        if (linkInfo?.isSymbolicLink()) {
          const targetReal = await canonicalExistingPathAsync(filePath).catch(() => null);
          if (!targetReal || (targetReal !== rootReal && !targetReal.startsWith(rootReal + sep))) {
            res.writeHead(403).end("forbidden");
            return;
          }
        }
        let info = await stat(filePath).catch(() => null);
        if (info?.isDirectory()) {
          filePath = join(filePath, "index.html");
          info = await stat(filePath).catch(() => null);
        }
        if (!info?.isFile()) {
          const spaFallback = options.spaFallback !== false && !extname(pathname);
          if (!spaFallback) {
            res.writeHead(404).end("not found");
            return;
          }
          filePath = join(rootPath, "index.html");
          info = await stat(filePath).catch(() => null);
          if (!info?.isFile()) {
            res.writeHead(404).end("not found");
            return;
          }
        }
        // Symlink escape: the lexical check above cannot see a link inside
        // root pointing out of it.
        const fileReal = await canonicalExistingPathAsync(filePath).catch(() => null);
        if (!fileReal || (fileReal !== rootReal && !fileReal.startsWith(rootReal + sep))) {
          res.writeHead(403).end("forbidden");
          return;
        }
        const body = await readFile(fileReal);
        res.writeHead(200, {
          "content-type": MIME_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream",
          "cache-control": "no-store",
        });
        res.end(req.method === "HEAD" ? undefined : body);
      } catch {
        if (!res.headersSent) res.writeHead(500);
        res.end("error");
      }
    })();
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const address = server.address();
  const port = address && typeof address === "object" ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
        server.closeAllConnections?.();
      }),
  };
}

/* ------------------------------------------------------------------ */
/* Electron adapter. Everything Electron-specific lives below; the     */
/* core above never imports it. Page scripts are fixed templates with  */
/* JSON-encoded parameters — assertion data is never interpolated raw. */
/* ------------------------------------------------------------------ */

const PAGE_ERROR_MARKER_PREFIX = "__jin_browser_verify_page_error__:";

export function buildClickScript(selector: string): string {
  return `(() => {
    let el;
    try { el = document.querySelector(${JSON.stringify(selector)}); }
    catch (e) { return { ok: false, errorKind: "invalid-selector", error: String(e && e.message || e) }; }
    if (!el) return { ok: false, errorKind: "not-found", error: "element not found" };
    if (el.disabled) return { ok: false, errorKind: "not-actionable", error: "element is disabled" };
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || el.getClientRects().length === 0) {
      return { ok: false, errorKind: "not-actionable", error: "element is not visible" };
    }
    el.scrollIntoView({ block: "center" });
    el.click();
    return { ok: true };
  })()`;
}

export function buildFillScript(selector: string, value: string): string {
  return `(() => {
    let el;
    try { el = document.querySelector(${JSON.stringify(selector)}); }
    catch (e) { return { ok: false, errorKind: "invalid-selector", error: String(e && e.message || e) }; }
    if (!el) return { ok: false, errorKind: "not-found", error: "element not found" };
    if (el.disabled || el.readOnly) return { ok: false, errorKind: "not-actionable", error: "element is disabled/read-only" };
    const value = ${JSON.stringify(value)};
    el.focus();
    if (el.isContentEditable) {
      el.textContent = value;
    } else if ("value" in el) {
      // Native setter so React/Vue controlled inputs see the change.
      const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype
        : el.tagName === "SELECT" ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(el, value); else el.value = value;
    } else {
      return { ok: false, errorKind: "not-actionable", error: "element is not fillable (input/textarea/select/contenteditable)" };
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true };
  })()`;
}

export function buildPageTextScript(selector?: string): string {
  if (selector === undefined) {
    return `(() => (document.body ? document.body.innerText : ""))()`;
  }
  return `(() => {
    let el;
    try { el = document.querySelector(${JSON.stringify(selector)}); }
    catch { return null; }
    return el ? (el.innerText ?? el.textContent ?? "") : null;
  })()`;
}

export function buildSnapshotScript(): string {
  return `(() => {
    const all = document.querySelectorAll("*");
    let visible = 0;
    const limit = Math.min(all.length, 2000);
    for (let i = 0; i < limit; i += 1) {
      const el = all[i];
      if (el.getClientRects().length > 0) {
        const style = getComputedStyle(el);
        if (style.display !== "none" && style.visibility !== "hidden") visible += 1;
      }
    }
    const fullText = document.body ? document.body.innerText : "";
    return {
      url: location.href,
      title: document.title || "",
      bodyText: fullText.slice(0, 8000),
      bodyTextTruncated: fullText.length > 8000,
      elementCount: all.length,
      visibleElementCount: visible,
      visibleCountTruncated: all.length > limit,
    };
  })()`;
}

/**
 * Fixed in-page collector for the responsive/a11y DOM snapshot. No page or
 * assertion data is interpolated — only the viewport name, JSON-encoded.
 * Caps at 3000 nodes; click-handler detection sees onclick only (framework
 * listeners are invisible from here, one reason the rules are a subset).
 */
export function buildDomSnapshotScript(viewportName: string): string {
  return `(() => {
    const ATTRS = ["aria-label","aria-labelledby","aria-hidden","aria-checked","alt","href","type","title","lang","for","placeholder"];
    const selectorFor = (el) => {
      const parts = [];
      let node = el;
      while (node && node.nodeType === 1 && parts.length < 6) {
        let part = node.tagName.toLowerCase();
        if (node.id) { parts.unshift(part + "#" + node.id); break; }
        const cls = (typeof node.className === "string" ? node.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2) : []);
        if (cls.length) part += "." + cls.join(".");
        const parent = node.parentElement;
        if (parent) {
          const siblings = Array.from(parent.children).filter((c) => c.tagName === node.tagName);
          if (siblings.length > 1) part += ":nth-of-type(" + (siblings.indexOf(node) + 1) + ")";
        }
        parts.unshift(part);
        node = parent;
      }
      return parts.join(" > ").slice(0, 300);
    };
    const inScrollable = (el) => {
      let node = el.parentElement;
      while (node && node !== document.body) {
        const style = getComputedStyle(node);
        if ((style.overflowX === "auto" || style.overflowX === "scroll") && node.scrollWidth > node.clientWidth) return true;
        node = node.parentElement;
      }
      return false;
    };
    const all = document.querySelectorAll("*");
    const limit = Math.min(all.length, 3000);
    const nodes = [];
    for (let i = 0; i < limit; i += 1) {
      const el = all[i];
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const visible = style.display !== "none" && style.visibility !== "hidden" && el.getClientRects().length > 0;
      const attrs = {};
      for (const name of ATTRS) {
        const value = el.getAttribute && el.getAttribute(name);
        if (value !== null && value !== undefined) attrs[name] = String(value).slice(0, 300);
      }
      const tag = el.tagName.toLowerCase();
      const wantsText = el.children.length === 0 || tag === "button" || tag === "a" || el.getAttribute("role") === "button";
      nodes.push({
        tag,
        selector: selectorFor(el),
        id: el.id || undefined,
        role: el.getAttribute("role") || undefined,
        attrs,
        text: wantsText ? (el.innerText || el.textContent || "").trim().slice(0, 200) : "",
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        clientWidth: el.clientWidth,
        clientHeight: el.clientHeight,
        scrollWidth: el.scrollWidth,
        scrollHeight: el.scrollHeight,
        overflowX: style.overflowX,
        overflowY: style.overflowY,
        textOverflow: style.textOverflow,
        tabIndex: typeof el.tabIndex === "number" ? el.tabIndex : undefined,
        visible,
        hasClickHandler: typeof el.onclick === "function" || el.hasAttribute("onclick"),
        inScrollableContainer: inScrollable(el),
      });
    }
    return {
      url: location.href,
      viewport: { name: ${JSON.stringify(viewportName)}, width: window.innerWidth, height: window.innerHeight },
      documentScrollWidth: document.documentElement ? document.documentElement.scrollWidth : undefined,
      documentClientWidth: document.documentElement ? document.documentElement.clientWidth : undefined,
      lang: document.documentElement ? document.documentElement.lang || undefined : undefined,
      nodes,
      truncated: all.length > limit,
      totalNodeCount: all.length,
    };
  })()`;
}

export function buildErrorCollectorScript(marker: string): string {
  return `(() => {
    if (window.__jinBrowserVerifyInstalled) return;
    window.__jinBrowserVerifyInstalled = true;
    const marker = ${JSON.stringify(marker)};
    const report = (message, stack) => {
      try { console.error(marker + JSON.stringify({ message: String(message), stack: stack ? String(stack).slice(0, 2000) : undefined })); } catch {}
    };
    window.addEventListener("error", (event) => {
      report(event.message || "uncaught error", event.error && event.error.stack);
    }, true);
    window.addEventListener("unhandledrejection", (event) => {
      const reason = event.reason;
      report("unhandled rejection: " + (reason && reason.message ? reason.message : String(reason)), reason && reason.stack);
    });
  })()`;
}

function consoleLevel(level: unknown): BrowserConsoleEntry["level"] {
  if (typeof level === "number") {
    return level >= 3 ? "error" : level === 2 ? "warning" : level === 1 ? "info" : "debug";
  }
  switch (String(level).toLowerCase()) {
    case "error":
      return "error";
    case "warning":
    case "warn":
      return "warning";
    case "info":
      return "info";
    case "log":
      return "log";
    default:
      return "debug";
  }
}

async function createElectronDriver(options: BrowserDriverCreateOptions): Promise<BrowserDriver> {
  if (!process.versions.electron) {
    throw new BrowserUnavailableError(
      "not running in the Electron main process (plain Node/headless test process), so no hidden BrowserWindow is available.",
    );
  }
  const electron = (await import("electron")) as unknown as typeof Electron;
  if (!electron.BrowserWindow || !electron.app) {
    throw new BrowserUnavailableError("the electron module did not expose BrowserWindow/app.");
  }
  if (!electron.app.isReady()) {
    const ready = await Promise.race([
      electron.app.whenReady().then(() => true),
      sleep(5_000).then(() => false),
    ]);
    if (!ready) {
      throw new BrowserUnavailableError("Electron app was not ready within 5s.");
    }
  }
  const marker = `${PAGE_ERROR_MARKER_PREFIX}${randomUUID()}:`;
  let window: Electron.BrowserWindow;
  try {
    window = new electron.BrowserWindow({
      show: false,
      width: options.viewport?.width ?? 1280,
      height: options.viewport?.height ?? 800,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        // In-memory partition: isolated cookies/storage, nothing persisted
        // and nothing shared with the user's own session.
        partition: `jin-browser-verify-${randomUUID()}`,
        backgroundThrottling: false,
      },
    });
  } catch (error) {
    throw new BrowserUnavailableError(
      `hidden BrowserWindow could not be created (headless display?): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const wc = window.webContents;
  const consoleListeners: Array<(entry: BrowserConsoleEntry) => void> = [];
  const pageErrorListeners: Array<(error: BrowserPageError) => void> = [];
  const networkListeners: Array<(failure: BrowserNetworkFailure) => void> = [];
  const emitNetwork = (failure: BrowserNetworkFailure): void => {
    for (const listener of networkListeners) listener(failure);
  };

  // console-message: legacy (event, level, message, line, sourceId) and the
  // newer single-event-object shape; normalize both.
  wc.on("console-message", (...args: unknown[]) => {
    let level: unknown;
    let message = "";
    let line: number | undefined;
    let source: string | undefined;
    if (typeof args[1] === "number" || typeof args[2] === "string") {
      level = args[1];
      message = typeof args[2] === "string" ? args[2] : "";
      line = typeof args[3] === "number" ? args[3] : undefined;
      source = typeof args[4] === "string" ? args[4] : undefined;
    } else {
      const event = (args[0] ?? {}) as Record<string, unknown>;
      level = event.level;
      message = typeof event.message === "string" ? event.message : "";
      line = typeof event.lineNumber === "number" ? event.lineNumber : undefined;
      source = typeof event.sourceId === "string" ? event.sourceId : undefined;
    }
    if (message.startsWith(marker)) {
      try {
        const parsed = JSON.parse(message.slice(marker.length)) as BrowserPageError;
        for (const listener of pageErrorListeners) {
          listener({ message: String(parsed.message ?? "uncaught error"), stack: parsed.stack });
        }
        return;
      } catch {
        // Fall through and report as a console error.
      }
    }
    const entry: BrowserConsoleEntry = {
      level: consoleLevel(level),
      message: message.slice(0, 2_000),
      ...(source ? { source } : {}),
      ...(line !== undefined ? { line } : {}),
    };
    for (const listener of consoleListeners) listener(entry);
  });

  const guardNavigation = (event: Electron.Event, url: string): void => {
    let origin: string | null = null;
    try {
      origin = new URL(url).origin;
    } catch {
      origin = null;
    }
    if (origin !== options.allowedOrigin) {
      event.preventDefault();
      emitNetwork({ url, error: "navigation to external origin blocked by browser verification" });
    }
  };
  wc.on("will-navigate", guardNavigation);
  wc.on("will-redirect", guardNavigation);
  wc.setWindowOpenHandler(({ url }) => {
    emitNetwork({ url, error: "window.open blocked by browser verification" });
    return { action: "deny" };
  });

  // The partition session belongs to this driver alone, so registering
  // webRequest handlers cannot clobber another window's.
  const ses = wc.session;
  ses.webRequest.onErrorOccurred((details) => {
    if (details.webContentsId !== wc.id) return;
    if (details.error === "net::ERR_ABORTED") return; // blocked nav / cancelled fetch noise
    emitNetwork({
      url: details.url,
      method: details.method,
      error: details.error,
      resourceType: details.resourceType,
    });
  });
  ses.webRequest.onCompleted((details) => {
    if (details.webContentsId !== wc.id) return;
    if (details.statusCode >= 400) {
      emitNetwork({
        url: details.url,
        method: details.method,
        status: details.statusCode,
        resourceType: details.resourceType,
      });
    }
  });

  // Auth injection (frontend-config auth.envVar, resolved by the caller).
  // Material lives only in this closure and the isolated partition session;
  // it is never logged or written to an artifact.
  let storageLocalEntries: Array<{ name: string; value: string }> = [];
  if (options.auth?.mode === "cookie-env" || options.auth?.mode === "header-env") {
    const headerName = options.auth.mode === "cookie-env" ? "Cookie" : "Authorization";
    const material = options.auth.material;
    ses.webRequest.onBeforeSendHeaders(
      { urls: [`${options.allowedOrigin}/*`] },
      (details, callback) => {
        callback({
          requestHeaders: { ...details.requestHeaders, [headerName]: material },
        });
      },
    );
  } else if (options.auth?.mode === "storage-state-env") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(options.auth.material);
    } catch {
      throw new Error(
        "auth storage-state material is not valid JSON (expected a storage-state object with cookies/origins); value not shown",
      );
    }
    const state = (parsed ?? {}) as {
      cookies?: Array<Record<string, unknown>>;
      origins?: Array<{ origin?: unknown; localStorage?: Array<Record<string, unknown>> }>;
    };
    for (const cookie of state.cookies ?? []) {
      if (typeof cookie.name !== "string" || typeof cookie.value !== "string") continue;
      try {
        await ses.cookies.set({
          url: options.allowedOrigin,
          name: cookie.name,
          value: cookie.value,
          ...(typeof cookie.path === "string" ? { path: cookie.path } : {}),
          ...(typeof cookie.domain === "string" ? { domain: cookie.domain } : {}),
          ...(typeof cookie.secure === "boolean" ? { secure: cookie.secure } : {}),
          ...(typeof cookie.httpOnly === "boolean" ? { httpOnly: cookie.httpOnly } : {}),
        });
      } catch {
        // A cookie for another domain is refused by Electron; skip it rather
        // than failing the whole run (the page check will show auth state).
      }
    }
    for (const originEntry of state.origins ?? []) {
      if (originEntry.origin !== options.allowedOrigin) continue;
      for (const item of originEntry.localStorage ?? []) {
        if (typeof item.name === "string" && typeof item.value === "string") {
          storageLocalEntries.push({ name: item.name, value: item.value });
        }
      }
    }
  }

  const injectCollector = (): void => {
    void wc.executeJavaScript(buildErrorCollectorScript(marker), true).catch(() => undefined);
  };
  wc.on("dom-ready", injectCollector);

  const evaluate = async <T>(script: string): Promise<T> =>
    (await wc.executeJavaScript(script, true)) as T;

  return {
    async navigate(url: string): Promise<void> {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          wc.loadURL(url),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
              () =>
                reject(new Error(`navigation timed out after ${options.navigationTimeoutMs}ms`)),
              options.navigationTimeoutMs,
            );
          }),
        ]);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // A blocked external redirect aborts the load while the page itself
        // is fine on the allowed origin; the block is already recorded as
        // network evidence, so do not also fail navigation.
        if (message.includes("ERR_ABORTED") && isSameOrigin(wc.getURL(), options.allowedOrigin)) {
          injectCollector();
          return;
        }
        throw error;
      } finally {
        if (timer) clearTimeout(timer);
      }
      injectCollector();
      if (storageLocalEntries.length > 0) {
        const entries = storageLocalEntries;
        storageLocalEntries = [];
        await evaluate(
          `(() => { for (const e of ${JSON.stringify(entries)}) { try { localStorage.setItem(e.name, e.value); } catch {} } })()`,
        ).catch(() => undefined);
        // Reload so the app boots with the injected storage state.
        await wc.loadURL(url).catch(() => undefined);
        injectCollector();
      }
    },
    async setViewport(viewport): Promise<void> {
      if (!window.isDestroyed()) window.setContentSize(viewport.width, viewport.height);
    },
    click: (selector) => evaluate<BrowserActionResult>(buildClickScript(selector)),
    fill: (selector, value) => evaluate<BrowserActionResult>(buildFillScript(selector, value)),
    pageText: (selector) => evaluate<string | null>(buildPageTextScript(selector)),
    snapshot: () => evaluate<BrowserPageSnapshot>(buildSnapshotScript()),
    domSnapshot: (viewportName) => evaluate<DomSnapshot>(buildDomSnapshotScript(viewportName)),
    async screenshot(): Promise<Uint8Array> {
      const image = await wc.capturePage();
      return image.toPNG();
    },
    // A destroyed window (app quitting mid-check) must read as "no URL",
    // not throw "Object has been destroyed" over the check result.
    currentUrl: () => (window.isDestroyed() || wc.isDestroyed() ? "" : wc.getURL()),
    onConsole: (listener) => consoleListeners.push(listener),
    onPageError: (listener) => pageErrorListeners.push(listener),
    onNetworkFailure: (listener) => networkListeners.push(listener),
    close: () => {
      if (!window.isDestroyed()) window.destroy();
    },
  };
}

/** Default factory: hidden Electron BrowserWindow (see file header). */
export const electronBrowserDriverFactory: BrowserDriverFactory = {
  create: createElectronDriver,
};
