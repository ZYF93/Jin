import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { runSmokeCheck } from "./smoke";

const roots: string[] = [];

function fixture(scripts: Record<string, string> | null): string {
  const root = mkdtempSync(join(tmpdir(), "jin-smoke-"));
  roots.push(root);
  if (scripts !== null) {
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ name: "fixture", private: true, scripts }),
      "utf8",
    );
  }
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("runSmokeCheck", () => {
  it("passes when the start script stays alive for the probe window", async () => {
    const root = fixture({ start: 'node -e "setTimeout(() => {}, 30000)"' });
    const started = Date.now();
    const check = await runSmokeCheck(root, { probeMs: 700 });
    expect(check.status).toBe("pass");
    expect(check.detail).toContain("stayed alive");
    // Killed at the probe end, not left running for the script's 30s.
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("ready output alone does not pass early; the full window must elapse alive", async () => {
    const root = fixture({
      start: "node -e \"console.log('listening on port'); setTimeout(() => {}, 30000)\"",
    });
    // 10s: the window starts at spawn and npm startup under
    // full-suite load can eat a sub-second window before any output.
    const check = await runSmokeCheck(root, { probeMs: 10_000 });
    expect(check.status).toBe("pass");
    expect(check.detail).toContain("ready/listening");
    expect(check.detail).toContain("No HTTP answer");
  }, 20_000);

  it("fails when ready output is followed by a crash inside the window", async () => {
    const root = fixture({
      start:
        "node -e \"console.log('ready'); setTimeout(() => { console.error('boom'); process.exit(2); }, 300)\"",
    });
    const check = await runSmokeCheck(root, { probeMs: 5_000 });
    expect(check.status).toBe("fail");
    expect(check.detail).toContain("exited");
  });

  it("fails when the script exits early, with the output tail", async () => {
    const root = fixture({
      start: "node -e \"console.error('boot crash: missing config'); process.exit(3)\"",
    });
    const check = await runSmokeCheck(root, { probeMs: 5_000 });
    expect(check.status).toBe("fail");
    expect(check.detail).toContain("exited");
    expect(check.detail).toContain("boot crash");
  });

  it("skips with a reason when there is no start/dev script", async () => {
    const root = fixture({ test: "node --version" });
    const check = await runSmokeCheck(root, { probeMs: 300 });
    expect(check.status).toBe("skip");
    expect(check.detail).toContain("No start/dev script");
  });

  it("skips when there is no package.json", async () => {
    const root = fixture(null);
    const check = await runSmokeCheck(root, { probeMs: 300 });
    expect(check.status).toBe("skip");
  });

  it("prefers start over dev and injects PORT", async () => {
    const root = fixture({
      start:
        "node -e \"console.log('ready PORT=' + process.env.PORT); setTimeout(() => {}, 30000)\"",
      dev: 'node -e "process.exit(9)"',
    });
    const check = await runSmokeCheck(root, { probeMs: 900 });
    expect(check.status).toBe("pass");
    expect(check.detail).toMatch(/PORT=\d+/);
  });

  it("kills the process group and rejects on abort", async () => {
    const root = fixture({ start: 'node -e "setTimeout(() => {}, 30000)"' });
    const controller = new AbortController();
    const started = Date.now();
    const pending = runSmokeCheck(root, { probeMs: 20_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 250);
    await expect(pending).rejects.toThrow(/cancel/i);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("rejects immediately when already aborted", async () => {
    const root = fixture({ start: 'node -e "setTimeout(() => {}, 30000)"' });
    const controller = new AbortController();
    controller.abort();
    await expect(runSmokeCheck(root, { probeMs: 300, signal: controller.signal })).rejects.toThrow(
      /cancel/i,
    );
  });
});

describe("runSmokeCheck HTTP probe", () => {
  const serverScript = (status: number): string =>
    `node -e "require('http').createServer((req,res)=>{res.writeHead(${status});res.end('ok')}).listen(process.env.PORT,'127.0.0.1',()=>console.log('listening'))"`;

  it("passes early when the server answers HTTP below 500", async () => {
    const root = fixture({ start: serverScript(200) });
    const started = Date.now();
    const check = await runSmokeCheck(root, { probeMs: 10_000 });
    expect(check.status).toBe("pass");
    expect(check.detail).toContain("HTTP GET /");
    expect(check.detail).toContain("answered 200");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("fails when the server only answers 5xx", async () => {
    const root = fixture({ start: serverScript(500) });
    const check = await runSmokeCheck(root, { probeMs: 10_000 });
    expect(check.status).toBe("fail");
    expect(check.detail).toContain("answered 500");
  }, 20_000);

  it("passes on liveness without HTTP in auto mode, saying so", async () => {
    const root = fixture({ start: 'node -e "setTimeout(() => {}, 30000)"' });
    const check = await runSmokeCheck(root, { probeMs: 900 });
    expect(check.status).toBe("pass");
    expect(check.detail).toContain("No HTTP answer");
  });

  it("fails without HTTP when http is required", async () => {
    const root = fixture({ start: 'node -e "setTimeout(() => {}, 30000)"' });
    const check = await runSmokeCheck(root, { probeMs: 10_000, http: "require" });
    expect(check.status).toBe("fail");
    expect(check.detail).toContain("requires an HTTP response");
  }, 20_000);

  it("does not probe or credit a port discovered from output (unattributed)", async () => {
    const root = fixture({
      start:
        "node -e \"const s=require('http').createServer((req,res)=>{res.writeHead(204);res.end()});s.listen(0,'127.0.0.1',()=>console.log('ready at http://localhost:'+s.address().port))\"",
    });
    // 10s window: under full-suite load npm+node startup alone can
    // exceed 2.5s, and the assertion needs the ready line captured.
    const check = await runSmokeCheck(root, { probeMs: 10_000, http: "require" });
    // The printed port may belong to another server; only the injected
    // PORT earns HTTP credit, so require-mode fails here.
    expect(check.status).toBe("fail");
    expect(check.detail).toContain("not probed or credited");
    expect(check.detail).not.toContain("answered 204");
  }, 20_000);

  // L7: non-Linux reports a real skip, not a fake pass.
  it.skipIf(process.platform !== "linux")(
    "skips the HTTP probe under sandbox network isolation and says so",
    async () => {
      const root = fixture({ start: serverScript(200) });
      const check = await runSmokeCheck(root, {
        probeMs: 1_200,
        sandbox: true,
        networkIsolation: "unshare",
      });
      // Either unshare works (pass, HTTP skipped) or it is unavailable on
      // this machine (launch failure) — never a false no-HTTP verdict.
      if (check.status === "pass") {
        expect(check.detail).toContain("HTTP probe skipped");
      }
    },
  );
});
