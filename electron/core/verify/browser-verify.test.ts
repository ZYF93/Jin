import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  BrowserUnavailableError,
  buildClickScript,
  buildDomSnapshotScript,
  buildFillScript,
  buildSnapshotScript,
  runBrowserVerify,
  sanitizeDomSnapshot,
  serveStaticDirectory,
  type BrowserActionResult,
  type BrowserConsoleEntry,
  type BrowserDriver,
  type BrowserDriverFactory,
  type BrowserNetworkFailure,
  type BrowserPageError,
  type BrowserPageSnapshot,
} from "./browser-verify";

/**
 * Fake page implementing the driver interface: the core's classification,
 * step polling, and artifact writing are exercised without Electron. The
 * Electron adapter itself is NOT covered here (no display/Electron in the
 * test process) — the default-factory test below pins that this environment
 * reports an explicit skip instead of a fake pass.
 */
class FakePage implements BrowserDriver {
  url = "about:blank";
  text = "Hello Jin dashboard";
  visibleElementCount = 5;
  elements = new Map<string, { text?: string; onClick?: () => void }>();
  filled = new Map<string, string>();
  clicked: string[] = [];
  closed = false;
  failNavigate: string | null = null;
  failScreenshot = false;
  onNavigate: ((page: FakePage) => void) | null = null;
  private consoleListeners: Array<(entry: BrowserConsoleEntry) => void> = [];
  private pageErrorListeners: Array<(error: BrowserPageError) => void> = [];
  private networkListeners: Array<(failure: BrowserNetworkFailure) => void> = [];

  emitConsole(entry: BrowserConsoleEntry): void {
    for (const listener of this.consoleListeners) listener(entry);
  }
  emitPageError(error: BrowserPageError): void {
    for (const listener of this.pageErrorListeners) listener(error);
  }
  emitNetwork(failure: BrowserNetworkFailure): void {
    for (const listener of this.networkListeners) listener(failure);
  }

  async navigate(url: string): Promise<void> {
    if (this.failNavigate) throw new Error(this.failNavigate);
    this.url = url;
    this.onNavigate?.(this);
  }
  async setViewport(): Promise<void> {}
  async click(selector: string): Promise<BrowserActionResult> {
    if (selector.includes("[")) {
      return { ok: false, errorKind: "invalid-selector", error: "not a valid selector" };
    }
    const element = this.elements.get(selector);
    if (!element) return { ok: false, errorKind: "not-found", error: "element not found" };
    this.clicked.push(selector);
    element.onClick?.();
    return { ok: true };
  }
  async fill(selector: string, value: string): Promise<BrowserActionResult> {
    if (!this.elements.has(selector)) {
      return { ok: false, errorKind: "not-found", error: "element not found" };
    }
    this.filled.set(selector, value);
    return { ok: true };
  }
  async pageText(selector?: string): Promise<string | null> {
    if (selector === undefined) return this.text;
    return this.elements.get(selector)?.text ?? null;
  }
  async snapshot(): Promise<BrowserPageSnapshot> {
    return {
      url: this.url,
      title: "Fake",
      bodyText: this.text,
      elementCount: 12,
      visibleElementCount: this.visibleElementCount,
    };
  }
  async screenshot(): Promise<Uint8Array> {
    if (this.failScreenshot) throw new Error("capture failed");
    return new Uint8Array([137, 80, 78, 71, 1, 2, 3]);
  }
  currentUrl(): string {
    return this.url;
  }
  onConsole(listener: (entry: BrowserConsoleEntry) => void): void {
    this.consoleListeners.push(listener);
  }
  onPageError(listener: (error: BrowserPageError) => void): void {
    this.pageErrorListeners.push(listener);
  }
  onNetworkFailure(listener: (failure: BrowserNetworkFailure) => void): void {
    this.networkListeners.push(listener);
  }
  close(): void {
    this.closed = true;
  }
}

function factoryFor(page: FakePage): BrowserDriverFactory & { created: number } {
  const factory = {
    created: 0,
    async create(): Promise<BrowserDriver> {
      factory.created += 1;
      return page;
    },
  };
  return factory;
}

const BASE = "http://127.0.0.1:5173";
const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })),
  );
});
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "jin-browser-verify-"));
  tempDirs.push(dir);
  return dir;
}

