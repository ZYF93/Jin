import { describe, expect, it } from "vite-plus/test";
import {
  checkAriaRules,
  checkHorizontalOverflow,
  checkKeyboardFocus,
  checkTextTruncation,
  domResultToCheck,
  evaluateDomSnapshot,
  type DomSnapshot,
} from "./responsive-a11y";

function snapshot(nodes: DomSnapshot["nodes"], extra: Partial<DomSnapshot> = {}): DomSnapshot {
  return {
    url: "http://127.0.0.1:5173/",
    viewport: { name: "mobile", width: 390, height: 844 },
    lang: "en",
    nodes,
    ...extra,
  };
}

describe("horizontal overflow", () => {
  it("flags document and element overflow, exempts scrollable containers", () => {
    const findings = checkHorizontalOverflow(
      snapshot(
        [
          { tag: "div", selector: "div.wide", rect: { x: 0, y: 0, width: 500, height: 40 } },
          {
            tag: "div",
            selector: "div.carousel > div",
            rect: { x: 300, y: 0, width: 300, height: 40 },
            inScrollableContainer: true,
          },
          { tag: "div", selector: "div.ok", rect: { x: 0, y: 0, width: 390, height: 40 } },
          {
            tag: "aside",
            selector: "aside.drawer",
            rect: { x: 390, y: 0, width: 280, height: 800 },
            visible: false,
          },
        ],
        { documentScrollWidth: 512, documentClientWidth: 390 },
      ),
    );
    expect(findings.map((f) => f.selector)).toEqual(["html", "div.wide"]);
    expect(findings[1].message).toContain("110px past");
  });
});

describe("text truncation", () => {
  it("errors on silent clipping, warns on ellipsis", () => {
    const findings = checkTextTruncation(
      snapshot([
        {
          tag: "h1",
          selector: "h1",
          text: "A very long heading",
          scrollWidth: 600,
          clientWidth: 350,
          overflowX: "hidden",
        },
        {
          tag: "p",
          selector: "p.teaser",
          text: "Long teaser",
          scrollWidth: 600,
          clientWidth: 350,
          overflowX: "hidden",
          textOverflow: "ellipsis",
        },
        {
          tag: "p",
          selector: "p.fine",
          text: "Short",
          scrollWidth: 100,
          clientWidth: 350,
          overflowX: "hidden",
        },
      ]),
    );
    expect(findings).toHaveLength(2);
    expect(findings[0]).toMatchObject({ severity: "error", rule: "text-truncation/clipped" });
    expect(findings[1]).toMatchObject({ severity: "warn", rule: "text-truncation/intentional" });
  });
});

describe("keyboard focus", () => {
  it("flags click-divs, aria-hidden focusables, positive tabIndex", () => {
    const findings = checkKeyboardFocus(
      snapshot([
        { tag: "div", selector: "div.card", hasClickHandler: true },
        {
          tag: "button",
          selector: "button.hidden",
          text: "x",
          tabIndex: 0,
          attrs: { "aria-hidden": "true" },
        },
        { tag: "a", selector: "a.jump", text: "jump", attrs: { href: "/x" }, tabIndex: 3 },
        { tag: "button", selector: "button.ok", text: "OK", tabIndex: 0 },
        { tag: "div", selector: "div.tab", role: "tab", text: "Tab", tabIndex: -1 },
      ]),
    );
    expect(findings.map((f) => f.rule)).toEqual([
      "keyboard/click-not-focusable",
      "keyboard/aria-hidden-focusable",
      "keyboard/positive-tabindex",
    ]);
  });
});

