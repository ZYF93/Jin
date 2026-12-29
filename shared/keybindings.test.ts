import { describe, expect, it } from "vite-plus/test";
import {
  acceleratorFromKeyEvent,
  formatAccelerator,
  keybindingConflicts,
  matchesAccelerator,
  normalizeAccelerator,
  resolveKeybindings,
} from "./keybindings";

describe("keybindings", () => {
  it("normalizes modifier order and aliases, rejects bare keys", () => {
    expect(normalizeAccelerator("shift+cmdorctrl+s")).toBe("CmdOrCtrl+Shift+S");
    expect(normalizeAccelerator("ctrl+option+i")).toBe("Control+Alt+I");
    expect(normalizeAccelerator("k")).toBeNull();
    expect(normalizeAccelerator("CmdOrCtrl+Ctrl+K")).toBeNull();
    expect(normalizeAccelerator("CmdOrCtrl+Banana")).toBeNull();
    expect(normalizeAccelerator("F5")).toBe("F5");
  });

  it("resolves overrides, unbinds, and drops collisions with defaults", () => {
    const resolved = resolveKeybindings({
      commandPalette: "CmdOrCtrl+Shift+P",
      scan: null,
      openProject: "CmdOrCtrl+K", // collides with palette default? palette moved, so ok
      bogus: "CmdOrCtrl+X",
      approve: "not a shortcut",
    });
    expect(resolved.commandPalette).toBe("CmdOrCtrl+Shift+P");
    expect(resolved.scan).toBeNull();
    expect(resolved.openProject).toBe("CmdOrCtrl+K");
    expect(resolved.approve).toBe("CmdOrCtrl+Shift+Enter");
    expect(keybindingConflicts(resolved)).toEqual([]);

    const stealing = resolveKeybindings({ scan: "CmdOrCtrl+K" });
    expect(stealing.commandPalette).toBe("CmdOrCtrl+K");
    expect(stealing.scan).toBe("CmdOrCtrl+Shift+S"); // reverts, never steals
    expect(resolveKeybindings("junk").commandPalette).toBe("CmdOrCtrl+K");
    expect(
      resolveKeybindings({ scan: "CmdOrCtrl+O", openProject: "CmdOrCtrl+O" }).openProject,
    ).toBe("CmdOrCtrl+O");
  });

  it("matches DOM events per platform and formats labels", () => {
    expect(matchesAccelerator({ key: "k", metaKey: true }, "CmdOrCtrl+K", "darwin")).toBe(true);
    expect(matchesAccelerator({ key: "k", ctrlKey: true }, "CmdOrCtrl+K", "darwin")).toBe(false);
    expect(matchesAccelerator({ key: "K", ctrlKey: true }, "CmdOrCtrl+K", "other")).toBe(true);
    expect(
      matchesAccelerator({ key: "S", ctrlKey: true, shiftKey: true }, "CmdOrCtrl+Shift+S", "other"),
    ).toBe(true);
    expect(matchesAccelerator({ key: "s", ctrlKey: true }, "CmdOrCtrl+Shift+S", "other")).toBe(
      false,
    );
    expect(formatAccelerator("CmdOrCtrl+Shift+S", "darwin")).toBe("⌘⇧S");
    expect(formatAccelerator("CmdOrCtrl+Shift+S", "other")).toBe("Ctrl+Shift+S");
    expect(formatAccelerator(null)).toBe("");
  });

  it("captures accelerators from keydown, ignoring modifier-only presses", () => {
    expect(acceleratorFromKeyEvent({ key: "Meta", metaKey: true }, "darwin")).toBeNull();
    expect(acceleratorFromKeyEvent({ key: "p", metaKey: true, shiftKey: true }, "darwin")).toBe(
      "CmdOrCtrl+Shift+P",
    );
    expect(acceleratorFromKeyEvent({ key: "p" }, "other")).toBeNull();
  });
});