describe("runBrowserVerify core (fake driver)", () => {
  it("passes a clean page and persists screenshot/console/DOM artifacts with hashes", async () => {
    const page = new FakePage();
    const artifactDir = await tempDir();
    const [check] = await runBrowserVerify({
      baseUrl: BASE,
      artifactDir,
      settleMs: 0,
      driverFactory: factoryFor(page),
    });
    expect(check?.status).toBe("pass");
    expect(check?.detail).toContain("DOM is non-empty");
    expect(page.closed).toBe(true);
    const kinds = (check?.artifacts ?? []).map((artifact) => artifact.kind).sort();
    expect(kinds).toEqual(["console-log", "dom-snapshot", "screenshot"]);
    for (const artifact of check?.artifacts ?? []) {
      const bytes = await readFile(artifact.path);
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(artifact.hash);
      expect(check?.detail).toContain(artifact.path);
    }
    const consoleLog = JSON.parse(
      await readFile(
        (check?.artifacts ?? []).find((artifact) => artifact.kind === "console-log")?.path ?? "",
        "utf8",
      ),
    ) as { route: string };
    expect(consoleLog.route).toBe("/");
  });

  it("fails on console error, page error, and same-origin network failure", async () => {
    const page = new FakePage();
    page.onNavigate = (p) => {
      p.emitConsole({ level: "error", message: "boom in render", source: "app.js", line: 7 });
      p.emitConsole({ level: "warning", message: "deprecated prop" });
      p.emitPageError({ message: "Cannot read properties of undefined" });
      p.emitNetwork({ url: `${BASE}/api/items`, method: "GET", status: 500 });
    };
    const [check] = await runBrowserVerify({
      baseUrl: BASE,
      settleMs: 0,
      driverFactory: factoryFor(page),
    });
    expect(check?.status).toBe("fail");
    expect(check?.detail).toContain("console error: boom in render");
    expect(check?.detail).toContain("uncaught page error: Cannot read properties");
    expect(check?.detail).toContain(
      "failed network request: GET http://127.0.0.1:5173/api/items HTTP 500",
    );
    expect(check?.detail).toContain("console warning: deprecated prop");
    expect(check?.detail).toContain("No artifactDir given");
  });

  it("treats favicon and cross-origin failures as warnings unless opted in", async () => {
    const page = new FakePage();
    page.onNavigate = (p) => {
      p.emitNetwork({ url: `${BASE}/favicon.ico`, status: 404 });
      p.emitNetwork({ url: "https://fonts.example.com/x.css", error: "net::ERR_FAILED" });
    };
    const [relaxed] = await runBrowserVerify({
      baseUrl: BASE,
      settleMs: 0,
      driverFactory: factoryFor(page),
    });
    expect(relaxed?.status).toBe("pass");
    expect(relaxed?.detail).toContain("favicon, ignored");
    expect(relaxed?.detail).toContain("cross-origin");

    const strictPage = new FakePage();
    strictPage.onNavigate = page.onNavigate;
    const [strict] = await runBrowserVerify({
      baseUrl: BASE,
      settleMs: 0,
      failOnExternalNetwork: true,
      driverFactory: factoryFor(strictPage),
    });
    expect(strict?.status).toBe("fail");
  });

  it("fails a blank DOM and a failed navigation", async () => {
    const blank = new FakePage();
    blank.text = "   ";
    blank.visibleElementCount = 0;
    const [blankCheck] = await runBrowserVerify({
      baseUrl: BASE,
      settleMs: 0,
      driverFactory: factoryFor(blank),
    });
    expect(blankCheck?.status).toBe("fail");
    expect(blankCheck?.detail).toContain("DOM is empty/blank");

    const dead = new FakePage();
    dead.failNavigate = "net::ERR_CONNECTION_REFUSED";
    const [deadCheck] = await runBrowserVerify({
      baseUrl: BASE,
      settleMs: 0,
      driverFactory: factoryFor(dead),
    });
    expect(deadCheck?.status).toBe("fail");
    expect(deadCheck?.detail).toContain("navigation to / failed");
  });

  it("evaluates click/fill/expect-text/expect-url steps", async () => {
    const page = new FakePage();
    page.elements.set("#name", {});
    page.elements.set("#save", {
      onClick: () => {
        page.text = "Saved successfully";
        page.url = `${BASE}/settings?done=1`;
      },
    });
    const [check] = await runBrowserVerify({
      baseUrl: BASE,
      settleMs: 0,
      timeoutMs: 1_000,
      driverFactory: factoryFor(page),
      assertions: [
        {
          kind: "browser",
          route: "/settings",
          steps: [
            { action: "fill", selector: "#name", value: "jin" },
            { action: "click", selector: "#save" },
            { action: "expect-text", text: "Saved" },
            { action: "expect-url", url: "/settings?done=1" },
          ],
        },
      ],
    });
    expect(check?.status).toBe("pass");
    expect(page.filled.get("#name")).toBe("jin");
    expect(page.clicked).toEqual(["#save"]);
    expect(check?.detail).toContain("ok click #save");
  });

  it("fails a step expectation with the actual text, and invalid selectors fast", async () => {
    const page = new FakePage();
    const [check] = await runBrowserVerify({
      baseUrl: BASE,
      settleMs: 0,
      timeoutMs: 1_000,
      driverFactory: factoryFor(page),
      assertions: [
        { kind: "browser", route: "/", steps: [{ action: "expect-text", text: "Missing" }] },
      ],
    });
    expect(check?.status).toBe("fail");
    expect(check?.detail).toContain("expected text “Missing”");
    expect(check?.detail).toContain("actual text starts");

    const [invalid] = await runBrowserVerify({
      baseUrl: BASE,
      settleMs: 0,
      timeoutMs: 1_000,
      driverFactory: factoryFor(new FakePage()),
      assertions: [{ kind: "browser", route: "/", steps: [{ action: "click", selector: "div[" }] }],
    });
    expect(invalid?.status).toBe("fail");
    expect(invalid?.detail).toContain("not a valid selector");
  });

  it("driver throw during a step is a step failure, not a crashed run", async () => {
    const page = new FakePage();
    page.click = async () => {
      throw new Error("Execution context was destroyed");
    };
    const [check] = await runBrowserVerify({
      baseUrl: BASE,
      settleMs: 0,
      timeoutMs: 1_000,
      driverFactory: factoryFor(page),
      assertions: [
        { kind: "browser", route: "/", steps: [{ action: "click", selector: "#save" }] },
      ],
    });
    expect(check?.status).toBe("fail");
    expect(check?.detail).toContain("Execution context was destroyed");
  });

  it("skips explicitly (never passes) when the browser is unavailable", async () => {
    let created = 0;
    const factory: BrowserDriverFactory = {
      async create(): Promise<BrowserDriver> {
        created += 1;
        throw new BrowserUnavailableError("no display");
      },
    };
    const checks = await runBrowserVerify({
      baseUrl: BASE,
      settleMs: 0,
      driverFactory: factory,
      assertions: [
        { kind: "browser", route: "/" },
        { kind: "browser", route: "/settings" },
      ],
    });
    expect(checks.map((check) => check.status)).toEqual(["skip", "skip"]);
    expect(checks[0]?.detail).toContain("Browser verification NOT run");
    expect(checks[0]?.detail).toContain("not evidence the frontend works");
    expect(created).toBe(1); // short-circuits instead of retrying per assertion
  });

  it("default Electron factory skips in this headless test process", async () => {
    // Vitest runs in plain Node: process.versions.electron is absent, so the
    // adapter must report unavailable rather than fake a pass. (In the real
    // Electron main process this path creates a hidden BrowserWindow; that
    // is not exercised by this suite.)
    expect(process.versions.electron).toBeUndefined();
    const [check] = await runBrowserVerify({ baseUrl: BASE, settleMs: 0 });
    expect(check?.status).toBe("skip");
    expect(check?.detail).toContain("NOT run");
  });

  it("refuses external baseUrl and external assertion routes before navigating", async () => {
    const page = new FakePage();
    const factory = factoryFor(page);
    const [external] = await runBrowserVerify({
      baseUrl: "https://example.com",
      settleMs: 0,
      driverFactory: factory,
    });
    expect(external?.status).toBe("fail");
    expect(external?.detail).toContain("loopback");
    expect(factory.created).toBe(0);

    const [badRoute] = await runBrowserVerify({
      baseUrl: BASE,
      settleMs: 0,
      driverFactory: factory,
      assertions: [{ kind: "browser", route: "//evil.example/" }],
    });
    expect(badRoute?.status).toBe("fail");
    expect(badRoute?.detail).toContain("rejected before navigating");
    expect(factory.created).toBe(0);
  });

  it("screenshot failure is a warning, other artifacts still land", async () => {
    const page = new FakePage();
    page.failScreenshot = true;
    const artifactDir = await tempDir();
    const [check] = await runBrowserVerify({
      baseUrl: BASE,
      artifactDir,
      settleMs: 0,
      driverFactory: factoryFor(page),
    });
    expect(check?.status).toBe("pass");
    expect(check?.detail).toContain("screenshot capture failed");
    expect((check?.artifacts ?? []).map((artifact) => artifact.kind)).not.toContain("screenshot");
    expect((check?.artifacts ?? []).length).toBeGreaterThan(0);
  });
});

