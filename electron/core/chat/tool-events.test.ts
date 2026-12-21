import { describe, expect, it } from "vite-plus/test";
import type { ChatToolEvent } from "../../../shared/ipc";
import {
  applyToolActivity,
  argsToJson,
  capReasoning,
  capText,
  capToolEventsTotal,
  classifyToolError,
  extractResultText,
  finalizeToolEvents,
  MAX_ARGS_JSON_BYTES,
  MAX_REASONING_BYTES,
  MAX_RESULT_TEXT_BYTES,
  MAX_TOOL_EVENTS_PER_TASK,
  redactSecrets,
  sanitizeToolEvents,
  utf8ByteLength,
  type ToolActivityInput,
} from "./tool-events";

let seq = 0;
const makeId = (): string => `evt-${(seq += 1)}`;
const at = (ms: number): Date => new Date(1_700_000_000_000 + ms);

function start(tool: string, extra: Partial<ToolActivityInput> = {}): ToolActivityInput {
  return { tool, detail: `${tool} preview`, phase: "start", params: { path: "a.ts" }, ...extra };
}

function result(
  tool: string,
  text: string,
  extra: Partial<ToolActivityInput> = {},
): ToolActivityInput {
  return {
    tool,
    detail: text.slice(0, 50),
    phase: "result",
    result: { content: [{ type: "text", text }] },
    ...extra,
  };
}

describe("redactSecrets", () => {
  it("redacts provider keys, bearer tokens and URL credentials", () => {
    expect(redactSecrets("key sk-proj-abcdefgh12345678 end")).toBe("key [redacted] end");
    expect(redactSecrets('curl -H "Authorization: Bearer abcdef1234567890"')).toContain(
      "Bearer [redacted]",
    );
    expect(redactSecrets("postgres://user:s3cretpass@db.internal:5432/app")).toBe(
      "postgres://user:[redacted]@db.internal:5432/app",
    );
    expect(redactSecrets("AKIAIOSFODNN7EXAMPLE")).toBe("[redacted]");
    expect(redactSecrets("ghp_1234567890abcdefghijklmnopqrstuv")).toBe("[redacted]");
  });

  it("redacts secret-named assignments, quoted or secret-shaped bare", () => {
    expect(redactSecrets('api_key = "live-key-123"')).toBe('api_key = "[redacted]"');
    expect(redactSecrets('"password": "hunter2"')).toBe('"password": "[redacted]"');
    expect(redactSecrets("TOKEN=abc123def456ghi789")).toBe("TOKEN=[redacted]");
    expect(redactSecrets("export API_KEY=xyz987uvw654rst321")).toContain("API_KEY=[redacted]");
  });

  it("leaves ordinary code that mentions token/password alone", () => {
    const code = "const token = response.token;\npassword = readPassword();";
    expect(redactSecrets(code)).toBe(code);
  });

  it("redacts a whole PEM private key block", () => {
    const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----";
    expect(redactSecrets(`before\n${pem}\nafter`)).toBe("before\n[redacted]\nafter");
  });
});

describe("capText", () => {
  it("keeps short text untouched", () => {
    expect(capText("hello", 100)).toEqual({ text: "hello", truncated: false });
  });

  it("keeps head and tail within the byte budget and marks truncation", () => {
    const text = `HEAD${"x".repeat(10_000)}TAIL`;
    const capped = capText(text, 1_000);
    expect(capped.truncated).toBe(true);
    expect(utf8ByteLength(capped.text)).toBeLessThanOrEqual(1_000);
    expect(capped.text.startsWith("HEAD")).toBe(true);
    expect(capped.text.endsWith("TAIL")).toBe(true);
    expect(capped.text).toContain("[truncated 10008 bytes total]");
  });

  it("budgets by UTF-8 bytes, not characters", () => {
    const capped = capText("界".repeat(1_000), 300);
    expect(utf8ByteLength(capped.text)).toBeLessThanOrEqual(300);
  });

  it("caps reasoning at 32KB head+tail", () => {
    const capped = capReasoning(`start${"y".repeat(60_000)}end`);
    expect(utf8ByteLength(capped)).toBeLessThanOrEqual(MAX_REASONING_BYTES);
    expect(capped.startsWith("start")).toBe(true);
    expect(capped.endsWith("end")).toBe(true);
  });
});

describe("argsToJson", () => {
  it("redacts secret-named keys at any depth and embedded key shapes", () => {
    const json = argsToJson({
      command: "curl -H 'Authorization: Bearer abcdef1234567890'",
      env: { apiKey: "live-key-123", nested: [{ password: "hunter2" }] },
      path: "src/a.ts",
    });
    expect(json).toContain("[redacted]");
    expect(json).not.toContain("live-key-123");
    expect(json).not.toContain("hunter2");
    expect(json).not.toContain("abcdef1234567890");
    expect(json).toContain("src/a.ts");
  });

  it("caps at 8KB and returns undefined for no arguments", () => {
    const json = argsToJson({ content: "z".repeat(30_000) });
    expect(utf8ByteLength(json ?? "")).toBeLessThanOrEqual(MAX_ARGS_JSON_BYTES);
    expect(argsToJson(undefined)).toBeUndefined();
    expect(argsToJson({})).toBeUndefined();
  });
});

