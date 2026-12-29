import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vite-plus/test";
import {
  evaluateDomSnapshot,
  type DomNodeSnapshot,
} from "../../electron/core/verify/responsive-a11y";
import type { AppSettings } from "../../shared/ipc";

/**
 * Jin dogfooding its own UI + a11y checks (batch 16).
 *
 * Renders Jin's own settings primitives and keybindings group to markup,
 * asserts the accessibility contract (radiogroup/radio, labelled inputs,
 * named buttons), then feeds a snapshot derived from that markup through
 * Jin's own responsive-a11y checker — the same subset checker Jin runs on
 * target projects. Honest limit: no DOM environment in this repo, so this
 * is markup-level, not focus traversal or layout; the packaged smoke and
 * browser-verify paths cover rendered behaviour.
 */

let primitives: typeof import("./settings-primitives");
let KeybindingsGroup: typeof import("./settings-keybindings").KeybindingsGroup;
let fuzzyMatch: typeof import("./CommandPalette").fuzzyMatch;
let clampActiveIndex: typeof import("./CommandPalette").clampActiveIndex;

beforeAll(async () => {
  vi.stubGlobal("window", {
    location: { search: "" },
    setTimeout: globalThis.setTimeout,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    jin: {},
  });
  vi.stubGlobal("navigator", { platform: "MacIntel" });
  primitives = await import("./settings-primitives");
  ({ KeybindingsGroup } = await import("./settings-keybindings"));
  ({ fuzzyMatch, clampActiveIndex } = await import("./CommandPalette"));
});

/**
 * Markup -> snapshot, faithfully: every element, its real attributes,
 * aggregated text, ancestor selector path, and the tabIndex the browser
 * would compute (explicit attribute, else native focusability, else
 * undefined). The previous version fabricated tabIndex=0 for button/input
 * only, which made the keyboard rules pass by construction and hid
 * every other element from the checker. Click handlers are NOT
 * detectable from static markup and are never invented here.
 */
