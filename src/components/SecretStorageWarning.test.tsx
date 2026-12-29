import { describe, expect, it } from "vite-plus/test";
import {
  apiKeyStorageDescription,
  secretStorageFromSettings,
  secretStorageWarningText,
} from "./SecretStorageWarning";

describe("secret storage warning (H3)", () => {
  it("warns loudly when secrets fall back to plaintext-equivalent storage", () => {
    const zh = secretStorageWarningText({ encrypted: false }, "zh");
    expect(zh).toContain("等同明文");
    expect(zh).toContain("重新保存密钥");
    const en = secretStorageWarningText({ encrypted: false, backend: "basic_text" }, "en");
    expect(en).toContain("plaintext-equivalent");
    expect(en).toContain("re-save your keys");
  });

  it("stays silent when encrypted or when the backend has not reported yet", () => {
    expect(secretStorageWarningText({ encrypted: true }, "zh")).toBeNull();
    expect(secretStorageWarningText({ encrypted: true, warning: "stale" }, "en")).toBeNull();
    expect(secretStorageWarningText(null, "zh")).toBeNull();
    expect(secretStorageWarningText(undefined, "en")).toBeNull();
  });

  it("API-key row only claims encryption when the backend confirms it", () => {
    expect(apiKeyStorageDescription(true, { encrypted: true }, "zh")).toContain("已加密保存");
    expect(apiKeyStorageDescription(true, { encrypted: false }, "zh")).toContain("等同明文");
    expect(apiKeyStorageDescription(true, { encrypted: false }, "zh")).not.toContain("已加密");
    // Unknown status (backend not emitting yet): neutral, no encryption claim.
    expect(apiKeyStorageDescription(true, undefined, "zh")).not.toContain("加密");
    expect(apiKeyStorageDescription(false, undefined, "en")).not.toContain("encrypted");
    expect(apiKeyStorageDescription(false, { encrypted: false }, "en")).toContain(
      "plaintext-equivalent",
    );
  });

  it("reads the backend field defensively until it exists", () => {
    expect(secretStorageFromSettings({})).toBeUndefined();
    expect(secretStorageFromSettings(null)).toBeUndefined();
    expect(secretStorageFromSettings({ secretStorage: { encrypted: "no" } })).toBeUndefined();
    expect(
      secretStorageFromSettings({ secretStorage: { encrypted: false, backend: "basic_text" } }),
    ).toEqual({ encrypted: false, backend: "basic_text", warning: null });
  });

  it("appends backend detail verbatim when provided", () => {
    const text = secretStorageWarningText(
      { encrypted: false, warning: "safeStorage backend: basic_text" },
      "en",
    );
    expect(text?.endsWith("safeStorage backend: basic_text")).toBe(true);
  });
});
