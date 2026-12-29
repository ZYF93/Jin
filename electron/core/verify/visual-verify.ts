import type { ImplementationCheck } from "../../../shared/ledger/types";

/**
 * Visual evidence for frontend verification (batch 3, item 4).
 *
 * This module is deliberately pure: it plans screenshots, assembles the
 * input a vision model would receive, parses the model's verdict, and
 * computes pixel diffs over raw RGBA buffers. Actually driving a browser /
 * Electron window to capture the pixels belongs to the integration layer
 * (it needs a live page, a server, and sandbox decisions — see
 * frontend-config.ts `assessLoopbackAccess`), so nothing here imports a
 * browser, the LLM planner, or the verify pipeline.
 *
 * Pixel diff is an OPTIONAL hard gate and defaults to advisory ("warn").
 * Why: pixel equality is flaky across environments for reasons unrelated
 * to the change under test — font hinting/anti-aliasing differs by OS and
 * GPU, sub-pixel layout shifts with scrollbar presence, animations,
 * carets, clocks, avatars and other live data change between captures,
 * and devicePixelRatio differences resample everything. A hard gate on
 * raw pixels therefore trains people to ignore or rubber-stamp it. The
 * intended layering is: vision-model verdict + DOM checks
 * (responsive-a11y.ts) as the semantic gate; pixel diff as a cheap
 * "something moved" signal; hard pixel gate only when baseline and
 * candidate are captured in the SAME environment with animations frozen,
 * dynamic regions masked, and a non-zero tolerance — `evaluatePixelDiff`
 * refuses "hard" without an explicit threshold for that reason.
 */

export interface ViewportPreset {
  name: string;
  width: number;
  height: number;
  deviceScaleFactor: number;
  isMobile: boolean;
  hasTouch: boolean;
}

export const DESKTOP_VIEWPORT: ViewportPreset = {
  name: "desktop",
  width: 1440,
  height: 900,
  deviceScaleFactor: 1,
  isMobile: false,
  hasTouch: false,
};

export const TABLET_VIEWPORT: ViewportPreset = {
  name: "tablet",
  width: 834,
  height: 1112,
  deviceScaleFactor: 2,
  isMobile: true,
  hasTouch: true,
};

export const MOBILE_VIEWPORT: ViewportPreset = {
  name: "mobile",
  width: 390,
  height: 844,
  deviceScaleFactor: 3,
  isMobile: true,
  hasTouch: true,
};

/** Default matrix: one desktop + one mobile capture per route. */
export const DEFAULT_VIEWPORTS: readonly ViewportPreset[] = [DESKTOP_VIEWPORT, MOBILE_VIEWPORT];

export interface ScreenshotRoute {
  /** Path beginning with "/", e.g. "/" or "/settings/profile". */
  path: string;
  /** Human label used in prompts/reports; defaults to the path. */
  name?: string;
  /** Visible-text expectations handed to the vision model. */
  expectText?: readonly string[];
  /** Viewport names to capture for this route; defaults to all planned. */
  viewports?: readonly string[];
}

export interface ScreenshotPlanItem {
  /** Deterministic id: "<route-slug>@<viewport>", e.g. "settings-profile@mobile". */
  id: string;
  routePath: string;
  routeName: string;
  viewport: ViewportPreset;
  /** Absolute URL when a baseUrl was supplied, otherwise the bare path. */
  url: string;
  /** Suggested artifact file name (no directories), e.g. "settings-profile@mobile.png". */
  fileName: string;
  expectText: string[];
  /**
   * Settle conditions the capture layer should honour before shooting:
   * network idle plus a short post-load delay so fonts/animations land.
   * Freezing animations (CSS `animation: none` injection) is the capture
   * layer's job; the plan only records that it is wanted.
   */
  settle: { waitForNetworkIdle: boolean; delayMs: number; freezeAnimations: boolean };
}

export interface ScreenshotPlan {
  items: ScreenshotPlanItem[];
  /** Non-fatal problems (deduped routes, unknown viewport names, cap hit). */
  warnings: string[];
}

/** Hard cap so a config typo cannot fan out into hundreds of captures. */
export const MAX_SCREENSHOT_ITEMS = 60;

