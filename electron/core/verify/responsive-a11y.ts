import type { ImplementationCheck } from "../../../shared/ledger/types";
import { DEFAULT_VIEWPORTS, type ViewportPreset } from "./visual-verify";

/**
 * Responsive + accessibility checks over a DOM snapshot (batch 3, item 5).
 *
 * Pure functions over a serialisable snapshot structure, so they are unit
 * testable without a browser and reusable from any capture layer (the
 * integration layer runs a small in-page collector that produces
 * `DomSnapshot`; that collector is intentionally not in this batch).
 * This is a rules SUBSET, not an axe-core replacement: it covers the
 * failures that actually ship in generated frontends — horizontal
 * overflow on mobile, silently clipped text, click handlers on
 * non-focusable divs, icon buttons with no accessible name, images
 * without alt, unlabelled inputs, positive tabIndex, aria-hidden
 * focusables. Contrast ratios, focus visibility, and landmark structure
 * need computed styles / real focus traversal and are out of scope here;
 * findings say "subset" so nobody mistakes a pass for full WCAG.
 */

export interface DomNodeSnapshot {
  /** Lowercase tag name, e.g. "button", "div", "img". */
  tag: string;
  /** Stable selector/path for reports, e.g. "main > section.hero > button.cta". */
  selector: string;
  id?: string;
  role?: string;
  /** Relevant attributes only: aria-label, aria-labelledby, aria-hidden,
   *  aria-checked, alt, href, type, title, lang, for (label), placeholder. */
  attrs?: Record<string, string>;
  /** Visible text content, trimmed; "" when none. */
  text?: string;
  rect?: { x: number; y: number; width: number; height: number };
  clientWidth?: number;
  clientHeight?: number;
  scrollWidth?: number;
  scrollHeight?: number;
  /** Computed overflow-x / overflow-y / text-overflow when collected. */
  overflowX?: string;
  overflowY?: string;
  textOverflow?: string;
  /** Effective tabIndex; undefined when not collected / not focusable. */
  tabIndex?: number;
  /** Rendered and not display:none / visibility:hidden. Default true. */
  visible?: boolean;
  /** Collector detected a click handler (onclick / framework listener). */
  hasClickHandler?: boolean;
  /** Inside a container that scrolls horizontally on purpose (carousel, code block). */
  inScrollableContainer?: boolean;
}

export interface DomSnapshot {
  url: string;
  viewport: { name: string; width: number; height: number };
  /** documentElement scrollWidth / clientWidth. */
  documentScrollWidth?: number;
  documentClientWidth?: number;
  /** <html lang> when collected. */
  lang?: string;
  nodes: DomNodeSnapshot[];
  /**
   * True when the collector hit its node cap and `nodes` is a prefix of
   * the page: subset findings cover only part of the DOM and must say so.
   * Absent on snapshots from older collectors (length heuristic applies).
   */
  truncated?: boolean;
  /** Total element count before capping, when the collector reports it. */
  totalNodeCount?: number;
}

export interface DomFinding {
  rule: string;
  severity: "error" | "warn";
  selector: string;
  message: string;
}

export interface DomCheckResult {
  /**
   * "warn" = evidence incomplete (DOM truncated at the collector cap):
   * the checked prefix had no errors, but the unchecked remainder was
   * never evaluated, so this must not count as a pass (audit M2).
   * Map onto ImplementationCheck as "skip" + WARN detail, never "pass".
   */
  status: "pass" | "fail" | "warn";
  /** True when the snapshot was truncated and part of the page is unchecked. */
  truncated: boolean;
  findings: DomFinding[];
  errorCount: number;
  warnCount: number;
}

/** Viewport matrix for responsive passes: desktop, tablet, mobile. */
export const RESPONSIVE_VIEWPORT_MATRIX: readonly ViewportPreset[] = [
  DEFAULT_VIEWPORTS[0],
  {
    name: "tablet",
    width: 834,
    height: 1112,
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
  },
  DEFAULT_VIEWPORTS[1],
];

/** Sub-pixel layout jitter allowance, in CSS pixels. */
const EPSILON_PX = 1;

function isVisible(node: DomNodeSnapshot): boolean {
  return node.visible !== false;
}

