import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { McpManager } from "./manager";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function project(serverSource: string): { root: string; userRoot: string } {
  const root = mkdtempSync(join(tmpdir(), "jin-mcp-res-"));
  const userRoot = mkdtempSync(join(tmpdir(), "jin-mcp-res-user-"));
  roots.push(root, userRoot);
  mkdirSync(join(root, ".jin"), { recursive: true });
  writeFileSync(join(root, "mock.cjs"), serverSource, "utf8");
  writeFileSync(
    join(root, ".jin", "mcp.json"),
    JSON.stringify({
      mcpServers: { mock: { command: process.execPath, args: [join(root, "mock.cjs")] } },
    }),
    "utf8",
  );
  return { root, userRoot };
}

const FULL_SERVER = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.id === undefined) return;
  const respond = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
  if (message.method === "initialize") respond({ capabilities: { tools: {}, resources: {}, prompts: {} }, serverInfo: { name: "mock" } });
  else if (message.method === "tools/list") respond({ tools: [{ name: "echo", description: "Echo", inputSchema: { type: "object" } }] });
  else if (message.method === "resources/list") respond({ resources: [{ uri: "file:///docs/readme", name: "readme", mimeType: "text/plain" }] });
  else if (message.method === "resources/read") respond({ contents: [{ uri: message.params.uri, text: "hello resource" }] });
  else if (message.method === "prompts/list") respond({ prompts: [{ name: "review", description: "Review code", arguments: [{ name: "file", required: true }] }] });
  else if (message.method === "prompts/get") respond({ messages: [{ role: "user", content: { type: "text", text: "review " + message.params.arguments.file } }] });
  else respond({});
});
`;

describe("MCP resources/prompts/health (item 34)", () => {
  it("refresh collects resources/prompts and health; agent tools expose them", async () => {
    const { root, userRoot } = project(FULL_SERVER);
    const manager = new McpManager(root, userRoot, { sleep: async () => undefined });
    manager.trustProjectServer("mock");
    const servers = await manager.refresh();
    expect(servers[0]?.status).toBe("ready");
    expect(servers[0]?.resources?.[0]?.uri).toBe("file:///docs/readme");
    expect(servers[0]?.prompts?.[0]?.name).toBe("review");
    expect(servers[0]?.health?.state).toBe("healthy");
    expect(servers[0]?.capabilities).toContain("resources");

    const read = (await manager.readResource("mock", "file:///docs/readme")) as {
      contents: Array<{ text: string }>;
    };
    expect(read.contents[0]?.text).toBe("hello resource");
    const prompt = (await manager.getPrompt("mock", "review", { file: "a.ts" })) as {
      messages: Array<{ content: { text: string } }>;
    };
    expect(prompt.messages[0]?.content.text).toBe("review a.ts");

    const toolNames = manager.agentTools().map((tool) => tool.name);
    expect(toolNames).toContain("mcp__mock__read_resource");
    expect(toolNames).toContain("mcp__mock__get_prompt");
  });

  it("tools-only server refresh does not fail on missing resources", async () => {
    const { root, userRoot } = project(`
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  const respond = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
  const fail = () => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "method not found" } }) + "\\n");
  if (message.method === "initialize") respond({ capabilities: { tools: {} } });
  else if (message.method === "tools/list") respond({ tools: [] });
  else fail();
});
`);
    const manager = new McpManager(root, userRoot, { sleep: async () => undefined });
    manager.trustProjectServer("mock");
    const servers = await manager.refresh();
    expect(servers[0]?.status).toBe("ready");
    expect(servers[0]?.resources).toEqual([]);
  });

  it("records degraded health on failure", async () => {
    const { root, userRoot } = project("process.exit(1);\n");
    const manager = new McpManager(root, userRoot, { sleep: async () => undefined });
    manager.trustProjectServer("mock");
    const servers = await manager.refresh();
    expect(servers[0]?.status).toBe("error");
    expect(manager.health("mock").consecutiveFailures).toBeGreaterThan(0);
    expect(manager.health("mock").nextRetryAt).not.toBeNull();
  });
});
