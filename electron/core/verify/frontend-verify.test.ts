import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import type {
  BrowserActionResult,
  BrowserConsoleEntry,
  BrowserDriver,
  BrowserDriverCreateOptions,
  BrowserDriverFactory,
  BrowserNetworkFailure,
  BrowserPageError,
  BrowserPageSnapshot,
} from "./browser-verify";
import { findBuildOutput, runFrontendVerify } from "./frontend-verify";
import type { DomSnapshot } from "./responsive-a11y";

/**
 * Orchestration tests with a fake driver and temp build output. The real
 * Electron adapter (hidden BrowserWindow, capturePage, DOM collector
 * script, auth injection into the partition session) is NOT exercised
 * here — no Electron/display in the test process.
 */
class FakePage implements BrowserDriver {
  url = "about:blank";
  constructor(private readonly mobileOverflow = true) {}
  async navigate(url: string): Promise<void> {
    this.url = url;
  }
  async setViewport(): Promise<void> {}
  async click(): Promise<BrowserActionResult> {
    return { ok: true };
  }
  async fill(): Promise<BrowserActionResult> {
    return { ok: true };
  }
  async pageText(): Promise<string> {
    return "Hello Jin dashboard";
  }
  async snapshot(): Promise<BrowserPageSnapshot> {
    return {
      url: this.url,
      title: "Fake",
      bodyText: "Hello Jin dashboard",
      elementCount: 4,
      visibleElementCount: 4,
    };
  }
  async domSnapshot(viewportName: string): Promise<DomSnapshot> {
    const mobile = viewportName === "mobile";
    return {
      url: this.url,
      viewport: {
        name: viewportName,
        width: mobile ? 390 : 1440,
        height: mobile ? 844 : 900,
      },
      documentScrollWidth: mobile ? 390 : 1440,
      documentClientWidth: mobile ? 390 : 1440,
      lang: "en",
      nodes: [
        {
          tag: "button",
          selector: "main > button.cta",
          text: "Save",
          rect: { x: 0, y: 0, width: 120, height: 40 },
          tabIndex: 0,
          visible: true,
        },
        // Mobile-only horizontal overflow: the subset must fail mobile
        // while desktop passes.
        ...(mobile && this.mobileOverflow
          ? [
              {
                tag: "div",
                selector: "main > div.wide",
                rect: { x: 0, y: 50, width: 500, height: 40 },
                visible: true,
              },
            ]
          : []),
      ],
    };
  }
  async screenshot(): Promise<Uint8Array> {
    return new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
  }
  currentUrl(): string {
    return this.url;
  }
  onConsole(_listener: (entry: BrowserConsoleEntry) => void): void {}
  onPageError(_listener: (error: BrowserPageError) => void): void {}
  onNetworkFailure(_listener: (failure: BrowserNetworkFailure) => void): void {}
  close(): void {}
}

function fakeFactory(
  options: { mobileOverflow?: boolean } = {},
): BrowserDriverFactory & { created: BrowserDriverCreateOptions[] } {
  const created: BrowserDriverCreateOptions[] = [];
  return {
    created,
    async create(createOptions: BrowserDriverCreateOptions): Promise<BrowserDriver> {
      created.push(createOptions);
      return new FakePage(options.mobileOverflow ?? true);
    },
  };
}

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })),
  );
});

async function tempProject(withDist = true): Promise<{ root: string; workspace: string }> {
  const root = await mkdtemp(join(tmpdir(), "jin-frontend-verify-root-"));
  const workspace = await mkdtemp(join(tmpdir(), "jin-frontend-verify-ws-"));
  tempDirs.push(root, workspace);
  if (withDist) {
    await mkdir(join(workspace, "dist"), { recursive: true });
    await writeFile(join(workspace, "dist", "index.html"), "<html><body>Hello</body></html>");
    await writeFile(join(workspace, "dist", "app.js"), "console.log('hi');\n".repeat(50));
  }
  return { root, workspace };
}

async function writeConfig(root: string, config: unknown): Promise<void> {
  await mkdir(join(root, ".jin"), { recursive: true });
  await writeFile(join(root, ".jin", "frontend-verify.json"), JSON.stringify(config));
}

