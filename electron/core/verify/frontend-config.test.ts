import { describe, expect, it } from "vite-plus/test";
import {
  assessLoopbackAccess,
  loadFrontendVerifyConfig,
  parseFrontendVerifyConfig,
  resolveAuthMaterial,
  resolveEnvProfile,
} from "./frontend-config";

describe("parseFrontendVerifyConfig", () => {
  it("accepts a full valid config", () => {
    const result = parseFrontendVerifyConfig({
      version: 1,
      baseUrl: "http://127.0.0.1:5173/",
      startCommand: "pnpm dev",
      routes: ["/", { path: "/login", expectText: ["Sign in"], viewports: ["mobile"] }],
      envProfiles: {
        mock: { env: { VITE_API_URL: "http://127.0.0.1:4010", API_KEY: "${ENV:API_KEY}" } },
      },
      defaultEnvProfile: "mock",
      mockSeedCommand: "pnpm seed:mock",
      auth: { mode: "cookie-env", envVar: "JIN_VERIFY_COOKIE" },
      bundleBudgets: { jsBytes: 500_000 },
      bundleDir: "dist",
      pixelDiff: { mode: "warn", threshold: 0.01 },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.config.baseUrl).toBe("http://127.0.0.1:5173");
    expect(result.config.routes.map((r) => r.path)).toEqual(["/", "/login"]);
    expect(result.config.auth).toEqual({ mode: "cookie-env", envVar: "JIN_VERIFY_COOKIE" });
  });

  it("rejects literal secrets without echoing them", () => {
    const secret = "sk-live-1234567890abcdef";
    const result = parseFrontendVerifyConfig({
      routes: ["/"],
      envProfiles: { prod: { env: { API_KEY: secret } } },
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors.join("\n")).toContain("literal secret");
    expect(result.errors.join("\n")).not.toContain(secret);
  });

  it("rejects inlined auth material and non-name envVar", () => {
    const inlined = parseFrontendVerifyConfig({
      routes: ["/"],
      auth: { mode: "cookie-env", envVar: "JIN_VERIFY_COOKIE", cookie: "session=abc" },
    });
    expect(inlined.ok).toBe(false);
    const valueAsName = parseFrontendVerifyConfig({
      routes: ["/"],
      auth: { mode: "header-env", envVar: "Bearer abc123" },
    });
    expect(valueAsName.ok).toBe(false);
  });

  it("rejects URL routes, empty routes, hard pixel diff without threshold", () => {
    expect(parseFrontendVerifyConfig({ routes: ["https://example.com/"] }).ok).toBe(false);
    expect(parseFrontendVerifyConfig({ routes: [] }).ok).toBe(false);
    expect(parseFrontendVerifyConfig({ routes: ["/"], pixelDiff: { mode: "hard" } }).ok).toBe(
      false,
    );
    expect(parseFrontendVerifyConfig("nope").ok).toBe(false);
  });

  it("accepts a project-relative pixel baselineDir and rejects escaping ones", () => {
    const ok = parseFrontendVerifyConfig({
      routes: ["/"],
      pixelDiff: { mode: "hard", threshold: 0.01, baselineDir: ".jin/baselines" },
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.config.pixelDiff?.baselineDir).toBe(".jin/baselines");
    for (const baselineDir of ["../outside", "/abs/path", "a/../../b", ""]) {
      const bad = parseFrontendVerifyConfig({
        routes: ["/"],
        pixelDiff: { mode: "warn", baselineDir },
      });
      expect(bad.ok).toBe(false);
    }
  });

  it("warns on non-loopback baseUrl; duplicate routes are an error", () => {
    const result = parseFrontendVerifyConfig({
      baseUrl: "https://example.com",
      routes: ["/"],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.warnings.join("\n")).toContain("not loopback");
    const duplicate = parseFrontendVerifyConfig({
      routes: ["/", { path: "/", expectText: ["Hi"] }],
    });
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) expect(duplicate.errors.join("\n")).toContain("duplicate route");
  });

  it("rejects unknown fields instead of silently ignoring typos", () => {
    for (const raw of [
      { routes: ["/"], startcommand: "pnpm dev" },
      { routes: ["/"], bundleBudget: { jsBytes: 1 } },
      { routes: [{ path: "/", expecttext: ["Hi"] }] },
      { routes: ["/"], pixelDiff: { mode: "warn", threshhold: 0.1 } },
      { routes: ["/"], bundleBudgets: { jsByte: 1 } },
      { routes: ["/"], bundleBudgets: {} },
      { routes: [{ path: "/", viewports: ["watch"] }] },
      { routes: [{ path: "/", expectText: [42] }] },
      { routes: ["/"], bundleDir: 42 },
      { routes: ["/"], auth: { mode: "none", cookie: "x" } },
    ]) {
      expect(parseFrontendVerifyConfig(raw).ok).toBe(false);
    }
  });
});

describe("load + resolve", () => {
  it("missing file is not an error; invalid JSON is", () => {
    expect(loadFrontendVerifyConfig("/proj", { exists: () => false }).status).toBe("missing");
    const invalid = loadFrontendVerifyConfig("/proj", { exists: () => true, read: () => "{oops" });
    expect(invalid.status).toBe("invalid");
  });

  it("resolves env references and reports missing names only", () => {
    const { env, missing } = resolveEnvProfile(
      { env: { A: "literal", B: "${ENV:FROM_ENV}", C: "${ENV:ABSENT}" } },
      { FROM_ENV: "value" },
    );
    expect(env).toEqual({ A: "literal", B: "value" });
    expect(missing).toEqual(["ABSENT"]);
  });

  it("auth material comes from the environment or fails by name", () => {
    expect(resolveAuthMaterial({ mode: "none" }, {})).toEqual({ ok: true, material: null });
    const missing = resolveAuthMaterial({ mode: "cookie-env", envVar: "JIN_VERIFY_COOKIE" }, {});
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.error).toContain("JIN_VERIFY_COOKIE");
    expect(
      resolveAuthMaterial(
        { mode: "cookie-env", envVar: "JIN_VERIFY_COOKIE" },
        { JIN_VERIFY_COOKIE: "s=1" },
      ),
    ).toEqual({ ok: true, material: "s=1" });
  });
});

describe("assessLoopbackAccess", () => {
  it("no isolation or same-namespace unshare is reachable", () => {
    expect(
      assessLoopbackAccess({
        networkIsolation: "none",
        serverSide: "inside-sandbox",
        browserSide: "outside-sandbox",
      }).reachable,
    ).toBe(true);
    expect(
      assessLoopbackAccess({
        networkIsolation: "unshare",
        serverSide: "inside-sandbox",
        browserSide: "inside-sandbox",
      }).reachable,
    ).toBe(true);
  });

  it("cross-boundary loopback under isolation is unreachable with recommendations", () => {
    const result = assessLoopbackAccess({
      networkIsolation: "unshare",
      serverSide: "inside-sandbox",
      browserSide: "outside-sandbox",
    });
    expect(result.reachable).toBe(false);
    expect(result.reason).toContain("network namespace");
    expect(result.recommendations.length).toBeGreaterThan(0);
  });

  it("sandbox-exec deny-network blocks even same-side loopback", () => {
    const result = assessLoopbackAccess({
      networkIsolation: "sandbox-exec",
      serverSide: "inside-sandbox",
      browserSide: "inside-sandbox",
    });
    expect(result.reachable).toBe(false);
    expect(result.reason).toContain("deny-network");
  });
});
