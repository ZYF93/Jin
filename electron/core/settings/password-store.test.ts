import { describe, expect, it } from "vite-plus/test";
import { linuxPasswordStoreFlag } from "./password-store";

describe("linuxPasswordStoreFlag (safeStorage on unrecognised desktops)", () => {
  it("forces gnome-libsecret on Cutefish (own Wayland compositor, ships gnome-keyring)", () => {
    expect(
      linuxPasswordStoreFlag("linux", { XDG_CURRENT_DESKTOP: "Cutefish" }, ["electron", "."]),
    ).toBe("gnome-libsecret");
    expect(
      linuxPasswordStoreFlag(
        "linux",
        { XDG_CURRENT_DESKTOP: "cutefish", XDG_SESSION_DESKTOP: "cutefish" },
        [],
      ),
    ).toBe("gnome-libsecret");
  });

  it("forces gnome-libsecret on other unknown/tiling desktops and empty env", () => {
    for (const desktop of ["Hyprland", "sway", "niri", "i3", ""]) {
      expect(linuxPasswordStoreFlag("linux", { XDG_CURRENT_DESKTOP: desktop }, [])).toBe(
        "gnome-libsecret",
      );
    }
    expect(linuxPasswordStoreFlag("linux", {}, [])).toBe("gnome-libsecret");
  });

  it("leaves recognised desktops to Chromium's own mapping", () => {
    for (const desktop of [
      "GNOME",
      "X-Cinnamon",
      "Deepin",
      "Pantheon",
      "XFCE",
      "UKUI",
      "unity",
      "KDE",
      "GNOME:GNOME-Classic",
    ]) {
      expect(linuxPasswordStoreFlag("linux", { XDG_CURRENT_DESKTOP: desktop }, [])).toBeNull();
    }
  });

  it("keeps KWallet for a KDE session behind an unknown desktop name", () => {
    expect(
      linuxPasswordStoreFlag(
        "linux",
        { XDG_CURRENT_DESKTOP: "Hyprland", KDE_FULL_SESSION: "true", KDE_SESSION_VERSION: "6" },
        [],
      ),
    ).toBe("kwallet6");
    expect(linuxPasswordStoreFlag("linux", { KDE_SESSION_VERSION: "5" }, [])).toBe("kwallet5");
  });

  it("respects an explicit argv flag and the env override", () => {
    expect(
      linuxPasswordStoreFlag("linux", { XDG_CURRENT_DESKTOP: "Cutefish" }, [
        "electron",
        "--password-store=basic",
      ]),
    ).toBeNull();
    expect(
      linuxPasswordStoreFlag(
        "linux",
        { XDG_CURRENT_DESKTOP: "Cutefish", JIN_PASSWORD_STORE: "kwallet6" },
        [],
      ),
    ).toBe("kwallet6");
    expect(
      linuxPasswordStoreFlag(
        "linux",
        { XDG_CURRENT_DESKTOP: "Cutefish", JIN_PASSWORD_STORE: "bogus" },
        [],
      ),
    ).toBeNull();
  });

  it("is a no-op off Linux", () => {
    expect(linuxPasswordStoreFlag("darwin", { XDG_CURRENT_DESKTOP: "Cutefish" }, [])).toBeNull();
    expect(linuxPasswordStoreFlag("win32", {}, [])).toBeNull();
  });
});