describe("runFrontendVerify orchestration (fake driver)", () => {
  it(
    "runs a plan browser assertion at desktop+mobile, merges DOM subset, writes artifacts",
    { timeout: 30_000 },
    async () => {
      const { root, workspace } = await tempProject();
      const artifactDir = join(root, ".jin", "cache", "frontend-verify", "run1");
      const checks = await runFrontendVerify({
        projectRoot: root,
        workspaceRoot: workspace,
        changedPaths: ["src/App.tsx"],
        browserAssertions: [
          {
            kind: "browser",
            route: "/",
            steps: [{ action: "expect-text", text: "Hello Jin" }],
          },
        ],
        artifactDir,
        driverFactory: fakeFactory(),
      });
      const browser = checks.filter((check) => check.name.startsWith("browser:"));
      expect(browser).toHaveLength(2);
      expect(browser[0]?.status).toBe("pass");
      expect(browser[0]?.name).toContain("1440x900");
      // Mobile overflow from the DOM snapshot fails only the mobile run.
      expect(browser[1]?.status).toBe("fail");
      expect(browser[1]?.detail).toContain("horizontal-overflow");
      expect(browser[1]?.detail).toContain("responsive/a11y subset @mobile");
      expect(browser[0]?.detail).toContain("vision input assembled");
      expect(browser[0]?.detail).toContain("no vision model judged it");
      const artifacts = browser[0]?.artifacts ?? [];
      expect(artifacts.map((artifact) => artifact.kind)).toContain("screenshot");
      expect(artifacts.map((artifact) => artifact.kind)).toContain("dom-snapshot");
      for (const artifact of artifacts) expect(existsSync(artifact.path)).toBe(true);
    },
  );

  it(
    "skips explicitly with no build output and no assertions; fails when assertions cannot run",
    { timeout: 30_000 },
    async () => {
      const { root, workspace } = await tempProject(false);
      const runtimeOnly = await runFrontendVerify({
        projectRoot: root,
        workspaceRoot: workspace,
        changedPaths: ["src/App.tsx"],
        driverFactory: fakeFactory(),
      });
      expect(runtimeOnly).toHaveLength(1);
      expect(runtimeOnly[0]?.status).toBe("skip");
      expect(runtimeOnly[0]?.detail).toContain("NOT run");
      expect(runtimeOnly[0]?.detail).toContain("frontend-evidence gate still applies");

      const withAssertion = await runFrontendVerify({
        projectRoot: root,
        workspaceRoot: workspace,
        changedPaths: ["src/App.tsx"],
        browserAssertions: [{ kind: "browser", route: "/" }],
        driverFactory: fakeFactory(),
      });
      expect(withAssertion[0]?.status).toBe("fail");
      expect(withAssertion[0]?.detail).toContain("could not run");
    },
  );

  it("fails on an invalid config instead of guessing", { timeout: 30_000 }, async () => {
    const { root, workspace } = await tempProject();
    await writeConfig(root, { routes: "nope" });
    const checks = await runFrontendVerify({
      projectRoot: root,
      workspaceRoot: workspace,
      changedPaths: ["src/App.tsx"],
      driverFactory: fakeFactory(),
    });
    expect(checks).toHaveLength(1);
    expect(checks[0]?.name).toBe("frontend verify config");
    expect(checks[0]?.status).toBe("fail");
  });

  it(
    "runs config routes at both viewports and enforces bundle budgets",
    { timeout: 30_000 },
    async () => {
      const { root, workspace } = await tempProject();
      await writeConfig(root, {
        version: 1,
        routes: [{ path: "/settings", expectText: ["Hello Jin"] }],
        bundleBudgets: { totalBytes: 10 },
      });
      const checks = await runFrontendVerify({
        projectRoot: root,
        workspaceRoot: workspace,
        changedPaths: ["src/Settings.tsx"],
        artifactDir: join(root, "artifacts"),
        driverFactory: fakeFactory(),
      });
      const browser = checks.filter((check) => check.name.startsWith("browser:"));
      expect(browser.map((check) => check.name)).toEqual([
        "browser: /settings @desktop",
        "browser: /settings @mobile",
      ]);
      const bundle = checks.find((check) => check.name === "bundle-budget");
      expect(bundle?.status).toBe("fail");
      expect(bundle?.detail).toContain("over budget");
    },
  );

  it(
    "runs mockSeed + startCommand with env-profile secrets scrubbed and auth passed to the driver",
    { timeout: 30_000 },
    async () => {
      const { root, workspace } = await tempProject(false);
      await writeFile(
        join(workspace, "seed.mjs"),
        "console.log('seeded with', process.env.MY_API_TOKEN);\n",
      );
      await writeFile(
        join(workspace, "server.mjs"),
        [
          "import { createServer } from 'node:http';",
          "createServer((req, res) => { res.writeHead(200, {'content-type':'text/html'}); res.end('<html><body>Hello</body></html>'); })",
          "  .listen(Number(process.env.PORT), '127.0.0.1');",
        ].join("\n"),
      );
      await writeConfig(root, {
        version: 1,
        routes: ["/"],
        startCommand: "node server.mjs",
        mockSeedCommand: "node seed.mjs",
        envProfiles: { test: { env: { MY_API_TOKEN: "${ENV:MY_API_TOKEN}" } } },
        defaultEnvProfile: "test",
        auth: { mode: "cookie-env", envVar: "JIN_VERIFY_COOKIE" },
      });
      const factory = fakeFactory();
      const checks = await runFrontendVerify({
        projectRoot: root,
        workspaceRoot: workspace,
        changedPaths: ["src/App.tsx"],
        artifactDir: join(root, "artifacts"),
        driverFactory: factory,
        env: { MY_API_TOKEN: "super-secret-token-value", JIN_VERIFY_COOKIE: "session=abc123" },
        startTimeoutMs: 15_000,
        sandbox: true,
      });
      const seed = checks.find((check) => check.name === "frontend mock seed");
      expect(seed?.status).toBe("pass");
      expect(seed?.detail).not.toContain("super-secret-token-value");
      expect(seed?.detail).toContain("[redacted]");
      const start = checks.find((check) => check.name === "frontend start command");
      expect(start?.status).toBe("pass");
      // Sandbox keeps filesystem/read isolation for startCommand; only
      // network is allowed (loopback), and the levels are reported.
      expect(start?.detail).toContain("filesystem=");
      expect(start?.detail).not.toContain("isolation dropped");
      const browser = checks.filter((check) => check.name.startsWith("browser:"));
      expect(browser).toHaveLength(2);
      expect(factory.created[0]?.auth).toEqual({
        mode: "cookie-env",
        material: "session=abc123",
      });
      for (const check of checks) {
        expect(check.detail).not.toContain("session=abc123");
        expect(check.detail).not.toContain("super-secret-token-value");
      }
    },
  );

  it("fails by name when a referenced env var is unset", { timeout: 30_000 }, async () => {
    const { root, workspace } = await tempProject();
    await writeConfig(root, {
      version: 1,
      routes: ["/"],
      auth: { mode: "header-env", envVar: "JIN_VERIFY_AUTH" },
    });
    const checks = await runFrontendVerify({
      projectRoot: root,
      workspaceRoot: workspace,
      changedPaths: ["src/App.tsx"],
      driverFactory: fakeFactory(),
      env: {},
    });
    expect(checks[checks.length - 1]?.name).toBe("frontend verify auth");
    expect(checks[checks.length - 1]?.status).toBe("fail");
    expect(checks[checks.length - 1]?.detail).toContain("JIN_VERIFY_AUTH");
  });
});