function routeHash(path: string): string {
  let hash = 0;
  for (const char of path) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return hash.toString(16).padStart(8, "0").slice(0, 6);
}

function routeSlug(path: string): string {
  const slug = path
    .replace(/^\/+|\/+$/g, "")
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
  const base = slug === "" ? "root" : slug;
  // Lossy slugs collide across distinct routes: /设置 and /用户 both
  // slug to "root", /a_b and /a-b and /A-B all to "a-b". When the slug
  // does not faithfully represent the path (non-ASCII, underscore, dot,
  // uppercase, query), suffix a deterministic route hash so ids, file
  // names and pixel baselines stay distinct. Plain lowercase paths keep
  // their historical slug (existing baselines keep matching).
  const faithful = /^\/(?:[a-z0-9-]+(?:\/[a-z0-9-]+)*)?\/?$/.test(path);
  return faithful ? base : `${base}-${routeHash(path)}`;
}

export function planScreenshots(input: {
  routes: readonly ScreenshotRoute[];
  viewports?: readonly ViewportPreset[];
  baseUrl?: string;
  maxItems?: number;
}): ScreenshotPlan {
  const viewports = input.viewports ?? DEFAULT_VIEWPORTS;
  const maxItems = Math.max(1, input.maxItems ?? MAX_SCREENSHOT_ITEMS);
  const warnings: string[] = [];
  const items: ScreenshotPlanItem[] = [];
  const seenRoutes = new Set<string>();
  const seenIds = new Map<string, string>();
  const base = input.baseUrl?.replace(/\/+$/, "");

  for (const route of input.routes) {
    if (!route.path.startsWith("/")) {
      warnings.push(`route skipped, path must start with "/": ${route.path}`);
      continue;
    }
    if (seenRoutes.has(route.path)) {
      warnings.push(`duplicate route skipped: ${route.path}`);
      continue;
    }
    seenRoutes.add(route.path);

    let routeViewports = viewports;
    if (route.viewports && route.viewports.length > 0) {
      routeViewports = viewports.filter((v) => route.viewports!.includes(v.name));
      for (const name of route.viewports) {
        if (!viewports.some((v) => v.name === name)) {
          warnings.push(`route ${route.path}: unknown viewport "${name}" ignored`);
        }
      }
      if (routeViewports.length === 0) {
        warnings.push(`route ${route.path}: no known viewports left, skipped`);
        continue;
      }
    }

    for (const viewport of routeViewports) {
      if (items.length >= maxItems) {
        warnings.push(
          `screenshot plan capped at ${maxItems} items; remaining routes/viewports dropped`,
        );
        return { items, warnings };
      }
      let id = `${routeSlug(route.path)}@${viewport.name}`;
      const idOwner = seenIds.get(id);
      if (idOwner !== undefined && idOwner !== route.path) {
        id = `${routeSlug(route.path)}-${routeHash(route.path)}@${viewport.name}`;
      }
      seenIds.set(id, route.path);
      items.push({
        id,
        routePath: route.path,
        routeName: route.name ?? route.path,
        viewport,
        url: base ? `${base}${route.path}` : route.path,
        fileName: `${id}.png`,
        expectText: [...(route.expectText ?? [])],
        settle: { waitForNetworkIdle: true, delayMs: 300, freezeAnimations: true },
      });
    }
  }
  return { items, warnings };
}

/**
 * Input assembled for one vision-model acceptance call. The caller attaches
 * the image itself (path or base64, provider-specific); this module only
 * builds the text side so prompt wording is testable without a model.
 */
export interface VisionVerifyInput {
  itemId: string;
  systemPrompt: string;
  userPrompt: string;
  /** Checklist lines the model must judge; echoed in the prompt. */
  checklist: string[];
}

const VISION_SYSTEM_PROMPT = [
  "You are verifying a rendered web page screenshot against acceptance criteria.",
  "Judge only what is visible in the image. Do not assume off-screen content exists.",
  "Reply with a single JSON object and nothing else:",
  '{"pass": boolean, "issues": [{"severity": "error"|"warn", "detail": string}]}',
  '"pass" must be false if any issue has severity "error".',
].join("\n");

