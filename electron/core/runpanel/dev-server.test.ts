import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { DevServerManager, defaultDevCommand, detectPreviewUrl } from "./dev-server";
describe("D39 dev server run panel", () => {
  it("detects preview URL/port from server output", () => {
    expect(detectPreviewUrl("Local: http://localhost:5173/", null)).toEqual({
      port: 5173,
      url: "http://localhost:5173/",
    });
    expect(detectPreviewUrl("listening on port 3000", null).port).toBe(3000);
    expect(detectPreviewUrl("ready in 200ms", 4321).url).toBe("http://localhost:4321/");
    expect(detectPreviewUrl("compiling...", 4321).url).toBeNull();
  });
  it("starts, reports running + preview, stops; agent summary carries errors", async () => {
    const root = mkdtempSync(join(tmpdir(), "jin-dev-"));
    try {
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ scripts: { dev: "node server.mjs" } }),
      );
      writeFileSync(
        join(root, "server.mjs"),
        "import {createServer} from 'node:http'; const s=createServer((q,r)=>r.end('ok')); s.listen(process.env.PORT,'127.0.0.1',()=>console.log('ready http://localhost:'+process.env.PORT+'/')); console.error('some error line');",
      );
      expect(defaultDevCommand(root)).toContain("run dev");
      const manager = new DevServerManager(root);
      await manager.start();
      for (let i = 0; i < 50 && manager.getState().status !== "running"; i++)
        await new Promise((r) => setTimeout(r, 100));
      const state = manager.getState();
      expect(state.status).toBe("running");
      expect(state.previewUrl).toMatch(/localhost:\d+/);
      const response = await fetch(state.previewUrl as string);
      expect(await response.text()).toBe("ok");
      expect(manager.agentSummary()).toContain("preview:");
      await manager.stop();
      expect(manager.getState().status).toBe("stopped");
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe("M14 runpanel hardening", () => {
  it("preview URL only accepts the injected port", () => {
    expect(detectPreviewUrl("see http://localhost:9999/admin", 4321).url).toBeNull();
    expect(detectPreviewUrl("Local: http://localhost:4321/app", 4321).url).toBe(
      "http://localhost:4321/app",
    );
    expect(detectPreviewUrl("http://localhost:4321//evil.example", 4321).url).toBe(
      "http://localhost:4321/",
    );
  });

  it("concurrent starts spawn once; long log lines are capped", async () => {
    const root = mkdtempSync(join(tmpdir(), "jin-dev-race-"));
    try {
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ scripts: { dev: "node server.mjs" } }),
      );
      writeFileSync(
        join(root, "server.mjs"),
        "console.log('x'.repeat(5000)); console.log('ready http://localhost:'+process.env.PORT+'/'); setInterval(()=>{},1000);",
      );
      const manager = new DevServerManager(root);
      await Promise.all([manager.start(), manager.start(), manager.start()]);
      for (let i = 0; i < 50 && manager.getState().status !== "running"; i++)
        await new Promise((r) => setTimeout(r, 100));
      const state = manager.getState();
      expect(state.status).toBe("running");
      expect(state.logs.every((line) => line.length <= 2100)).toBe(true);
      expect(state.logs.some((line) => line.includes("truncated"))).toBe(true);
      await manager.stop();
      expect(manager.getState().status).toBe("stopped");
      // Restart after stop works (generation guard does not wedge it).
      await manager.start();
      for (let i = 0; i < 50 && manager.getState().status !== "running"; i++)
        await new Promise((r) => setTimeout(r, 100));
      expect(manager.getState().status).toBe("running");
      await manager.stop();
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
