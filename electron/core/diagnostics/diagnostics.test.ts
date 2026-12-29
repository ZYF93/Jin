import { describe, expect, it } from "vite-plus/test";
import { buildDiagnosticsBundle, diagnosticsFileName, redactValue, scrubText } from "./diagnostics";
import { checkSigningConfig } from "./signing-check";

describe("diagnostics bundle", () => {
  it("redacts secrets and home paths but keeps hasApiKey booleans", () => {
    const bundle = buildDiagnosticsBundle({
      generatedAt: "2026-12-28T00:00:00Z",
      appVersion: "0.0.0",
      packaged: true,
      platform: "darwin",
      arch: "arm64",
      versions: { electron: "44", node: undefined },
      settings: {
        provider: { model: "m", hasApiKey: true, apiKey: "sk-1234567890abcdef" },
        customHeaders: { Authorization: "Bearer abcdefgh12345678" },
      },
      projectRoot: "/Users/tester/project",
      homeDir: "/Users/tester",
      logTails: [{ name: "llm.log", text: "key sk-1234567890abcdef at /Users/tester/x" }],
    });
    const text = JSON.stringify(bundle);
    expect(text).not.toContain("sk-1234567890abcdef");
    expect(text).not.toContain("abcdefgh12345678");
    expect(text).not.toContain("/Users/tester");
    expect(text).toContain('"hasApiKey":true');
    expect(bundle.projectRoot).toBe("~/project");
    expect(diagnosticsFileName(new Date("2026-12-28T01:02:03Z"))).toContain("jin-diagnostics-2026");
  });

  it("scrubs url credentials, cookies, jwt, innocuous custom headers, other homes", () => {
    const bundle = buildDiagnosticsBundle({
      generatedAt: "2026-12-28T00:00:00Z",
      appVersion: "0.0.0",
      packaged: true,
      platform: "linux",
      arch: "x64",
      versions: {},
      settings: {
        provider: {
          baseUrl: "https://user:p4ssw0rd@api.example.com/v1?api_key=querysecret123",
          customHeaders: { "X-Custom": "innocuous-token-value" },
          cookie: "session=cookievalue123",
        },
      },
      homeDir: "/home/tester",
      logTails: [
        {
          name: "x.log",
          text: "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart123 at /home/colleague/secret.txt and C:\\Users\\other\\file",
        },
      ],
    });
    const text = JSON.stringify(bundle);
    for (const leaked of [
      "p4ssw0rd",
      "querysecret123",
      "innocuous-token-value",
      "cookievalue123",
      "signaturepart123",
      "colleague",
      "other",
    ]) {
      expect(text).not.toContain(leaked);
    }
  });

  it("scrubs free text and truncates deep structures", () => {
    expect(scrubText("Bearer abcdefgh1234")).toBe("[redacted]");
    expect(redactValue({ a: { b: { c: 1 } } })).toEqual({ a: { b: { c: 1 } } });
  });
});

describe("signing check", () => {
  it("flags missing hardened runtime as error and missing identity as warn", () => {
    const report = checkSigningConfig({ appId: "dev.jin", mac: {}, win: {}, publish: [{}] }, {});
    expect(report.releasable).toBe(false);
    expect(report.findings.some((f) => f.level === "error" && f.platform === "mac")).toBe(true);
    expect(report.findings.some((f) => f.level === "warn" && f.message.includes("identity"))).toBe(
      true,
    );
  });

  it("passes a fully configured release", () => {
    const report = checkSigningConfig(
      {
        appId: "dev.jin",
        mac: {
          hardenedRuntime: true,
          entitlements: "build/entitlements.mac.plist",
          identity: "Developer ID",
        },
        win: { certificateFile: "cert.pfx" },
        publish: [{ provider: "github" }],
      },
      { APPLE_ID: "a@b.c", APPLE_APP_SPECIFIC_PASSWORD: "x" },
    );
    expect(report.releasable).toBe(true);
    expect(report.findings.every((f) => f.level === "ok")).toBe(true);
  });
});