describe("runBrowserVerify hung driver / Stop", () => {
  const hang = (): Promise<never> => new Promise<never>(() => undefined);

  it("Stop interrupts a hung navigation and still closes the driver", async () => {
    const page = new FakePage();
    page.navigate = hang;
    const controller = new AbortController();
    const pending = runBrowserVerify({
      baseUrl: BASE,
      settleMs: 0,
      timeoutMs: 60_000,
      signal: controller.signal,
      driverFactory: factoryFor(page),
    });
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(page.closed).toBe(true);
  });

  it("a hung step call fails at the step deadline instead of hanging", async () => {
    const page = new FakePage();
    page.elements.set("#go", { text: "Go" });
    page.click = hang;
    const started = Date.now();
    const [check] = await runBrowserVerify({
      baseUrl: BASE,
      settleMs: 0,
      timeoutMs: 1_000,
      driverFactory: factoryFor(page),
      assertions: [{ kind: "browser", route: "/", steps: [{ action: "click", selector: "#go" }] }],
    });
    expect(check?.status).toBe("fail");
    expect(check?.detail).toContain("timed out");
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(page.closed).toBe(true);
  });

  it("Stop interrupts a hung driver start; the late driver is closed", async () => {
    const page = new FakePage();
    let resolveCreate: ((driver: BrowserDriver) => void) | undefined;
    const factory: BrowserDriverFactory = {
      create: () =>
        new Promise<BrowserDriver>((resolve) => {
          resolveCreate = resolve;
        }),
    };
    const controller = new AbortController();
    const pending = runBrowserVerify({
      baseUrl: BASE,
      settleMs: 0,
      signal: controller.signal,
      driverFactory: factory,
    });
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    resolveCreate?.(page);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(page.closed).toBe(true);
  });

  it("a hung close is bounded and does not mask the result", async () => {
    const page = new FakePage();
    page.close = hang as () => void;
    const started = Date.now();
    const [check] = await runBrowserVerify({
      baseUrl: BASE,
      settleMs: 0,
      driverFactory: factoryFor(page),
    });
    expect(check?.status).toBe("pass");
    expect(Date.now() - started).toBeLessThan(4_000);
  }, 10_000);
});