function ariaHidden(node: DomNodeSnapshot): boolean {
  return node.attrs?.["aria-hidden"] === "true";
}

/**
 * Horizontal overflow: the page itself scrolls sideways, or a visible
 * element sticks out past the viewport edge. Elements inside an
 * intentionally scrollable container (carousel, pre/code) are exempt —
 * flagging those is the classic false positive that gets this check
 * disabled. Absolutely-positioned off-canvas drawers will still flag;
 * the collector should mark them not visible when closed.
 */
export function checkHorizontalOverflow(snapshot: DomSnapshot): DomFinding[] {
  const findings: DomFinding[] = [];
  const { documentScrollWidth, documentClientWidth } = snapshot;
  if (
    documentScrollWidth !== undefined &&
    documentClientWidth !== undefined &&
    documentScrollWidth > documentClientWidth + EPSILON_PX
  ) {
    findings.push({
      rule: "horizontal-overflow/document",
      severity: "error",
      selector: "html",
      message: `page scrolls horizontally at ${snapshot.viewport.name} (${snapshot.viewport.width}px): document scrollWidth ${documentScrollWidth} > clientWidth ${documentClientWidth}`,
    });
  }
  for (const node of snapshot.nodes) {
    if (!isVisible(node) || !node.rect || node.inScrollableContainer) continue;
    const right = node.rect.x + node.rect.width;
    if (right > snapshot.viewport.width + EPSILON_PX) {
      findings.push({
        rule: "horizontal-overflow/element",
        severity: "error",
        selector: node.selector,
        message: `<${node.tag}> extends ${Math.round(right - snapshot.viewport.width)}px past the ${snapshot.viewport.width}px viewport right edge`,
      });
    } else if (node.rect.x < -EPSILON_PX) {
      findings.push({
        rule: "horizontal-overflow/element",
        severity: "error",
        selector: node.selector,
        message: `<${node.tag}> starts ${Math.round(-node.rect.x)}px left of the viewport`,
      });
    }
  }
  return findings;
}

/**
 * Text truncation: content larger than its box with overflow hidden.
 * Deliberate ellipsis (text-overflow: ellipsis) is a design choice, so
 * it warns; clipping with no ellipsis and no title tooltip silently
 * loses information, so it errors. Vertical clipping follows the same
 * rule (fixed-height cards eating their last line).
 */
export function checkTextTruncation(snapshot: DomSnapshot): DomFinding[] {
  const findings: DomFinding[] = [];
  for (const node of snapshot.nodes) {
    if (!isVisible(node) || !(node.text ?? "").trim()) continue;
    const clippedX =
      node.scrollWidth !== undefined &&
      node.clientWidth !== undefined &&
      node.scrollWidth > node.clientWidth + EPSILON_PX &&
      (node.overflowX === "hidden" || node.overflowX === "clip");
    const clippedY =
      node.scrollHeight !== undefined &&
      node.clientHeight !== undefined &&
      node.scrollHeight > node.clientHeight + EPSILON_PX &&
      (node.overflowY === "hidden" || node.overflowY === "clip");
    if (!clippedX && !clippedY) continue;
    const axis = clippedX && clippedY ? "both axes" : clippedX ? "horizontally" : "vertically";
    if (node.textOverflow === "ellipsis" || node.attrs?.title) {
      findings.push({
        rule: "text-truncation/intentional",
        severity: "warn",
        selector: node.selector,
        message: `<${node.tag}> text is truncated ${axis} with ${node.textOverflow === "ellipsis" ? "ellipsis" : "a title tooltip"}; verify the full text is reachable`,
      });
    } else {
      findings.push({
        rule: "text-truncation/clipped",
        severity: "error",
        selector: node.selector,
        message: `<${node.tag}> text is clipped ${axis} (scroll ${node.scrollWidth ?? "?"}x${node.scrollHeight ?? "?"} vs client ${node.clientWidth ?? "?"}x${node.clientHeight ?? "?"}) with no ellipsis or title`,
      });
    }
  }
  return findings;
}

const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "slider",
  "spinbutton",
  "textbox",
  "combobox",
  "searchbox",
]);

