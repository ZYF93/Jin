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

describe("diagnostics bundle sections (A batch)", () => {
  it("includes sandbox/usage/agent/windowCount, redacted", () => {
    const bundle = buildDiagnosticsBundle({
      generatedAt: "2026-12-29T00:00:00Z",
      appVersion: "0.3.0",
      packaged: false,
      platform: "linux",
      arch: "x64",
      versions: {},
      settings: {},
      sandbox: { enabled: true, degraded: true, networkIsolation: "none" },
      usage: { calls: 3, cacheHitRate: 0.5, cacheSavingsUsd: 1.2 },
      agent: { phase: "idle", message: "ready" },
      windowCount: 2,
    });
    expect(bundle.sandbox).toMatchObject({ degraded: true });
    expect(bundle.usage).toMatchObject({ cacheHitRate: 0.5 });
    expect(bundle.agent).toMatchObject({ phase: "idle" });
    expect(bundle.windowCount).toBe(2);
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

describe("diagnostics scrub expansion (audit M24)", () => {
  it("scrubs quoted JSON/header assignments and query secrets", () => {
    const samples = [
      '{"apiKey":"supersecretvalue1"}',
      'apiKey: "supersecretvalue2"',
      '{"Authorization":"supersecretvalue3"}',
      "https://x.example/cb?sig=supersecretvalue4&ok=1",
      'pwd = "supersecretvalue5"',
      "contact user@example.com please",
    ];
    for (const sample of samples) {
      expect(scrubText(sample)).not.toContain("supersecretvalue");
      expect(scrubText(sample)).not.toContain("user@example.com");
    }
  });

  it("identity/endpoint values are reduced to origin or redacted", () => {
    const out = redactValue({
      identity: { actorId: "user:bob:123", email: "bob@example.com", name: "Bob" },
      provider: { baseUrl: "https://api.example.com/v1?key=x" },
      updates: { feedUrl: "https://feed.example.com/releases" },
    }) as Record<string, Record<string, string>>;
    expect(JSON.stringify(out)).not.toContain("bob@example.com");
    expect(JSON.stringify(out)).not.toContain("user:bob");
    expect(out.provider?.baseUrl).toBe("https://api.example.com");
    expect(out.updates?.feedUrl).toBe("https://feed.example.com");
  });
});