describe("aria subset", () => {
  it("flags img alt, unnamed icon button, unlabelled input, aria-checked misuse, duplicate ids", () => {
    const findings = checkAriaRules(
      snapshot([
        { tag: "img", selector: "img.hero", attrs: { src: "/hero.png" } },
        { tag: "img", selector: "img.deco", attrs: { alt: "" } },
        { tag: "button", selector: "button.icon", text: "" },
        { tag: "button", selector: "button.icon2", attrs: { "aria-label": "Close" } },
        {
          tag: "input",
          selector: "input.email",
          id: "email",
          attrs: { type: "email", placeholder: "Email" },
        },
        { tag: "label", selector: "label", attrs: { for: "name" }, text: "Name" },
        { tag: "input", selector: "input.name", id: "name", attrs: { type: "text" } },
        { tag: "div", selector: "div.toggle", attrs: { "aria-checked": "true" } },
        { tag: "div", selector: "div.dup1", id: "dup" },
        { tag: "span", selector: "span.dup2", id: "dup" },
        { tag: "h1", selector: "h1", text: "Title" },
        { tag: "h3", selector: "h3", text: "Skipped" },
      ]),
    );
    const rules = findings.map((f) => f.rule);
    expect(rules).toContain("aria/img-alt");
    expect(rules).toContain("aria/accessible-name");
    expect(rules).toContain("aria/input-label");
    expect(rules).toContain("aria/aria-checked-misuse");
    expect(rules).toContain("aria/duplicate-id");
    expect(rules).toContain("aria/heading-order");
    expect(findings.filter((f) => f.severity === "error")).toHaveLength(5);
  });

  it("resolves aria-labelledby and label text instead of crediting references", () => {
    const findings = checkAriaRules(
      snapshot([
        { tag: "button", selector: "button.a", attrs: { "aria-labelledby": "missing-id" } },
        { tag: "span", selector: "span#lbl", id: "lbl", text: "Save changes" },
        { tag: "button", selector: "button.b", attrs: { "aria-labelledby": "lbl" } },
        { tag: "label", selector: "label", attrs: { for: "email" }, text: "" },
        { tag: "input", selector: "input#email", id: "email", attrs: { type: "email" } },
        {
          tag: "input",
          selector: "label.wrap > input",
          attrs: { type: "text" },
        },
      ]),
    );
    const labelErrors = findings.filter(
      (f) => f.rule === "aria/accessible-name" || f.rule === "aria/input-label",
    );
    expect(labelErrors.map((f) => f.selector)).toEqual(["button.a", "input#email"]);
  });

  it("warns when the DOM snapshot hit the collector cap", () => {
    const nodes = Array.from({ length: 3000 }, (_, i) => ({
      tag: "div",
      selector: `div.n${i}`,
      text: "x",
    }));
    const result = evaluateDomSnapshot(snapshot(nodes));
    // Truncated evidence is warn, never pass (M2), and maps to skip.
    expect(result.status).toBe("warn");
    expect(result.truncated).toBe(true);
    expect(domResultToCheck(snapshot(nodes), result).status).toBe("skip");
    expect(domResultToCheck(snapshot(nodes), result).detail).toContain("not a pass");
    expect(result.warnCount).toBe(1);
    expect(result.findings[0]?.rule).toBe("dom-snapshot/capped");
  });

  it("clean snapshot passes and maps to an ImplementationCheck", () => {
    const snap = snapshot([
      { tag: "h1", selector: "h1", text: "Hello", rect: { x: 0, y: 0, width: 300, height: 40 } },
      {
        tag: "button",
        selector: "button.cta",
        text: "Start",
        tabIndex: 0,
        rect: { x: 0, y: 50, width: 120, height: 44 },
      },
    ]);
    const result = evaluateDomSnapshot(snap);
    expect(result.status).toBe("pass");
    expect(domResultToCheck(snap, result)).toMatchObject({ status: "pass" });
    expect(domResultToCheck(snap, result).name).toContain("dom:mobile:");
  });
});

describe("explicit DOM truncated flag (A batch)", () => {
  it("truncated=true warns with counts; exactly-cap complete snapshot does not", () => {
    const nodes = Array.from({ length: 3000 }, (_, i) => ({
      tag: "div",
      selector: `div.n${i}`,
      text: "x",
    }));
    const complete = evaluateDomSnapshot(
      snapshot(nodes, { truncated: false, totalNodeCount: 3000 }),
    );
    expect(complete.findings.some((f) => f.rule === "dom-snapshot/capped")).toBe(false);

    const truncated = evaluateDomSnapshot(
      snapshot(nodes.slice(0, 10), { truncated: true, totalNodeCount: 4321 }),
    );
    const finding = truncated.findings.find((f) => f.rule === "dom-snapshot/capped");
    expect(finding?.severity).toBe("warn");
    expect(finding?.message).toContain("10 of 4321");
    expect(truncated.status).toBe("warn");
    expect(complete.status).toBe("pass");
  });
});