describe("adapter script builders encode assertion data", () => {
  it("JSON-encodes selectors and fill values instead of interpolating raw", () => {
    const selector = 'a[href="x"]; evil();//';
    const click = buildClickScript(selector);
    expect(click).toContain(JSON.stringify(selector));
    expect(click).not.toContain(`querySelector("${selector}")`);
    const value = '"; fetch("https://evil.example");//';
    const fill = buildFillScript("#name", value);
    expect(fill).toContain(JSON.stringify(value));
    expect(fill).not.toContain(`= "${value}"`);
  });
});

describe("serveStaticDirectory", () => {
  it("serves files, SPA-falls-back extensionless routes, refuses escapes", async () => {
    const dir = await tempDir();
    await writeFile(join(dir, "index.html"), "<h1>app</h1>");
    await writeFile(join(dir, "app.js"), "console.log(1)");
    const server = await serveStaticDirectory(dir);
    try {
      expect(server.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const index = await fetch(`${server.baseUrl}/`);
      expect(index.status).toBe(200);
      expect(await index.text()).toContain("<h1>app</h1>");
      const spa = await fetch(`${server.baseUrl}/settings/profile`);
      expect(spa.status).toBe(200);
      expect(await spa.text()).toContain("<h1>app</h1>");
      const missing = await fetch(`${server.baseUrl}/missing.js`);
      expect(missing.status).toBe(404);
      const rawStatus = (path: string): Promise<number> =>
        new Promise<number>((resolveStatus, rejectStatus) => {
          const req = httpRequest(`${server.baseUrl}${path}`, (res) => {
            res.resume();
            resolveStatus(res.statusCode ?? 0);
          });
          req.on("error", rejectStatus);
          req.end();
        });
      // Encoded slash: decodes to /../secret.txt after URL parsing.
      expect(await rawStatus("/%2e%2e%2fsecret.txt")).toBe(403);
      // Link inside root pointing outside it. A directory junction
      // works unprivileged on Windows (file symlinks need privilege)
      // and as a plain symlink elsewhere; the target must exist on
      // every platform (/etc/hostname does not exist on macOS).
      const { symlink } = await import("node:fs/promises");
      const outside = await mkdtemp(join(tmpdir(), "jin-outside-"));
      await writeFile(join(outside, "secret.txt"), "secret");
      await symlink(outside, join(dir, "escape"), "junction");
      expect(await rawStatus("/escape/secret.txt")).toBe(403);
      // Dangling symlink: refused, not a 404 fall-through.
      const dangling = await symlink(join(outside, "missing.txt"), join(dir, "dangling.txt"))
        .then(() => true)
        .catch(() => false);
      if (dangling) expect(await rawStatus("/dangling.txt")).toBe(403);
    } finally {
      await server.close();
    }
  });
});

describe("DOM truncation markers (A batch)", () => {
  it("sanitize preserves collector truncated/total and infers cap overflow", () => {
    const base = {
      url: "http://127.0.0.1/",
      viewport: { name: "desktop", width: 1440, height: 900 },
      nodes: [{ tag: "div", selector: "div.a" }],
      truncated: true,
      totalNodeCount: 5000,
    };
    const snap = sanitizeDomSnapshot(base);
    expect(snap?.truncated).toBe(true);
    expect(snap?.totalNodeCount).toBe(5000);

    const overflow = sanitizeDomSnapshot({
      ...base,
      truncated: undefined,
      totalNodeCount: undefined,
      nodes: Array.from({ length: 3001 }, (_, i) => ({ tag: "div", selector: `div.n${i}` })),
    });
    expect(overflow?.nodes).toHaveLength(3000);
    expect(overflow?.truncated).toBe(true);

    const complete = sanitizeDomSnapshot({ ...base, truncated: false, totalNodeCount: 1 });
    expect(complete?.truncated).toBe(false);
  });

  it("collector scripts report truncation explicitly", () => {
    expect(buildDomSnapshotScript("desktop")).toContain("truncated: all.length > limit");
    expect(buildDomSnapshotScript("desktop")).toContain("totalNodeCount: all.length");
    expect(buildSnapshotScript()).toContain("bodyTextTruncated");
    expect(buildSnapshotScript()).toContain("visibleCountTruncated");
  });
});

describe("evidence cap + truncated DOM (M2)", () => {
  it("console error after 100 info entries is retained and fails the check", async () => {
    const page = new FakePage();
    page.onNavigate = (p) => {
      for (let i = 0; i < 150; i++) p.emitConsole({ level: "info", message: `info ${i}` });
      p.emitConsole({ level: "error", message: "late boom" });
    };
    const [check] = await runBrowserVerify({
      baseUrl: BASE,
      settleMs: 0,
      driverFactory: factoryFor(page),
    });
    expect(check?.status).toBe("fail");
    expect(check?.detail).toContain("console error: late boom");
  });

  it("truncated DOM snapshot is warn/skip, never pass", async () => {
    const page = new FakePage();
    const driver = page as FakePage & { domSnapshot?: unknown };
    driver.domSnapshot = async () => ({
      url: `${BASE}/`,
      viewport: { name: "desktop", width: 1280, height: 800 },
      nodes: [{ tag: "h1", selector: "h1", text: "Hi" }],
      truncated: true,
      totalNodeCount: 9999,
    });
    const [check] = await runBrowserVerify({
      baseUrl: BASE,
      settleMs: 0,
      driverFactory: factoryFor(page),
    });
    expect(check?.status).toBe("skip");
    expect(check?.detail).toContain("WARN (not a pass)");
    expect(check?.detail).toContain("truncated");
  });
});