describe("extractResultText", () => {
  it("extracts strings, content parts, and JSON fallbacks", () => {
    expect(extractResultText("plain")).toBe("plain");
    expect(
      extractResultText({
        content: [
          { type: "text", text: "one" },
          { type: "text", text: "two" },
        ],
      }),
    ).toBe("one\ntwo");
    expect(extractResultText({ ok: true })).toContain('"ok": true');
    expect(extractResultText(undefined)).toBe("");
    expect(extractResultText(new Error("boom"))).toBe("boom");
  });
});

describe("classifyToolError", () => {
  it("classifies the human-readable categories", () => {
    expect(
      classifyToolError("write_file", "Path is out of scope: not in approved write scope"),
    ).toBe("scope");
    expect(classifyToolError("run_shell", "Command timed out after 120s")).toBe("timeout");
    expect(classifyToolError("error", "Provider returned 429 rate limit")).toBe("provider");
    expect(classifyToolError("write_file", "Blocked by hook: constraint no-todo")).toBe(
      "constraint",
    );
    expect(classifyToolError("read_file", "ENOENT: no such file or directory")).toBe("not-found");
    expect(classifyToolError("run_shell", "EACCES: permission denied")).toBe("permission");
    expect(classifyToolError("error", "Implementation cancelled")).toBe("cancelled");
    expect(classifyToolError("apply_patch", "patch context mismatch")).toBe("unknown");
  });
});

describe("applyToolActivity pairing", () => {
  it("pairs start/result into one card with duration and full payloads", () => {
    let events: ChatToolEvent[] = [];
    events = applyToolActivity(events, start("read_file"), at(0), makeId);
    expect(events).toHaveLength(1);
    expect(events[0]?.status).toBe("running");
    expect(events[0]?.argsJson).toContain('"path": "a.ts"');
    events = applyToolActivity(events, result("read_file", "file body"), at(1_500), makeId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      tool: "read_file",
      status: "success",
      resultText: "file body",
      durationMs: 1_500,
    });
    expect(events[0]?.endedAt).toBe(at(1_500).toISOString());
  });

  it("completes repeated same-tool calls in FIFO order", () => {
    let events: ChatToolEvent[] = [];
    events = applyToolActivity(events, start("read_file", { detail: "a.ts" }), at(0), makeId);
    events = applyToolActivity(events, start("read_file", { detail: "b.ts" }), at(10), makeId);
    events = applyToolActivity(events, result("read_file", "body a"), at(20), makeId);
    expect(events[0]?.resultText).toBe("body a");
    expect(events[1]?.status).toBe("running");
    events = applyToolActivity(events, result("read_file", "body b"), at(30), makeId);
    expect(events[1]?.resultText).toBe("body b");
  });

  it("never pairs a result across worker lanes", () => {
    let events: ChatToolEvent[] = [];
    events = applyToolActivity(events, start("run_shell", { worker: "[1/2] A" }), at(0), makeId);
    events = applyToolActivity(events, start("run_shell", { worker: "[2/2] B" }), at(5), makeId);
    events = applyToolActivity(
      events,
      result("run_shell", "B output", { worker: "[2/2] B" }),
      at(50),
      makeId,
    );
    expect(events[0]?.status).toBe("running");
    expect(events[1]).toMatchObject({
      status: "success",
      resultText: "B output",
      worker: "[2/2] B",
    });
  });

  it("marks error results with category and keeps the full error text", () => {
    let events: ChatToolEvent[] = [];
    events = applyToolActivity(events, start("write_file"), at(0), makeId);
    events = applyToolActivity(
      events,
      result("write_file", "Rejected: path out of scope for this version", { isError: true }),
      at(100),
      makeId,
    );
    expect(events[0]).toMatchObject({
      status: "error",
      isError: true,
      errorCategory: "scope",
      resultText: "Rejected: path out of scope for this version",
    });
  });

  it("keeps a result with no matching start as a standalone card", () => {
    const events = applyToolActivity([], result("grep", "3 hits"), at(0), makeId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ tool: "grep", status: "success", resultText: "3 hits" });
    expect(events[0]?.durationMs).toBeUndefined();
  });

  it("records agent errors as standalone error cards with full text", () => {
    const events = applyToolActivity(
      [],
      {
        tool: "error",
        detail: "Provider 429…",
        isError: true,
        phase: "error",
        result: "Provider returned 429 rate limit, retry later",
      },
      at(0),
      makeId,
    );
    expect(events[0]).toMatchObject({
      tool: "error",
      status: "error",
      isError: true,
      errorCategory: "provider",
      resultText: "Provider returned 429 rate limit, retry later",
    });
  });

  it("redacts and caps result text at 32KB with a truncation flag", () => {
    let events: ChatToolEvent[] = [];
    events = applyToolActivity(events, start("run_shell"), at(0), makeId);
    const big = `token sk-proj-abcdefgh12345678\n${"o".repeat(60_000)}`;
    events = applyToolActivity(events, result("run_shell", big), at(10), makeId);
    expect(events[0]?.resultTruncated).toBe(true);
    expect(utf8ByteLength(events[0]?.resultText ?? "")).toBeLessThanOrEqual(MAX_RESULT_TEXT_BYTES);
    expect(events[0]?.resultText).not.toContain("sk-proj-abcdefgh12345678");
  });

  it("ignores unphased activity rows", () => {
    const events = applyToolActivity([], { tool: "todo", detail: "2/5 done" }, at(0), makeId);
    expect(events).toEqual([]);
  });

  it("caps at 200 events per task, dropping oldest completed first", () => {
    let events: ChatToolEvent[] = [];
    for (let i = 0; i < MAX_TOOL_EVENTS_PER_TASK + 5; i += 1) {
      events = applyToolActivity(events, start("read_file", { detail: `f${i}.ts` }), at(i), makeId);
      events = applyToolActivity(events, result("read_file", `body ${i}`), at(i), makeId);
    }
    expect(events).toHaveLength(MAX_TOOL_EVENTS_PER_TASK);
    expect(events[0]?.resultText).toBe("body 5");
  });
});