function snapshotFromMarkup(markup: string): DomNodeSnapshot[] {
  const voidTags = new Set(["input", "img", "br", "hr", "meta", "link", "source"]);
  const decode = (value: string): string =>
    value
      .replace(/&quot;/g, '"')
      .replace(/&#x27;|&apos;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
  interface Frame {
    node: DomNodeSnapshot;
    textParts: string[];
    ariaHidden: boolean;
  }
  const nodes: DomNodeSnapshot[] = [];
  const stack: Frame[] = [];
  const tokenPattern = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][\w-]*)((?:\s+[^<>]*?)?)(\/?)>|([^<]+)/g;
  for (const match of markup.matchAll(tokenPattern)) {
    const [, closing, rawTag, rawAttrs, selfClosing, text] = match;
    if (text !== undefined) {
      const decoded = decode(text);
      for (const frame of stack) frame.textParts.push(decoded);
      continue;
    }
    if (!rawTag) continue;
    const tag = rawTag.toLowerCase();
    if (closing) {
      // Pop to the matching open tag (markup from React is well-formed).
      for (let index = stack.length - 1; index >= 0; index -= 1) {
        if (stack[index].node.tag === tag) {
          stack.length = index;
          break;
        }
      }
      continue;
    }
    const attrs: Record<string, string> = {};
    for (const attr of (rawAttrs ?? "").matchAll(
      /([\w-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g,
    )) {
      attrs[attr[1].toLowerCase()] = decode(attr[2] ?? attr[3] ?? attr[4] ?? "");
    }
    const parent = stack[stack.length - 1];
    const ariaHidden = attrs["aria-hidden"] === "true" || Boolean(parent?.ariaHidden);
    const selector = parent ? `${parent.node.selector} > ${tag}` : tag;
    const disabled = "disabled" in attrs;
    const nativeFocusable =
      !disabled &&
      (tag === "button" ||
        tag === "select" ||
        tag === "textarea" ||
        tag === "summary" ||
        (tag === "a" && attrs.href !== undefined) ||
        (tag === "input" && attrs.type !== "hidden"));
    const tabIndex =
      attrs.tabindex !== undefined ? Number(attrs.tabindex) : nativeFocusable ? 0 : undefined;
    const node: DomNodeSnapshot = {
      tag,
      selector: `${selector}[${nodes.length}]`,
      ...(attrs.id ? { id: attrs.id } : {}),
      ...(attrs.role ? { role: attrs.role } : {}),
      attrs,
      text: "",
      ...(tabIndex !== undefined && Number.isFinite(tabIndex) ? { tabIndex } : {}),
      visible: !("hidden" in attrs) && !/display\s*:\s*none/.test(attrs.style ?? ""),
    };
    if (ariaHidden) node.attrs = { ...attrs, "aria-hidden": "true" };
    nodes.push(node);
    if (!voidTags.has(tag) && !selfClosing) {
      const frame: Frame = { node, textParts: [], ariaHidden };
      stack.push(frame);
      // Text is only complete at the end; keep a live reference.
      Object.defineProperty(node, "text", {
        enumerable: true,
        get: () => frame.textParts.join("").replace(/\s+/g, " ").trim(),
      });
    }
  }
  return nodes;
}

describe("own UI dogfooding (batch 16)", () => {
  it("segmented control is a radiogroup with checked state", () => {
    const markup = renderToStaticMarkup(
      <primitives.Segmented
        value="dark"
        onChange={() => undefined}
        options={[
          { value: "dark", label: "深色" },
          { value: "light", label: "浅色" },
        ]}
      />,
    );
    expect(markup).toContain('role="radiogroup"');
    expect(markup).toContain('role="radio"');
    expect(markup).toContain('aria-checked="true"');
    expect(markup).toContain('aria-checked="false"');
  });

  it("commit fields carry accessible names", () => {
    const markup = renderToStaticMarkup(
      <>
        <primitives.CommitText label="Base URL" value="https://x" onCommit={() => undefined} />
        <primitives.CommitNumber
          label="温度"
          value={0.2}
          min={0}
          max={2}
          onCommit={() => undefined}
        />
        <primitives.CommitSlider
          label="字号缩放"
          value={1}
          min={0.85}
          max={1.3}
          step={0.05}
          format={(v) => `${v}`}
          onCommit={() => undefined}
        />
      </>,
    );
    expect(markup).toContain('aria-label="Base URL"');
    expect(markup).toContain('aria-label="温度"');
    expect(markup).toContain('aria-label="字号缩放"');
  });

  it("keybindings group renders every command with named controls", () => {
    const settings = {
      ui: { reduceMotion: false, fontScale: 1, keybindings: { scan: null } },
    } as unknown as AppSettings;
    const markup = renderToStaticMarkup(
      <KeybindingsGroup settings={settings} lang="zh" save={() => undefined} />,
    );
    expect(markup).toContain("命令面板");
    expect(markup).toContain("未绑定"); // scan unbound
    expect(markup).toContain('aria-label="命令面板 快捷键"');
    expect(markup).toContain('aria-label="解除绑定"');
  });

  it("own markup passes Jin's own a11y subset checker", () => {
    const settings = {
      ui: { reduceMotion: false, fontScale: 1, keybindings: {} },
    } as unknown as AppSettings;
    const markup = renderToStaticMarkup(
      <>
        <primitives.Segmented
          value="zh"
          onChange={() => undefined}
          options={[
            { value: "zh", label: "简体中文" },
            { value: "en", label: "English" },
          ]}
        />
        <primitives.CommitText label="模型" value="m1" onCommit={() => undefined} />
        <KeybindingsGroup settings={settings} lang="zh" save={() => undefined} />
      </>,
    );
    const result = evaluateDomSnapshot({
      url: "jin://settings",
      viewport: { name: "desktop", width: 1280, height: 800 },
      lang: "zh-CN",
      nodes: snapshotFromMarkup(markup),
    });
    const errors = result.findings.filter((finding) => finding.severity === "error");
    expect(errors).toEqual([]);
  });

  it("snapshot parser does not fabricate a pass (negative control)", () => {
    // If the parser invented tabIndex/labels again, these real defects
    // would vanish and this test would fail.
    const markup = [
      '<button><svg aria-hidden="true"></svg></button>',
      '<input type="text" placeholder="only a placeholder" />',
      '<img src="x.png" />',
      '<div role="button" tabindex="-1">Go</div>',
      '<div aria-hidden="true"><button>Hidden</button></div>',
    ].join("");
    const result = evaluateDomSnapshot({
      url: "jin://negative-control",
      viewport: { name: "desktop", width: 1280, height: 800 },
      lang: "en",
      nodes: snapshotFromMarkup(markup),
    });
    const rules = result.findings.map((finding) => finding.rule);
    expect(rules).toContain("aria/accessible-name");
    expect(rules).toContain("aria/input-label");
    expect(rules).toContain("aria/img-alt");
    expect(rules).toContain("keyboard/aria-hidden-focusable");
    expect(result.errorCount).toBeGreaterThan(0);
  });

  it("command palette fuzzy matching finds commands by subsequence", () => {
    expect(fuzzyMatch("opnprj", "open project")).toBe(true);
    expect(fuzzyMatch("xyz", "open project")).toBe(false);
    expect(fuzzyMatch("", "anything")).toBe(true);
  });

  it("command palette active index clamps when enabled commands shrink the list", () => {
    expect(clampActiveIndex(9, 3)).toBe(2);
    expect(clampActiveIndex(9, 0)).toBe(0);
    expect(clampActiveIndex(-1, 3)).toBe(0);
    expect(clampActiveIndex(1, 3)).toBe(1);
  });
});
