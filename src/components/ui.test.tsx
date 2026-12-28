import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it, vi } from "vite-plus/test";

/**
 * Jin dogfooding its own frontend checks (batch 3, item 12): a real
 * component interaction/state test for ToggleSwitch.
 *
 * Honest limits: the repo has no DOM test environment (no jsdom /
 * happy-dom / @testing-library in dependencies, and this batch adds
 * none), so there is no real DOM event dispatch, focus traversal, or
 * layout here. What IS exercised for real:
 * - the component's actual onClick handler (invoked from the element
 *   tree the component returns — ToggleSwitch is hook-free, so calling
 *   it directly is calling the same code React would);
 * - the controlled-component state loop: click -> onToggle(next) ->
 *   parent state flips -> re-render reflects aria-checked;
 * - the rendered accessibility attributes (role="switch",
 *   aria-checked, aria-label) via SSR markup, matching the rules
 *   electron/core/verify/responsive-a11y.ts checks in target projects.
 * Real DOM dispatch belongs to a future batch that adds a DOM
 * environment dependency deliberately.
 */

let ToggleSwitch: typeof import("./ui").ToggleSwitch;
let StatusDot: typeof import("./ui").StatusDot;

beforeAll(async () => {
  // ui.tsx imports the zustand store, which touches window at creation.
  vi.stubGlobal("window", { location: { search: "" }, setTimeout: globalThis.setTimeout, jin: {} });
  ({ ToggleSwitch, StatusDot } = await import("./ui"));
});

interface ToggleProps {
  type: string;
  role: string;
  "aria-checked": boolean;
  "aria-label": string;
  onClick: () => void;
}

function renderToggle(
  checked: boolean,
  onToggle: (value: boolean) => void,
  label = "Smoke test",
): ReactElement<ToggleProps> {
  return ToggleSwitch({ checked, onToggle, label }) as ReactElement<ToggleProps>;
}

describe("ToggleSwitch interaction", () => {
  it("clicking reports the flipped value to the parent", () => {
    const onToggle = vi.fn();
    renderToggle(false, onToggle).props.onClick();
    expect(onToggle).toHaveBeenCalledTimes(1);
    expect(onToggle).toHaveBeenCalledWith(true);

    renderToggle(true, onToggle).props.onClick();
    expect(onToggle).toHaveBeenLastCalledWith(false);
  });

  it("controlled loop: click flips parent state and re-render reflects it", () => {
    let checked = false;
    const onToggle = (value: boolean) => {
      checked = value;
    };
    const markup = () => renderToStaticMarkup(renderToggle(checked, onToggle, "Dark mode"));

    expect(markup()).toContain('role="switch"');
    expect(markup()).toContain('aria-checked="false"');
    expect(markup()).toContain('aria-label="Dark mode"');

    renderToggle(checked, onToggle).props.onClick();
    expect(checked).toBe(true);
    expect(markup()).toContain('aria-checked="true"');

    renderToggle(checked, onToggle).props.onClick();
    expect(checked).toBe(false);
    expect(markup()).toContain('aria-checked="false"');
  });

  it("is a native button (keyboard-focusable, Enter/Space activate) with an accessible name", () => {
    const element = renderToggle(false, () => {}, "Notifications");
    expect(element.type).toBe("button");
    expect(element.props.type).toBe("button");
    expect(element.props["aria-label"]).toBe("Notifications");
  });
});

describe("StatusDot", () => {
  it("only pulses for the live tone", () => {
    expect(renderToStaticMarkup(<StatusDot tone="live" pulse />)).toContain("status-dot live live");
    expect(renderToStaticMarkup(<StatusDot tone="danger" pulse />)).toContain("status-dot danger");
    expect(renderToStaticMarkup(<StatusDot tone="danger" pulse />)).not.toContain("danger live");
  });
});