describe("finalizeToolEvents + total cap", () => {
  it("closes still-running calls as interrupted, keeps completed ones", () => {
    let events: ChatToolEvent[] = [];
    events = applyToolActivity(events, start("read_file"), at(0), makeId);
    events = applyToolActivity(events, result("read_file", "ok"), at(10), makeId);
    events = applyToolActivity(events, start("run_shell"), at(20), makeId);
    const settled = finalizeToolEvents(events, at(2_020));
    expect(settled[0]?.status).toBe("success");
    expect(settled[1]).toMatchObject({
      status: "error",
      isError: true,
      errorCategory: "interrupted",
      durationMs: 2_000,
    });
    expect(settled[1]?.resultText).toBeUndefined();
  });

  it("truncates oldest result texts first when over the total budget", () => {
    const big = "x".repeat(30_000);
    const events: ChatToolEvent[] = Array.from({ length: 30 }, (_, i) => ({
      id: `e${i}`,
      tool: "run_shell",
      status: "success",
      argsPreview: "cmd",
      resultText: big,
      startedAt: at(0).toISOString(),
    }));
    const capped = capToolEventsTotal(events, 100_000);
    const total = capped.reduce((sum, e) => sum + utf8ByteLength(e.resultText ?? ""), 0);
    expect(total).toBeLessThanOrEqual(100_000);
    expect(capped).toHaveLength(30);
    expect(capped[0]?.resultTruncated).toBe(true);
    expect(utf8ByteLength(capped[0]?.resultText ?? "")).toBeLessThan(30_000);
    expect(capped[29]?.resultText).toBe(big);
    expect(capped[29]?.resultTruncated).toBeUndefined();
  });
});

describe("sanitizeToolEvents (persisted data)", () => {
  it("returns undefined for legacy/absent/malformed values", () => {
    expect(sanitizeToolEvents(undefined)).toBeUndefined();
    expect(sanitizeToolEvents("nope")).toBeUndefined();
    expect(sanitizeToolEvents([])).toBeUndefined();
    expect(sanitizeToolEvents([{ id: 1 }, null, { tool: "x" }])).toBeUndefined();
  });

  it("keeps valid events, drops malformed siblings, re-caps and re-redacts", () => {
    const events = sanitizeToolEvents([
      {
        id: "a",
        tool: "run_shell",
        worker: "[1/2] A",
        status: "error",
        argsPreview: "curl -H 'Bearer abcdef1234567890'",
        resultText: `failed with sk-proj-abcdefgh12345678 ${"e".repeat(50_000)}`,
        isError: true,
        errorCategory: "provider",
        startedAt: at(0).toISOString(),
        endedAt: at(5).toISOString(),
        durationMs: 5,
        bogusField: "dropped",
      },
      { id: "b", tool: "read_file", status: "weird", startedAt: at(0).toISOString() },
    ]);
    expect(events).toHaveLength(1);
    expect(events?.[0]).toMatchObject({ id: "a", status: "error", errorCategory: "provider" });
    expect(events?.[0]?.argsPreview).not.toContain("abcdef1234567890");
    expect(events?.[0]?.resultText).not.toContain("sk-proj-abcdefgh12345678");
    expect(events?.[0]?.resultTruncated).toBe(true);
    expect(utf8ByteLength(events?.[0]?.resultText ?? "")).toBeLessThanOrEqual(
      MAX_RESULT_TEXT_BYTES,
    );
    expect(events?.[0]).not.toHaveProperty("bogusField");
  });
});