describe("vision judge + pixel baseline wiring", () => {
  it(
    "judges screenshots and records then compares pixel baselines",
    { timeout: 30_000 },
    async () => {
      const { root, workspace } = await tempProject();
      await writeConfig(root, {
        version: 1,
        routes: ["/"],
        pixelDiff: { mode: "warn", threshold: 0.01, baselineDir: "baselines" },
      });
      const artifactDir = join(root, "artifacts");
      const judged: string[] = [];
      // FakePage screenshot is fixed bytes; decoder maps any bytes to 1x1.
      const decodePng = () => ({ width: 1, height: 1, data: new Uint8Array([0, 0, 0, 255]) });
      const run = (update: boolean) =>
        runFrontendVerify({
          projectRoot: root,
          workspaceRoot: workspace,
          changedPaths: ["src/App.tsx"],
          artifactDir,
          driverFactory: fakeFactory({ mobileOverflow: false }),
          visionJudge: async (request) => {
            judged.push(request.item.id);
            expect(request.imageDataUrl.startsWith("data:image/png;base64,")).toBe(true);
            return '{"pass": true, "issues": []}';
          },
          pixelBaseline: { update, decodePng, environment: "test-env" },
        });

      const missing = await run(false);
      expect(missing.filter((c) => c.name.startsWith("visual:"))).toHaveLength(2);
      expect(missing.filter((c) => c.name.startsWith("visual:"))[0]?.status).toBe("pass");
      expect(missing.filter((c) => c.name.startsWith("pixel:"))[0]?.status).toBe("skip");
      expect(missing.find((c) => c.name.startsWith("browser:"))?.detail).toContain(
        "attached to the vision judge",
      );

      const updated = await run(true);
      expect(updated.filter((c) => c.name.startsWith("pixel:"))[0]?.detail).toContain(
        "baseline updated",
      );
      expect(existsSync(join(root, "baselines", "manifest.json"))).toBe(true);

      const compared = await run(false);
      const pixel = compared.filter((c) => c.name.startsWith("pixel:"));
      expect(pixel).toHaveLength(2);
      expect(pixel[0]?.status).toBe("pass");
      expect(judged.length).toBe(6);
    },
  );
});

