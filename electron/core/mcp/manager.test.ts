import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { McpManager } from "./manager";

const roots: string[] = [];
const servers: ReturnType<typeof createServer>[] = [];

function project(config: Record<string, unknown>): string {
  const root = mkdtempSync(join(tmpdir(), "jin-mcp-"));
  roots.push(root);
  mkdirSync(join(root, ".jin"), { recursive: true });
  writeFileSync(join(root, ".jin", "mcp.json"), JSON.stringify(config, null, 2), "utf8");
  return root;
}

function emptyUserRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "jin-mcp-user-"));
  roots.push(root);
  return root;
}

/** McpManager merges a user-level config; isolate tests from the host's real one. */
function isolatedManager(root: string, userRoot = emptyUserRoot()): McpManager {
  const manager = new McpManager(root, userRoot);
  for (const server of manager.configured()) manager.trustProjectServer(server.name);
  return manager;
}

afterEach(async () => {
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("McpManager", () => {
  it("lists and invokes a stdio tool with an audit trail", async () => {
    const root = mkdtempSync(join(tmpdir(), "jin-mcp-"));
    roots.push(root);
    const userRoot = emptyUserRoot();
    mkdirSync(join(root, ".jin"), { recursive: true });
    writeFileSync(
      join(root, "mock-mcp.cjs"),
      `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id === undefined) return;
  const respond = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
  if (message.method === "initialize") respond({ capabilities: {}, serverInfo: { name: "mock" } });
  else if (message.method === "tools/list") respond({ tools: [{ name: "echo", description: "Echo", inputSchema: { type: "object" } }] });
  else if (message.method === "tools/call") {
    const args = message.params && message.params.arguments ? message.params.arguments : {};
    respond({ content: [{ type: "text", text: "echo:" + String(args.text ?? "") }], isError: false });
  } else respond({});
});
`,
      "utf8",
    );
    writeFileSync(
      join(root, ".jin", "mcp.json"),
      JSON.stringify(
        {
          mcpServers: {
            mock: { command: process.execPath, args: [join(root, "mock-mcp.cjs")] },
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const manager = isolatedManager(root, userRoot);
    const listed = await manager.refresh();
    expect(listed).toEqual([
      expect.objectContaining({ name: "mock", status: "ready", tools: ["echo"] }),
    ]);

    const result = await manager.call("mock", "echo", { text: "hello" });
    expect(result.isError).toBe(false);
    expect(JSON.stringify(result.content)).toContain("echo:hello");

    const audit = readFileSync(join(root, ".jin", "cache", "mcp-audit.jsonl"), "utf8");
    expect(audit).toContain('"action":"tools/call"');
    expect(audit).toContain('"tool":"echo"');
  });

  it("lists and invokes a remote HTTP tool", async () => {
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => {
        body += chunk.toString("utf8");
      });
      request.on("end", () => {
        const message = JSON.parse(body) as {
          id?: number;
          method?: string;
          params?: { arguments?: { text?: string } };
        };
        const send = (result: unknown): void => {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
        };
        if (message.method === "initialize") send({ capabilities: {} });
        else if (message.method === "tools/list") {
          send({ tools: [{ name: "remote_echo", inputSchema: { type: "object" } }] });
        } else if (message.method === "tools/call") {
          send({
            content: [{ type: "text", text: `remote:${message.params?.arguments?.text ?? ""}` }],
            isError: false,
          });
        } else send({});
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const root = project({
      mcpServers: {
        remote: { url: `http://127.0.0.1:${port}/mcp` },
      },
    });

    const manager = isolatedManager(root);
    const listed = await manager.refresh();
    expect(listed[0]).toEqual(
      expect.objectContaining({ name: "remote", transport: "http", tools: ["remote_echo"] }),
    );
    const result = await manager.call("remote", "remote_echo", { text: "hi" });
    expect(JSON.stringify(result.content)).toContain("remote:hi");
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });
});

describe("McpManager cancellation", () => {
  it("aborting kills an in-flight stdio tools/call instead of waiting out the timeout", async () => {
    const root = mkdtempSync(join(tmpdir(), "jin-mcp-cancel-"));
    roots.push(root);
    mkdirSync(join(root, ".jin"), { recursive: true });
    writeFileSync(
      join(root, "slow-mcp.cjs"),
      `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id === undefined) return;
  const respond = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
  if (message.method === "initialize") respond({ capabilities: {}, serverInfo: { name: "slow" } });
  else if (message.method === "tools/call") setTimeout(() => respond({ content: [{ type: "text", text: "late" }], isError: false }), 5000);
  else respond({});
});
`,
      "utf8",
    );
    writeFileSync(
      join(root, ".jin", "mcp.json"),
      JSON.stringify(
        { mcpServers: { slow: { command: process.execPath, args: [join(root, "slow-mcp.cjs")] } } },
        null,
        2,
      ),
      "utf8",
    );
    const manager = isolatedManager(root);
    const controller = new AbortController();
    const started = Date.now();
    const pending = manager.call("slow", "wait", {}, 30_000, controller.signal);
    setTimeout(() => controller.abort(), 100);
    await expect(pending).rejects.toThrow(/cancel/i);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("a server that crashes at startup reports the exit with its stderr head, not a cancel", async () => {
    const root = mkdtempSync(join(tmpdir(), "jin-mcp-crash-"));
    roots.push(root);
    mkdirSync(join(root, ".jin"), { recursive: true });
    writeFileSync(
      join(root, "crash-mcp.cjs"),
      `
console.error("SyntaxError: fixture exploded at startup");
console.error("x".repeat(3000));
process.exit(1);
`,
      "utf8",
    );
    writeFileSync(
      join(root, ".jin", "mcp.json"),
      JSON.stringify(
        {
          mcpServers: { crash: { command: process.execPath, args: [join(root, "crash-mcp.cjs")] } },
        },
        null,
        2,
      ),
      "utf8",
    );
    const manager = isolatedManager(root);
    // The head of stderr carries the cause; tail-only truncation once hid it
    // behind a loader stack fragment in CI.
    await expect(manager.call("crash", "wait", {}, 30_000)).rejects.toThrow(
      /exited before tools\/call \(code 1\): SyntaxError: fixture exploded at startup/,
    );
  });
});

describe("McpManager invalid entries (dead-end audit batch 2)", () => {
  it("project null/string/array entries are skipped with warnings, valid kept", () => {
    const root = project({
      mcpServers: {
        broken: null,
        text: "npx foo",
        list: [1, 2],
        badfield: { command: 42 },
        good: { command: "node", args: ["server.js"] },
      },
    });
    const manager = isolatedManager(root);
    expect(manager.list().map((s) => s.name)).toEqual(["good"]);
    const warnings = manager.warnings().join("\n");
    expect(warnings).toContain("broken");
    expect(warnings).toContain("badfield");
    expect(warnings).toContain(join(root, ".jin", "mcp.json"));
    // configured()/refresh paths must not throw either.
    expect(manager.configured().map((s) => s.name)).toEqual(["good"]);
  });

  it("user-scope null entry does not crash construction (startup path)", () => {
    const userRoot = emptyUserRoot();
    writeFileSync(
      join(userRoot, "mcp.json"),
      JSON.stringify({ mcpServers: { x: null, ok: { url: "https://example.test/mcp" } } }),
      "utf8",
    );
    const root = project({ mcpServers: {} });
    const manager = new McpManager(userRoot, userRoot);
    expect(manager.list().map((s) => s.name)).toEqual(["ok"]);
    expect(manager.warnings().join("\n")).toContain('"x"');
    const projectManager = new McpManager(root, userRoot);
    expect(projectManager.list().map((s) => s.name)).toEqual(["ok"]);
  });

  it("mcpServers itself wrong shape and mcp.json a directory warn instead of crash", () => {
    const root = project({ mcpServers: [null] });
    const manager = isolatedManager(root);
    expect(manager.list()).toEqual([]);
    expect(manager.warnings().length).toBeGreaterThan(0);

    const root2 = mkdtempSync(join(tmpdir(), "jin-mcp-dir-"));
    roots.push(root2);
    mkdirSync(join(root2, ".jin", "mcp.json"), { recursive: true });
    const manager2 = isolatedManager(root2);
    expect(manager2.list()).toEqual([]);
    expect(manager2.warnings().join("\n")).toContain(join(root2, ".jin", "mcp.json"));
  });

  it("readLayer/upsert/remove survive a null entry in the file", () => {
    const root = project({ mcpServers: { broken: null, good: { command: "node" } } });
    const manager = isolatedManager(root);
    expect(manager.readLayer("project").map((r) => r.name)).toEqual(["good"]);
    expect(manager.setServerDisabled("project", "broken", true)).toBe(false);
    manager.upsertServer("project", "added", { command: "node" });
    expect(
      manager
        .list()
        .map((s) => s.name)
        .sort(),
    ).toEqual(["added", "good"]);
  });
});