function isNativelyInteractive(node: DomNodeSnapshot): boolean {
  switch (node.tag) {
    case "button":
    case "select":
    case "textarea":
    case "summary":
      return true;
    case "a":
      return node.attrs?.href !== undefined;
    case "input":
      return node.attrs?.type !== "hidden";
    default:
      return false;
  }
}

function isInteractive(node: DomNodeSnapshot): boolean {
  return (
    isNativelyInteractive(node) || (node.role !== undefined && INTERACTIVE_ROLES.has(node.role))
  );
}

/**
 * Keyboard/focus subset: interactive things must be reachable by
 * keyboard, click handlers must not live on inert elements, positive
 * tabIndex (which hijacks the natural order) is flagged, and nothing
 * focusable may hide inside aria-hidden.
 */
export function checkKeyboardFocus(snapshot: DomSnapshot): DomFinding[] {
  const findings: DomFinding[] = [];
  for (const node of snapshot.nodes) {
    if (!isVisible(node)) continue;
    if (node.tabIndex !== undefined && node.tabIndex > 0) {
      findings.push({
        rule: "keyboard/positive-tabindex",
        severity: "warn",
        selector: node.selector,
        message: `<${node.tag}> has tabIndex=${node.tabIndex}; positive tabIndex breaks natural focus order`,
      });
    }
    if (ariaHidden(node) && node.tabIndex !== undefined && node.tabIndex >= 0) {
      findings.push({
        rule: "keyboard/aria-hidden-focusable",
        severity: "error",
        selector: node.selector,
        message: `<${node.tag}> is focusable (tabIndex=${node.tabIndex}) but aria-hidden="true"`,
      });
      continue;
    }
    if (
      node.hasClickHandler &&
      !isInteractive(node) &&
      (node.tabIndex === undefined || node.tabIndex < 0)
    ) {
      findings.push({
        rule: "keyboard/click-not-focusable",
        severity: "error",
        selector: node.selector,
        message: `<${node.tag}> has a click handler but is not keyboard-focusable (use a <button> or add role + tabIndex=0 + key handling)`,
      });
      continue;
    }
    if (
      isInteractive(node) &&
      !ariaHidden(node) &&
      node.tabIndex !== undefined &&
      node.tabIndex < 0
    ) {
      // tabIndex=-1 on a widget managed by roving tabindex is legitimate;
      // on a plain button/link it removes it from the tab order entirely.
      const rovingRoles = new Set([
        "tab",
        "menuitem",
        "menuitemcheckbox",
        "menuitemradio",
        "option",
        "radio",
      ]);
      if (!(node.role && rovingRoles.has(node.role))) {
        findings.push({
          rule: "keyboard/interactive-removed-from-tab-order",
          severity: "warn",
          selector: node.selector,
          message: `interactive <${node.tag}> has tabIndex=${node.tabIndex} and is unreachable by keyboard tabbing`,
        });
      }
    }
  }
  return findings;
}

function accessibleName(
  node: DomNodeSnapshot,
  byId?: ReadonlyMap<string, DomNodeSnapshot>,
): string {
  const ariaLabel = node.attrs?.["aria-label"]?.trim();
  if (ariaLabel) return ariaLabel;
  // aria-labelledby is a list of ID references, not a name: it only
  // labels when every referenced element exists and has text. Crediting
  // the raw id string passed controls labelled by nothing.
  const labelledBy = node.attrs?.["aria-labelledby"]?.trim();
  if (labelledBy) {
    const parts = labelledBy
      .split(/\s+/)
      .map((id) => byId?.get(id))
      .map((target) => target?.attrs?.["aria-label"]?.trim() || target?.text?.trim() || "");
    if (parts.length > 0 && parts.every((part) => part !== "")) return parts.join(" ");
    // Broken reference: fall through to text/title, which may still label.
  }
  return node.text?.trim() || node.attrs?.title?.trim() || "";
}

const KNOWN_ROLES = new Set([
  ...INTERACTIVE_ROLES,
  "alert",
  "alertdialog",
  "banner",
  "complementary",
  "contentinfo",
  "dialog",
  "document",
  "form",
  "group",
  "heading",
  "img",
  "list",
  "listbox",
  "listitem",
  "main",
  "menu",
  "menubar",
  "navigation",
  "none",
  "presentation",
  "progressbar",
  "radiogroup",
  "region",
  "search",
  "separator",
  "status",
  "tablist",
  "tabpanel",
  "toolbar",
  "tooltip",
]);

