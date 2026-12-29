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

  it("never lets an override steal a later command's default", () => {
    // commandPalette precedes openProject in the registry; its override
    // onto CmdOrCtrl+O used to silently unbind Open Project.
    const resolved = resolveKeybindings({ commandPalette: "CmdOrCtrl+O" });
    expect(resolved.openProject).toBe("CmdOrCtrl+O");
    expect(resolved.commandPalette).toBe("CmdOrCtrl+K");
    expect(keybindingConflicts(resolved)).toEqual([]);
    // Moving the owner away first frees the default legitimately.
    const moved = resolveKeybindings({
      openProject: "CmdOrCtrl+Shift+O",
      commandPalette: "CmdOrCtrl+O",
    });
    expect(moved.commandPalette).toBe("CmdOrCtrl+O");
    expect(moved.openProject).toBe("CmdOrCtrl+Shift+O");
  });

  it("handles shifted symbols, Plus/Minus, and macOS Option characters", () => {
    expect(normalizeAccelerator("CmdOrCtrl+Shift+!")).toBe("CmdOrCtrl+Shift+1");
    expect(normalizeAccelerator("CmdOrCtrl+!")).toBe("CmdOrCtrl+Shift+1");
    expect(normalizeAccelerator("CmdOrCtrl++")).toBe("CmdOrCtrl+Plus");
    expect(normalizeAccelerator("CmdOrCtrl+-")).toBe("CmdOrCtrl+Minus");
    expect(formatAccelerator("CmdOrCtrl+Shift+Plus", "other")).toBe("Ctrl+Shift++");
    // Shift+1 reports key "!" but code Digit1.
    expect(
      matchesAccelerator(
        { key: "!", code: "Digit1", metaKey: true, shiftKey: true },
        "CmdOrCtrl+Shift+1",
        "darwin",
      ),
    ).toBe(true);
    expect(
      acceleratorFromKeyEvent({ key: "!", code: "Digit1", ctrlKey: true, shiftKey: true }, "other"),
    ).toBe("CmdOrCtrl+Shift+1");
    // macOS Option+K reports a dead-key character; the code names the key.
    expect(
      acceleratorFromKeyEvent({ key: "˚", code: "KeyK", metaKey: true, altKey: true }, "darwin"),
    ).toBe("CmdOrCtrl+Alt+K");
    expect(
      matchesAccelerator(
        { key: "˚", code: "KeyK", metaKey: true, altKey: true },
        "CmdOrCtrl+Alt+K",
        "darwin",
      ),
    ).toBe(true);
    // Shift+= is Plus.
    expect(
      acceleratorFromKeyEvent({ key: "+", code: "Equal", ctrlKey: true, shiftKey: true }, "other"),
    ).toBe("CmdOrCtrl+Shift+Plus");
  });

  it("requires the exact modifier chord and records Cmd+Ctrl whole", () => {
    expect(
      matchesAccelerator({ key: "k", metaKey: true, ctrlKey: true }, "CmdOrCtrl+K", "darwin"),
    ).toBe(false);
    expect(
      matchesAccelerator({ key: "k", ctrlKey: true, metaKey: true }, "CmdOrCtrl+K", "other"),
    ).toBe(false);
    expect(acceleratorFromKeyEvent({ key: "k", metaKey: true, ctrlKey: true }, "darwin")).toBe(
      "Command+Control+K",
    );
    expect(
      matchesAccelerator({ key: "k", metaKey: true, ctrlKey: true }, "Command+Control+K", "darwin"),
    ).toBe(true);
  });

  it("captures accelerators from keydown, ignoring modifier-only presses", () => {
    expect(acceleratorFromKeyEvent({ key: "Meta", metaKey: true }, "darwin")).toBeNull();
    expect(acceleratorFromKeyEvent({ key: "p", metaKey: true, shiftKey: true }, "darwin")).toBe(
      "CmdOrCtrl+Shift+P",
    );
    expect(acceleratorFromKeyEvent({ key: "p" }, "other")).toBeNull();
  });
});
