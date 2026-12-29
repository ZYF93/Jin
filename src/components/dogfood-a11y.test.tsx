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
  ({ fuzzyMatch } = await import("./CommandPalette"));
});

/** Crude markup -> snapshot for button/input nodes (dogfood subset). */
function snapshotFromMarkup(markup: string): DomNodeSnapshot[] {
  const nodes: DomNodeSnapshot[] = [];
  for (const match of markup.matchAll(/<(button|input)\b([^>]*)>([^<]*)/g)) {
    const [, tag, attrs, text] = match;
    const attr = (name: string): string | undefined =>
      new RegExp(`${name}="([^"]*)"`).exec(attrs)?.[1];
    nodes.push({
      tag,
      selector: `${tag}[${nodes.length}]`,
      role: attr("role"),
      text: text.trim(),
      tabIndex: 0,
      attrs: {
        ...(attr("aria-label") ? { "aria-label": attr("aria-label") as string } : {}),
        ...(attr("aria-checked") ? { "aria-checked": attr("aria-checked") as string } : {}),
        ...(attr("placeholder") ? { placeholder: attr("placeholder") as string } : {}),
        ...(attr("type") ? { type: attr("type") as string } : {}),
      },
    });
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

  it("command palette fuzzy matching finds commands by subsequence", () => {
    expect(fuzzyMatch("opnprj", "open project")).toBe(true);
    expect(fuzzyMatch("xyz", "open project")).toBe(false);
    expect(fuzzyMatch("", "anything")).toBe(true);
  });
});