describe("route coverage + pixel blessing guards", () => {
  it(
    "config route mobile run and expectText are not swallowed by a desktop assertion",
    { timeout: 30_000 },
    async () => {
      const { root, workspace } = await tempProject();
      await writeConfig(root, {
        version: 1,
        routes: [{ path: "/settings", expectText: ["Hello Jin"] }],
      });
      const checks = await runFrontendVerify({
        projectRoot: root,
        workspaceRoot: workspace,
        changedPaths: ["src/Settings.tsx"],
        browserAssertions: [
          {
            kind: "browser",
            route: "/settings",
            name: "settings desktop",
            viewport: { width: 1440, height: 900 },
          },
        ],
        artifactDir: join(root, "artifacts"),
        driverFactory: fakeFactory({ mobileOverflow: false }),
      });
      const browser = checks.filter((check) => check.name.startsWith("browser:"));
      // Desktop assertion (with merged expectText) + config mobile run.
      expect(browser).toHaveLength(2);
      expect(browser.map((check) => check.name).join("\n")).toContain("@mobile");
      expect(browser.every((check) => check.status === "pass")).toBe(true);
    },
  );

  it("pixel update writes nothing when any browser check fails", { timeout: 30_000 }, async () => {
    const { root, workspace } = await tempProject();
    await writeConfig(root, {
      version: 1,
      routes: ["/"],
      pixelDiff: { mode: "warn", threshold: 0.01, baselineDir: "baselines" },
    });
    const checks = await runFrontendVerify({
      projectRoot: root,
      workspaceRoot: workspace,
      changedPaths: ["src/App.tsx"],
      artifactDir: join(root, "artifacts"),
      // Default FakePage fails mobile (overflow): no blessing.
      driverFactory: fakeFactory(),
      pixelBaseline: {
        update: true,
        decodePng: () => ({ width: 1, height: 1, data: new Uint8Array([0, 0, 0, 255]) }),
        environment: "test-env",
      },
    });
    const pixel = checks.filter((check) => check.name.startsWith("pixel:"));
    expect(pixel.length).toBeGreaterThan(0);
    expect(pixel.every((check) => check.status === "fail")).toBe(true);
    expect(pixel[0]?.detail).toContain("NOT updated");
    expect(existsSync(join(root, "baselines", "manifest.json"))).toBe(false);
  });
});