export function buildVisionVerifyInput(input: {
  item: ScreenshotPlanItem;
  /** Extra acceptance criteria from the task/plan, beyond route expectations. */
  criteria?: readonly string[];
  /** Optional DOM/a11y summary (from responsive-a11y) to cross-check visually. */
  domSummary?: string;
}): VisionVerifyInput {
  const { item } = input;
  const checklist: string[] = [
    `The page for route ${item.routePath} (${item.routeName}) rendered real content, not a blank page, spinner, or error screen.`,
    `Layout fits the ${item.viewport.name} viewport (${item.viewport.width}x${item.viewport.height}): no horizontal scrolling, no content cut off at the edges, no overlapping text.`,
    "Text is legible and not truncated mid-word where it matters (headings, buttons, labels).",
    "Interactive elements (buttons, links, inputs) look complete and tappable/clickable, not clipped or stacked on top of each other.",
  ];
  for (const text of item.expectText) {
    checklist.push(`The text "${text}" is visible on the page.`);
  }
  for (const criterion of input.criteria ?? []) {
    if (criterion.trim() !== "") checklist.push(criterion.trim());
  }

  const lines = [
    `Screenshot: ${item.fileName} — route ${item.routePath}, viewport ${item.viewport.name} ${item.viewport.width}x${item.viewport.height}.`,
    "",
    "Check each item:",
    ...checklist.map((line, i) => `${i + 1}. ${line}`),
  ];
  if (input.domSummary && input.domSummary.trim() !== "") {
    lines.push(
      "",
      "DOM checks already reported (confirm or contradict from the image):",
      input.domSummary.trim(),
    );
  }
  lines.push("", 'Reply with the JSON object only: {"pass": boolean, "issues": [...]}.');

  return {
    itemId: item.id,
    systemPrompt: VISION_SYSTEM_PROMPT,
    userPrompt: lines.join("\n"),
    checklist,
  };
}

export interface VisionIssue {
  severity: "error" | "warn";
  detail: string;
}

export interface VisionVerdict {
  pass: boolean;
  issues: VisionIssue[];
  /** Set when the model reply could not be parsed; verdict fails closed. */
  parseError?: string;
}

/**
 * Parse a vision-model reply. Tolerant of code fences and surrounding
 * prose (extracts the first balanced JSON object), strict about shape:
 * anything unparseable or missing a boolean "pass" fails closed, because
 * a verification gate that passes on garbage is worse than no gate.
 */