const CHECKED_ROLES = new Set(["checkbox", "radio", "switch", "menuitemcheckbox", "menuitemradio"]);

/**
 * ARIA subset: image alt, accessible names for buttons/links, input
 * labels, aria-checked only where it means something, unknown roles,
 * duplicate ids (breaks aria-labelledby/label-for), heading order,
 * and a missing html lang.
 */
export function checkAriaRules(snapshot: DomSnapshot): DomFinding[] {
  const findings: DomFinding[] = [];
  // A <label for> with no text labels nothing; only text-bearing labels
  // count. byId resolves aria-labelledby references.
  const labelTargets = new Set(
    snapshot.nodes
      .filter((n) => n.tag === "label" && n.attrs?.for && (n.text ?? "").trim() !== "")
      .map((n) => n.attrs!.for),
  );
  const byId = new Map<string, DomNodeSnapshot>();
  for (const n of snapshot.nodes) if (n.id && !byId.has(n.id)) byId.set(n.id, n);
  const seenIds = new Map<string, string>();
  let lastHeadingLevel = 0;

  if (snapshot.lang !== undefined && snapshot.lang.trim() === "") {
    findings.push({
      rule: "aria/html-lang",
      severity: "warn",
      selector: "html",
      message: "<html> has no lang attribute; screen readers cannot pick a pronunciation",
    });
  }

  for (const node of snapshot.nodes) {
    if (node.id) {
      const first = seenIds.get(node.id);
      if (first) {
        findings.push({
          rule: "aria/duplicate-id",
          severity: "error",
          selector: node.selector,
          message: `duplicate id "${node.id}" (first at ${first}); label/aria references become ambiguous`,
        });
      } else {
        seenIds.set(node.id, node.selector);
      }
    }
    if (!isVisible(node) || ariaHidden(node)) continue;

    if (node.role !== undefined && !KNOWN_ROLES.has(node.role)) {
      findings.push({
        rule: "aria/unknown-role",
        severity: "warn",
        selector: node.selector,
        message: `<${node.tag}> role="${node.role}" is not a recognised ARIA role in the checked subset`,
      });
    }
    if (
      node.attrs?.["aria-checked"] !== undefined &&
      !(node.role && CHECKED_ROLES.has(node.role))
    ) {
      findings.push({
        rule: "aria/aria-checked-misuse",
        severity: "error",
        selector: node.selector,
        message: `aria-checked on <${node.tag}>${node.role ? ` role="${node.role}"` : " with no role"}; only checkbox/radio/switch family roles carry checked state`,
      });
    }
    if (node.tag === "img" && node.role !== "presentation" && node.role !== "none") {
      if (node.attrs?.alt === undefined) {
        findings.push({
          rule: "aria/img-alt",
          severity: "error",
          selector: node.selector,
          message: '<img> has no alt attribute (use alt="" only for purely decorative images)',
        });
      }
    }
    const needsName =
      node.tag === "button" ||
      (node.tag === "a" && node.attrs?.href !== undefined) ||
      node.role === "button" ||
      node.role === "link";
    if (needsName && accessibleName(node, byId) === "") {
      findings.push({
        rule: "aria/accessible-name",
        severity: "error",
        selector: node.selector,
        message: `<${node.tag}>${node.role ? ` role="${node.role}"` : ""} has no accessible name (no text, aria-label, or title) — icon-only controls need aria-label`,
      });
    }
    const isFormField =
      (node.tag === "input" &&
        !["hidden", "submit", "button", "reset", "image"].includes(node.attrs?.type ?? "text")) ||
      node.tag === "select" ||
      node.tag === "textarea";
    if (isFormField) {
      const labelled =
        accessibleName(node, byId) !== "" ||
        (node.id !== undefined && labelTargets.has(node.id)) ||
        // Implicit label: <label> wrapping the field shows up in the
        // selector path as a label ancestor.
        /(?:^|>)\s*label(?:[.#[:\s>]|$)/.test(node.selector);
      if (!labelled) {
        findings.push({
          rule: "aria/input-label",
          severity: "error",
          selector: node.selector,
          message: `<${node.tag}> has no label (placeholder text does not count as a label)`,
        });
      }
    }
    const heading = /^h([1-6])$/.exec(node.tag);
    if (heading) {
      const level = Number(heading[1]);
      if (lastHeadingLevel > 0 && level > lastHeadingLevel + 1) {
        findings.push({
          rule: "aria/heading-order",
          severity: "warn",
          selector: node.selector,
          message: `heading level jumps h${lastHeadingLevel} -> h${level}; skipped levels confuse outline navigation`,
        });
      }
      lastHeadingLevel = level;
    }
  }
  return findings;
}

/** Run the full subset over one snapshot. Errors fail; warnings report. */
/** Collector cap in browser-verify; a snapshot at the cap may be partial. */
export const DOM_SNAPSHOT_NODE_CAP = 3_000;

export function evaluateDomSnapshot(snapshot: DomSnapshot): DomCheckResult {
  // Explicit truncated flag wins: a page with exactly cap-many nodes is
  // complete, not capped. The length heuristic only covers snapshots
  // from collectors that do not report the flag.
  const capped =
    snapshot.truncated === true ||
    (snapshot.truncated === undefined && snapshot.nodes.length >= DOM_SNAPSHOT_NODE_CAP);
  const findings: DomFinding[] = capped
    ? [
        {
          rule: "dom-snapshot/capped",
          severity: "warn" as const,
          selector: "html",
          message:
            `DOM snapshot truncated at the ${DOM_SNAPSHOT_NODE_CAP}-node collector cap` +
            (snapshot.totalNodeCount !== undefined
              ? ` (${snapshot.nodes.length} of ${snapshot.totalNodeCount} nodes collected)`
              : "") +
            "; nodes past the cap were not checked, so this subset pass covers only part of the page",
        },
      ]
    : [];
  findings.push(
    ...checkHorizontalOverflow(snapshot),
    ...checkTextTruncation(snapshot),
    ...checkKeyboardFocus(snapshot),
    ...checkAriaRules(snapshot),
  );
  const errorCount = findings.filter((f) => f.severity === "error").length;
  return {
    status: errorCount > 0 ? "fail" : capped ? "warn" : "pass",
    truncated: capped,
    findings,
    errorCount,
    warnCount: findings.length - errorCount,
  };
}

/** One-line-per-finding summary, capped, for vision prompts and reports. */
export function summariseDomFindings(result: DomCheckResult, maxLines = 12): string {
  if (result.findings.length === 0) return "DOM subset checks: no findings.";
  const lines = result.findings
    .slice(0, maxLines)
    .map((f) => `[${f.severity}] ${f.rule} at ${f.selector}: ${f.message}`);
  if (result.findings.length > maxLines) {
    lines.push(`…and ${result.findings.length - maxLines} more findings`);
  }
  return lines.join("\n");
}

export function domResultToCheck(
  snapshot: DomSnapshot,
  result: DomCheckResult,
): ImplementationCheck {
  const name = `dom:${snapshot.viewport.name}:${snapshot.url}`;
  if (result.status === "warn") {
    return {
      name,
      status: "skip",
      detail:
        `WARN (not a pass): ${snapshot.url} @${snapshot.viewport.name}: responsive/a11y ` +
        `evidence incomplete — DOM snapshot truncated, remainder unchecked:\n` +
        summariseDomFindings(result),
    };
  }
  if (result.status === "pass") {
    return {
      name,
      status: "pass",
      detail:
        result.warnCount === 0
          ? `${snapshot.url} @${snapshot.viewport.name}: responsive/a11y subset passed (${snapshot.nodes.length} nodes)`
          : `${snapshot.url} @${snapshot.viewport.name}: responsive/a11y subset passed with ${result.warnCount} warning(s):\n${summariseDomFindings(result)}`,
    };
  }
  return {
    name,
    status: "fail",
    detail: `${snapshot.url} @${snapshot.viewport.name}: ${result.errorCount} error(s), ${result.warnCount} warning(s) in responsive/a11y subset:\n${summariseDomFindings(result)}`,
  };
}