describe("findBuildOutput", () => {
  it(
    "finds monorepo package output next to a changed file and rejects escaping bundleDir",
    { timeout: 30_000 },
    async () => {
      const { workspace } = await tempProject(false);
      await mkdir(join(workspace, "packages", "web", "dist"), { recursive: true });
      await writeFile(join(workspace, "packages", "web", "dist", "index.html"), "<html></html>");
      const found = findBuildOutput({
        workspaceRoot: workspace,
        changedPaths: ["packages/web/src/App.tsx"],
      });
      expect(found.dir).toBe(join(workspace, "packages", "web", "dist"));
      const escaping = findBuildOutput({
        workspaceRoot: workspace,
        changedPaths: [],
        bundleDir: "../outside",
      });
      expect(escaping.dir).toBeNull();
      expect(escaping.error).toContain("escapes");
    },
  );
  it("prefers the changed package output over a stale root dist", { timeout: 30_000 }, async () => {
    const { workspace } = await tempProject(false);
    await mkdir(join(workspace, "dist"), { recursive: true });
    await writeFile(join(workspace, "dist", "index.html"), "<html>stale root</html>");
    await mkdir(join(workspace, "packages", "web", "dist"), { recursive: true });
    await writeFile(
      join(workspace, "packages", "web", "dist", "index.html"),
      "<html>fresh package</html>",
    );
    const found = findBuildOutput({
      workspaceRoot: workspace,
      changedPaths: ["packages/web/src/App.tsx"],
    });
    expect(found.dir).toBe(join(workspace, "packages", "web", "dist"));
  });
});

describe("pixel blessing blockers + vision skip (H9/L4)", () => {
  const decodePng = () => ({ width: 1, height: 1, data: new Uint8Array([0, 0, 0, 255]) });
  it(
    "bundle-budget failure blocks baseline update; no-judge visual is explicit skip",
    { timeout: 30_000 },
    async () => {
      const { root, workspace } = await tempProject();
      await writeConfig(root, {
        version: 1,
        routes: ["/"],
        pixelDiff: { mode: "warn", threshold: 0.01, baselineDir: "baselines" },
        bundleBudgets: { totalBytes: 10 },
      });
      const checks = await runFrontendVerify({
        projectRoot: root,
        workspaceRoot: workspace,
        changedPaths: ["src/App.tsx"],
        artifactDir: join(root, "artifacts"),
        driverFactory: fakeFactory({ mobileOverflow: false }),
        pixelBaseline: { update: true, decodePng, environment: "test-env" },
      });
      const pixel = checks.filter((c) => c.name.startsWith("pixel:"));
      expect(pixel.length).toBeGreaterThan(0);
      expect(pixel.every((c) => c.status === "fail")).toBe(true);
      expect(pixel[0]?.detail).toContain("bundle-budget");
      expect(existsSync(join(root, "baselines", "manifest.json"))).toBe(false);
      const visual = checks.filter((c) => c.name.startsWith("visual:"));
      expect(visual.length).toBeGreaterThan(0);
      expect(visual.every((c) => c.status === "skip")).toBe(true);
      expect(visual[0]?.detail).toContain("does not count as a visual pass");
    },
  );

  it("failed same-batch project check blocks baseline update", { timeout: 30_000 }, async () => {
    const { root, workspace } = await tempProject();
    await writeConfig(root, {
      version: 1,
      routes: ["/"],
      pixelDiff: { mode: "warn", threshold: 0.01, baselineDir: "baselines" },
    });
    const checks = await runFrontendVerify({
      projectRoot: root,
      workspaceRoot: workspace,
      changedPaths: ["src/App.tsx"],
      artifactDir: join(root, "artifacts"),
      driverFactory: fakeFactory({ mobileOverflow: false }),
      pixelBaseline: { update: true, decodePng, environment: "test-env" },
      projectChecks: [{ name: "test", status: "fail", detail: "1 failing" }],
    });
    const pixel = checks.filter((c) => c.name.startsWith("pixel:"));
    expect(pixel.every((c) => c.status === "fail")).toBe(true);
    expect(pixel[0]?.detail).toContain("project check test fail");
    expect(existsSync(join(root, "baselines", "manifest.json"))).toBe(false);
  });
});