export function parseVisionVerdict(reply: string): VisionVerdict {
  const start = reply.indexOf("{");
  const end = reply.lastIndexOf("}");
  if (start === -1 || end <= start) {
    return { pass: false, issues: [], parseError: "no JSON object in vision reply" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(reply.slice(start, end + 1));
  } catch {
    return { pass: false, issues: [], parseError: "vision reply JSON did not parse" };
  }
  if (typeof parsed !== "object" || parsed === null) {
    return { pass: false, issues: [], parseError: "vision reply is not an object" };
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.pass !== "boolean") {
    return { pass: false, issues: [], parseError: 'vision reply missing boolean "pass"' };
  }
  const issues: VisionIssue[] = [];
  if (Array.isArray(record.issues)) {
    for (const raw of record.issues) {
      if (typeof raw !== "object" || raw === null) continue;
      const issue = raw as Record<string, unknown>;
      const detail = typeof issue.detail === "string" ? issue.detail : "";
      if (detail === "") continue;
      issues.push({ severity: issue.severity === "warn" ? "warn" : "error", detail });
    }
  }
  // An "error" issue contradicts pass=true; trust the stricter signal.
  const pass = record.pass && !issues.some((issue) => issue.severity === "error");
  return { pass, issues };
}

export function visionVerdictToCheck(
  item: ScreenshotPlanItem,
  verdict: VisionVerdict,
): ImplementationCheck {
  const name = `visual:${item.id}`;
  if (verdict.parseError) {
    return {
      name,
      status: "fail",
      detail: `${item.fileName}: ${verdict.parseError} (failed closed)`,
    };
  }
  if (verdict.pass) {
    const warns = verdict.issues.filter((i) => i.severity === "warn");
    return {
      name,
      status: "pass",
      detail:
        warns.length === 0
          ? `${item.fileName}: vision acceptance passed`
          : `${item.fileName}: vision acceptance passed with warnings: ${warns.map((i) => i.detail).join("; ")}`,
    };
  }
  const errors = verdict.issues.filter((i) => i.severity === "error");
  return {
    name,
    status: "fail",
    detail: `${item.fileName}: ${errors.length > 0 ? errors.map((i) => i.detail).join("; ") : "vision model reported failure without error details"}`,
  };
}

export interface RgbaImage {
  width: number;
  height: number;
  /** Row-major RGBA bytes, length width*height*4. */
  data: Uint8Array | Uint8ClampedArray;
}

export interface PixelDiffResult {
  /** Fraction of pixels differing beyond tolerance, 0..1. */
  ratio: number;
  differingPixels: number;
  totalPixels: number;
  /** Largest single-channel delta seen, 0..255. */
  maxChannelDelta: number;
}

/**
 * Fraction of pixels whose any channel differs by more than
 * `channelTolerance` (default 16, absorbing anti-aliasing jitter).
 * Dimension mismatch throws: comparing differently-sized captures is a
 * setup error, not a 100% diff, and must not silently pass or fail.
 */
export function pixelDiffRatio(
  baseline: RgbaImage,
  candidate: RgbaImage,
  options: { channelTolerance?: number } = {},
): PixelDiffResult {
  if (baseline.width !== candidate.width || baseline.height !== candidate.height) {
    throw new Error(
      `pixel diff dimension mismatch: baseline ${baseline.width}x${baseline.height} vs candidate ${candidate.width}x${candidate.height}`,
    );
  }
  const totalPixels = baseline.width * baseline.height;
  if (baseline.data.length < totalPixels * 4 || candidate.data.length < totalPixels * 4) {
    throw new Error("pixel diff buffer shorter than width*height*4");
  }
  const tolerance = options.channelTolerance ?? 16;
  let differing = 0;
  let maxDelta = 0;
  for (let i = 0; i < totalPixels * 4; i += 4) {
    let pixelDiffers = false;
    for (let channel = 0; channel < 4; channel += 1) {
      const delta = Math.abs(baseline.data[i + channel] - candidate.data[i + channel]);
      if (delta > maxDelta) maxDelta = delta;
      if (delta > tolerance) pixelDiffers = true;
    }
    if (pixelDiffers) differing += 1;
  }
  return {
    ratio: totalPixels === 0 ? 0 : differing / totalPixels,
    differingPixels: differing,
    totalPixels,
    maxChannelDelta: maxDelta,
  };
}

export type PixelDiffMode = "off" | "warn" | "hard";

export interface PixelDiffEvaluation {
  /**
   * "warn" is a real, distinct verdict (audit M1): an over-threshold
   * advisory diff must never be indistinguishable from a pass in
   * counts or UI. Callers mapping onto ImplementationCheck (whose
   * persisted status union has no "warn") must map it to "skip" with
   * a WARN detail — never to "pass".
   */
  status: "pass" | "fail" | "skip" | "warn";
  detail: string;
}

/**
 * Turn a pixel diff into a check. Default mode "warn": over-threshold is
 * reported in the detail but does not fail the check (see module header
 * for the flakiness rationale). "hard" requires an explicit threshold —
 * refusing to invent one is intentional, since a sane threshold depends
 * on the page's dynamic content and capture environment.
 */
export function evaluatePixelDiff(input: {
  itemId: string;
  diff: PixelDiffResult;
  mode?: PixelDiffMode;
  /** Max allowed differing-pixel ratio, e.g. 0.01 for 1%. */
  threshold?: number;
}): PixelDiffEvaluation {
  const mode = input.mode ?? "warn";
  const pct = (input.diff.ratio * 100).toFixed(3);
  if (mode === "off") {
    return {
      status: "skip",
      detail: `${input.itemId}: pixel diff disabled (${pct}% pixels differ)`,
    };
  }
  if (input.threshold === undefined) {
    if (mode === "hard") {
      return {
        status: "fail",
        detail: `${input.itemId}: pixel diff hard gate requires an explicit threshold; refusing to guess (${pct}% pixels differ)`,
      };
    }
    // No threshold + any difference = warn, not pass: with nothing to
    // compare against, "pass" would bless an arbitrary regression.
    // An identical capture is the only no-threshold pass.
    return {
      status: input.diff.ratio === 0 ? "pass" : "warn",
      detail: `${input.itemId}: pixel diff advisory only, no threshold set (${pct}% pixels differ, max channel delta ${input.diff.maxChannelDelta})${input.diff.ratio === 0 ? "" : " — WARN, not a pass"}`,
    };
  }
  const thresholdPct = (input.threshold * 100).toFixed(3);
  if (input.diff.ratio <= input.threshold) {
    return {
      status: "pass",
      detail: `${input.itemId}: pixel diff ${pct}% within ${thresholdPct}% threshold`,
    };
  }
  if (mode === "hard") {
    return {
      status: "fail",
      detail: `${input.itemId}: pixel diff ${pct}% exceeds ${thresholdPct}% hard threshold`,
    };
  }
  return {
    status: "warn",
    detail: `${input.itemId}: pixel diff ${pct}% exceeds ${thresholdPct}% — WARN, not a pass (advisory; set mode "hard" with same-environment baselines to gate on this)`,
  };
}

export interface PixelDiffRegionStats {
  /** Bounding box of differing pixels, or null when identical. */
  bbox: { x: number; y: number; width: number; height: number } | null;
  /** Differing-pixel counts per quadrant (TL, TR, BL, BR). */
  quadrants: [number, number, number, number];
  /** 8x8 heatmap rows: "." none, ":" some, "#" dense differing pixels. */
  heatmap: string[];
}

/**
 * Where the pixels differ, not just how many: bounding box, quadrant
 * counts and a coarse ASCII heatmap for the diff report, so a reviewer
 * can tell a header shift from a full-page retheme without opening
 * both PNGs. Same tolerance semantics as pixelDiffRatio.
 */
export function pixelDiffRegionStats(
  baseline: RgbaImage,
  candidate: RgbaImage,
  options: { channelTolerance?: number } = {},
): PixelDiffRegionStats {
  if (baseline.width !== candidate.width || baseline.height !== candidate.height) {
    throw new Error(
      `pixel diff dimension mismatch: baseline ${baseline.width}x${baseline.height} vs candidate ${candidate.width}x${candidate.height}`,
    );
  }
  const tolerance = options.channelTolerance ?? 16;
  const { width, height } = baseline;
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;
  const quadrants: [number, number, number, number] = [0, 0, 0, 0];
  const cells = Array.from({ length: 64 }, () => 0);
  const cellTotals = Array.from({ length: 64 }, () => 0);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const cell =
        Math.min(7, Math.floor((y / Math.max(1, height)) * 8)) * 8 +
        Math.min(7, Math.floor((x / Math.max(1, width)) * 8));
      cellTotals[cell] += 1;
      const i = (y * width + x) * 4;
      let differs = false;
      for (let channel = 0; channel < 4; channel += 1) {
        if (Math.abs(baseline.data[i + channel] - candidate.data[i + channel]) > tolerance) {
          differs = true;
          break;
        }
      }
      if (!differs) continue;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      quadrants[(y >= height / 2 ? 2 : 0) + (x >= width / 2 ? 1 : 0)] += 1;
      cells[cell] += 1;
    }
  }
  const heatmap: string[] = [];
  for (let row = 0; row < 8; row += 1) {
    let line = "";
    for (let col = 0; col < 8; col += 1) {
      const cell = row * 8 + col;
      const share = cellTotals[cell] > 0 ? cells[cell] / cellTotals[cell] : 0;
      line += share === 0 ? "." : share < 0.25 ? ":" : "#";
    }
    heatmap.push(line);
  }
  return {
    bbox: maxX < 0 ? null : { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 },
    quadrants,
    heatmap,
  };
}
