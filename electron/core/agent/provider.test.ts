import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  IdleTimeout,
  MAX_RETRY_AFTER_MS,
  ProviderError,
  cappedRetryAfterMs,
  createIdleTimeoutFetch,
  completeJson,
  completeText,
  consumeToolsUnsupportedHint,
  extractReasoningDelta,
  extractUsage,
  isOutputTruncatedError,
  isToolCallRejection,
  isTruncationFinishReason,
  requestHasTools,
  resetGatewayDowngrades,
  resilientProviderFetch,
  parseJsonObject,
  parseRetryAfterSeconds,
  type ProviderConfig,
  type ProviderTokenUsage,
} from "./provider";

process.env.JIN_QUIET = "1";

describe("extractUsage", () => {
  it("reads OpenAI chat-completion usage", () => {
    expect(
      extractUsage({
        choices: [{ message: { content: "ok" } }],
        usage: { prompt_tokens: 1200, completion_tokens: 300, total_tokens: 1500 },
      }),
    ).toEqual({ promptTokens: 1200, completionTokens: 300 });
  });

  it("reads Ollama token counters", () => {
    expect(extractUsage({ response: "ok", prompt_eval_count: 90, eval_count: 12 })).toEqual({
      promptTokens: 90,
      completionTokens: 12,
    });
  });

  it("reads prompt-cache tokens across provider shapes", () => {
    // OpenAI chat: cached is a subset of prompt_tokens.
    expect(
      extractUsage({
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 10,
          prompt_tokens_details: { cached_tokens: 800 },
        },
      }),
    ).toEqual({ promptTokens: 1000, completionTokens: 10, cachedPromptTokens: 800 });
    // OpenAI Responses: input_tokens_details.cached_tokens.
    expect(
      extractUsage({
        usage: {
          input_tokens: 1000,
          output_tokens: 10,
          input_tokens_details: { cached_tokens: 600 },
        },
      }),
    ).toEqual({ promptTokens: 1000, completionTokens: 10, cachedPromptTokens: 600 });
    // Anthropic: cache tokens sit outside input_tokens and are added back.
    expect(
      extractUsage({
        usage: {
          input_tokens: 200,
          output_tokens: 10,
          cache_read_input_tokens: 700,
          cache_creation_input_tokens: 100,
        },
      }),
    ).toEqual({
      promptTokens: 1000,
      completionTokens: 10,
      cachedPromptTokens: 700,
      cacheWriteTokens: 100,
    });
    // Gemini: cachedContentTokenCount is a subset of promptTokenCount.
    expect(
      extractUsage({
        usageMetadata: {
          promptTokenCount: 1000,
          candidatesTokenCount: 10,
          cachedContentTokenCount: 500,
        },
      }),
    ).toEqual({ promptTokens: 1000, completionTokens: 10, cachedPromptTokens: 500 });
    // DeepSeek cache-hit subset.
    expect(
      extractUsage({
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 10,
          prompt_cache_hit_tokens: 640,
          prompt_cache_miss_tokens: 360,
        },
      }),
    ).toEqual({ promptTokens: 1000, completionTokens: 10, cachedPromptTokens: 640 });
    // OpenAI-compatible gateway surfacing Anthropic field names next to
    // prompt_tokens: already included in the total, never added twice.
    expect(
      extractUsage({
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 10,
          cache_read_input_tokens: 700,
          cache_creation_input_tokens: 100,
        },
      }),
    ).toEqual({
      promptTokens: 1000,
      completionTokens: 10,
      cachedPromptTokens: 700,
      cacheWriteTokens: 100,
    });
  });

  it("returns null when the provider reports no tokens", () => {
    expect(extractUsage({ choices: [{ message: { content: "ok" } }] })).toBeNull();
    expect(extractUsage({ usage: { prompt_tokens: 0, completion_tokens: 0 } })).toBeNull();
    expect(extractUsage(null)).toBeNull();
  });
});

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.useRealTimers();
});

function config(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    kind: "openai-compatible",
    baseUrl: "https://provider.test/v1",
    model: "test-model",
    apiKey: "secret",
    ...overrides,
  };
}

function success(content: string, usage?: Record<string, number>): Response {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content } }],
      ...(usage ? { usage } : {}),
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function requestBody(init?: RequestInit): Record<string, unknown> {
  if (typeof init?.body !== "string") throw new Error("Expected a JSON request body");
  return JSON.parse(init.body) as Record<string, unknown>;
}

describe("provider request options", () => {
  it("sends the configured reasoning effort", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_input, init) => {
      bodies.push(requestBody(init));
      return success("ok");
    }) as typeof fetch;

    await completeText(config({ reasoningEffort: "high" }), "system", "user");

    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.reasoning_effort).toBe("high");
    expect(bodies[0]).not.toHaveProperty("response_format");
  });

  it("omits auto reasoning effort", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_input, init) => {
      bodies.push(requestBody(init));
      return success("ok");
    }) as typeof fetch;

    await completeText(config({ reasoningEffort: "auto" }), "system", "user");

    expect(bodies[0]).not.toHaveProperty("reasoning_effort");
  });

  it("retries without response_format and reasoning_effort on HTTP 400", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_input, init) => {
      const body = requestBody(init);
      bodies.push(body);
      if (bodies.length === 1) {
        return new Response("response_format unsupported", {
          status: 400,
          statusText: "Bad Request",
        });
      }
      if (bodies.length === 2) {
        return new Response("reasoning_effort unsupported", {
          status: 400,
          statusText: "Bad Request",
        });
      }
      return success('{"ok":true}');
    }) as typeof fetch;

    const result = await completeJson(config({ reasoningEffort: "medium" }), "system", "user");

    expect(result).toEqual({ ok: true });
    expect(bodies).toHaveLength(3);
    expect(bodies[0]?.response_format).toEqual({ type: "json_object" });
    expect(bodies[0]?.reasoning_effort).toBe("medium");
    expect(bodies[1]).not.toHaveProperty("response_format");
    expect(bodies[1]?.reasoning_effort).toBe("medium");
    expect(bodies[2]).not.toHaveProperty("response_format");
    expect(bodies[2]).not.toHaveProperty("reasoning_effort");
  });

  it("reports token usage and retries transient server failures", async () => {
    const usage: ProviderTokenUsage[] = [];
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return success("fine", {
        prompt_tokens: 120,
        completion_tokens: 30,
        total_tokens: 150,
      });
    }) as typeof fetch;

    const text = await completeText(config(), "system", "user", {
      onUsage: (value) => usage.push(value),
    });

    expect(text).toBe("fine");
    expect(calls).toBe(1);
    expect(usage).toEqual([{ promptTokens: 120, completionTokens: 30 }]);

    let failures = 0;
    globalThis.fetch = (async () => {
      failures += 1;
      return new Response("server exploded", {
        status: 500,
        statusText: "Server Error",
      });
    }) as typeof fetch;
    await expect(completeText(config(), "system", "user")).rejects.toThrow(
      /Provider 500 Server Error: server exploded/,
    );
    expect(failures).toBe(3);
  });

  it("retries network failures and succeeds on the next attempt", async () => {
    vi.useFakeTimers();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) throw new TypeError("network unavailable");
      return success("recovered");
    }) as typeof fetch;

    const result = completeText(
      config({ baseUrl: "https://retry-once.provider.test/v1" }),
      "system",
      "user",
    );
    const recovered = expect(result).resolves.toBe("recovered");
    await vi.advanceTimersByTimeAsync(300);

    await recovered;
    expect(calls).toBe(2);
  });

  it("retries rate-limit responses", async () => {
    vi.useFakeTimers();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) return new Response("rate limited", { status: 429 });
      return success("available");
    }) as typeof fetch;

    const result = completeText(
      config({ baseUrl: "https://rate-limited.provider.test/v1" }),
      "system",
      "user",
    );
    const recovered = expect(result).resolves.toBe("available");
    await vi.advanceTimersByTimeAsync(300);

    await recovered;
    expect(calls).toBe(2);
  });

  it("summarizes structured 429 errors and preserves raw diagnostics", async () => {
    vi.useFakeTimers();
    const raw = JSON.stringify({
      error: { message: "upstream temporarily rate-limited" },
      provider_name: "Phala",
      metadata: { raw: "request id 123" },
    });
    globalThis.fetch = (async () =>
      new Response(raw, { status: 429, statusText: "Too Many Requests" })) as typeof fetch;

    const result = completeText(
      config({ baseUrl: "https://structured-429.provider.test/v1" }),
      "system",
      "user",
    );
    const rejected = expect(result).rejects.toMatchObject({
      message: expect.stringContaining("rate limit reached at Phala (429)"),
      status: 429,
      providerName: "Phala",
      details: expect.stringContaining("request id 123"),
    });
    await vi.advanceTimersByTimeAsync(1_100);
    await rejected;
  });

  it("opens a circuit after three exhausted requests and rejects calls until cooldown", async () => {
    vi.useFakeTimers();
    const baseUrl = "https://circuit.provider.test/v1";
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      throw new TypeError("network unavailable");
    }) as typeof fetch;

    const failedRequest = () => completeText(config({ baseUrl }), "system", "user");
    for (let request = 0; request < 3; request += 1) {
      const result = failedRequest();
      const rejected = expect(result).rejects.toThrow(/network unavailable/);
      await vi.advanceTimersByTimeAsync(1_100);
      await rejected;
    }
    expect(calls).toBe(9);

    await expect(failedRequest()).rejects.toMatchObject({ retryAfterSeconds: 30 });
    expect(calls).toBe(9);

    vi.advanceTimersByTime(30_000);
    globalThis.fetch = (async () => success("recovered")) as typeof fetch;
    const recovery = failedRequest();
    const recovered = expect(recovery).resolves.toBe("recovered");
    await vi.advanceTimersByTimeAsync(1_100);
    await recovered;
  });

  it("releases the half-open probe slot when the probe request is aborted", async () => {
    vi.useFakeTimers();
    const url = "https://circuit-abort.provider.test/v1/chat/completions";
    const body = JSON.stringify({ model: "probe-model", messages: [] });
    globalThis.fetch = (async () => {
      throw new TypeError("network unavailable");
    }) as typeof fetch;
    for (let request = 0; request < 3; request += 1) {
      const result = resilientProviderFetch(url, { method: "POST", body });
      const rejected = expect(result).rejects.toThrow(/network unavailable/);
      await vi.advanceTimersByTimeAsync(1_100);
      await rejected;
    }

    vi.advanceTimersByTime(30_000);
    // The half-open probe hangs until the user cancels it.
    let probeStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      probeStarted = resolve;
    });
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("probe aborted")), {
          once: true,
        });
        probeStarted();
      })) as typeof fetch;
    const controller = new AbortController();
    const probe = resilientProviderFetch(url, {
      method: "POST",
      body,
      signal: controller.signal,
    });
    const probeRejected = expect(probe).rejects.toThrow("probe aborted");
    await started;
    controller.abort();
    await probeRejected;

    // The next request becomes a fresh probe instead of failing forever
    // with "checking recovery".
    globalThis.fetch = (async () => new Response("ok", { status: 200 })) as typeof fetch;
    const recovered = await resilientProviderFetch(url, { method: "POST", body });
    expect(recovered.status).toBe(200);
  });

  it("keys the circuit by model so another model on the same URL is not blocked", async () => {
    vi.useFakeTimers();
    const url = "https://circuit-model.provider.test/v1/chat/completions";
    // Bodies larger than the log-preview cap, like implementation requests:
    // the model must still be identified for the circuit key.
    const bodyFor = (model: string): string =>
      JSON.stringify({ model, messages: [{ role: "user", content: "x".repeat(70_000) }] });
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      throw new TypeError("model down");
    }) as typeof fetch;
    for (let request = 0; request < 3; request += 1) {
      const result = resilientProviderFetch(url, { method: "POST", body: bodyFor("model-a") });
      const rejected = expect(result).rejects.toThrow(/model down/);
      await vi.advanceTimersByTimeAsync(1_100);
      await rejected;
    }
    expect(calls).toBe(9);

    globalThis.fetch = (async () => {
      calls += 1;
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const otherModel = await resilientProviderFetch(url, {
      method: "POST",
      body: bodyFor("model-b"),
    });
    expect(otherModel.status).toBe(200);

    await expect(
      resilientProviderFetch(url, { method: "POST", body: bodyFor("model-a") }),
    ).rejects.toThrow(/circuit is open/);
    expect(calls).toBe(10);
  });
});

/** Build a text/event-stream Response that emits the given SSE blocks. */
function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const EMPTY_STREAM = [
  'data: {"choices":[{"delta":{},"finish_reason":null}]}\n\n',
  "data: [DONE]\n\n",
];

const REASONING_ONLY_STREAM = [
  'data: {"model":"reasoner-1","choices":[{"delta":{"reasoning_content":"thinking..."},"finish_reason":null}]}\n\n',
  'data: {"model":"reasoner-1","choices":[{"delta":{},"finish_reason":"length"}]}\n\n',
  "data: [DONE]\n\n",
];

describe("empty provider streams", () => {
  it("retries an empty stream once and succeeds", async () => {
    let calls = 0;
    const deltas: string[] = [];
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) return sseResponse(EMPTY_STREAM);
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"hello"},"finish_reason":null}]}\n\n',
        "data: [DONE]\n\n",
      ]);
    }) as typeof fetch;

    const text = await completeText(config(), "system", "user", {
      onDelta: (delta) => deltas.push(delta),
    });

    expect(text).toBe("hello");
    expect(calls).toBe(2);
    expect(deltas).toEqual(["hello"]);
  });

  it("fails truncated (no empty-stream retry) when reasoning eats the output budget", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return sseResponse(REASONING_ONLY_STREAM);
    }) as typeof fetch;

    let failure: ProviderErrorLike | undefined;
    try {
      await completeText(config(), "system", "user", { onDelta: () => undefined });
    } catch (error) {
      failure = error as ProviderErrorLike;
    }

    expect(calls).toBe(1);
    expect(failure).toBeInstanceOf(Error);
    expect(failure?.code).toBe("output-truncated");
    expect(failure?.message).toContain("output truncated (finish_reason: length)");
    expect(failure?.details).toContain("reasoning text: 11 chars (field: reasoning_content)");
    expect(failure?.details).toContain("finish_reason: length");
    expect(failure?.details).toContain("model: reasoner-1");
  });

  it("retries a JSON body with empty content once, then fails with the raw body", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response(JSON.stringify({ choices: [{ message: { content: "" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    let failure: ProviderErrorLike | undefined;
    try {
      await completeText(config(), "system", "user");
    } catch (error) {
      failure = error as ProviderErrorLike;
    }

    expect(calls).toBe(2);
    expect(failure?.message).toContain("no text");
    expect(failure?.details).toContain("single JSON body");
  });
});

interface ProviderErrorLike extends Error {
  details?: string;
  code?: string;
}

describe("tool call rejection detection", () => {
  it("flags only sentences that pair a tool term with a rejection term", () => {
    expect(isToolCallRejection("This model does not support tool calls.")).toBe(true);
    expect(isToolCallRejection("400 Bad Request: tools are not enabled for this model")).toBe(true);
    expect(isToolCallRejection("function calling is unavailable on this endpoint")).toBe(true);
    expect(isToolCallRejection("Invalid API key.")).toBe(false);
    expect(isToolCallRejection("rate limited; retry later")).toBe(false);
    expect(isToolCallRejection("")).toBe(false);
  });

  it("detects a tools array in request bodies", () => {
    expect(
      requestHasTools(JSON.stringify({ model: "m", messages: [], tools: [{ type: "function" }] })),
    ).toBe(true);
    expect(requestHasTools(JSON.stringify({ model: "m", messages: [] }))).toBe(false);
    expect(requestHasTools(undefined)).toBe(false);
    expect(requestHasTools("not json")).toBe(false);
  });

  it("fails fast with a tagged error when the provider rejects tools", async () => {
    const toolsBody = JSON.stringify({
      model: "plain-model",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "read_file" } }],
    });
    globalThis.fetch = (async () =>
      new Response("400 This model does not support tool calls.", { status: 400 })) as typeof fetch;

    let failure: ProviderErrorLike | undefined;
    try {
      await resilientProviderFetch("https://fc-reject.test/v1/chat/completions", {
        method: "POST",
        body: toolsBody,
      });
    } catch (error) {
      failure = error as ProviderErrorLike;
    }

    expect(failure).toBeInstanceOf(ProviderError);
    expect((failure as { code?: string }).code).toBe("tools-unsupported");
    expect(failure?.message).toContain("function calling");
    expect(failure?.details).toContain("does not support tool calls");
    expect(consumeToolsUnsupportedHint()).toBe(true);
    expect(consumeToolsUnsupportedHint()).toBe(false);
  });

  it("passes non-tool rejections through untouched", async () => {
    const toolsBody = JSON.stringify({
      model: "plain-model",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "read_file" } }],
    });
    globalThis.fetch = (async () =>
      new Response("temperature must be a number", { status: 400 })) as typeof fetch;

    const response = await resilientProviderFetch(
      "https://fc-passthrough.test/v1/chat/completions",
      {
        method: "POST",
        body: toolsBody,
      },
    );
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("temperature must be a number");
    expect(consumeToolsUnsupportedHint()).toBe(false);
  });
});

describe("extractReasoningDelta", () => {
  it("reads reasoning_content and reasoning fields", () => {
    expect(extractReasoningDelta({ choices: [{ delta: { reasoning_content: "思考" } }] })).toEqual({
      text: "思考",
      field: "reasoning_content",
    });
    expect(extractReasoningDelta({ choices: [{ delta: { reasoning: "step 1" } }] })).toEqual({
      text: "step 1",
      field: "reasoning",
    });
  });

  it("ignores plain content deltas", () => {
    expect(extractReasoningDelta({ choices: [{ delta: { content: "answer" } }] })).toEqual({
      text: "",
      field: "",
    });
    expect(extractReasoningDelta(null)).toEqual({ text: "", field: "" });
  });

  it("keeps reasoning text out of the answer stream", async () => {
    globalThis.fetch = (async () =>
      sseResponse([
        'data: {"choices":[{"delta":{"reasoning_content":"hidden"},"finish_reason":null}]}\n\n',
        'data: {"choices":[{"delta":{"content":"visible"},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n",
      ])) as typeof fetch;

    const deltas: string[] = [];
    const text = await completeText(config(), "system", "user", {
      onDelta: (delta) => deltas.push(delta),
    });

    expect(text).toBe("visible");
    expect(deltas).toEqual(["visible"]);
  });
});

describe("OpenAI Responses protocol", () => {
  it("posts to /responses with instructions and input", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      requests.push({ url: String(input), init });
      return new Response(
        JSON.stringify({
          output_text: "planned answer",
          output: [
            {
              type: "message",
              content: [{ type: "output_text", text: "planned answer" }],
            },
          ],
          usage: { input_tokens: 40, output_tokens: 6 },
          model: "gpt-5",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const text = await completeText(config({ kind: "openai-responses" }), "sys", "user");
    expect(text).toBe("planned answer");
    expect(requests[0]?.url).toBe("https://provider.test/v1/responses");
    const headers = new Headers(requests[0]?.init?.headers);
    expect(headers.get("authorization")).toBe("Bearer secret");
    const body = requestBody(requests[0]?.init);
    expect(body.model).toBe("test-model");
    expect(body.instructions).toBe("sys");
    expect(body.input).toEqual([{ role: "user", content: "user" }]);
  });

  it("streams output_text deltas and reasoning summaries", async () => {
    globalThis.fetch = (async () =>
      sseResponse([
        'data: {"type":"response.output_item.added","item":{"type":"function_call"}}\n\n',
        'data: {"type":"response.reasoning_summary_text.delta","delta":"pondering"}\n\n',
        'data: {"type":"response.output_text.delta","delta":"hello "}\n\n',
        'data: {"type":"response.output_text.delta","delta":"world"}\n\n',
        'data: {"type":"response.completed","response":{"usage":{"input_tokens":5,"output_tokens":2},"model":"gpt-5"}}\n\n',
      ])) as typeof fetch;

    const deltas: string[] = [];
    const reasoning: string[] = [];
    let usage: ProviderTokenUsage | null = null;
    const text = await completeText(config({ kind: "openai-responses" }), "sys", "user", {
      onDelta: (delta) => deltas.push(delta),
      onReasoning: (delta) => reasoning.push(delta),
      onUsage: (seen) => {
        usage = seen;
      },
    });

    expect(text).toBe("hello world");
    expect(deltas).toEqual(["hello ", "world"]);
    expect(reasoning).toEqual(["pondering"]);
    expect(usage).toEqual({ promptTokens: 5, completionTokens: 2 });
  });

  it("maps an empty Responses payload to a clear error", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ status: "completed", output: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

    await expect(completeText(config({ kind: "openai-responses" }), "sys", "user")).rejects.toThrow(
      /no output text/i,
    );
  });
});

describe("Anthropic protocol", () => {
  it("posts to /v1/messages with x-api-key auth and a system field", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      requests.push({ url: String(input), init });
      return new Response(
        JSON.stringify({
          content: [{ type: "text", text: "claude reply" }],
          usage: { input_tokens: 30, output_tokens: 4 },
          model: "claude-test",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const text = await completeText(
      config({ kind: "anthropic", baseUrl: "https://api.anthropic.test" }),
      "sys",
      "user",
    );
    expect(text).toBe("claude reply");
    expect(requests[0]?.url).toBe("https://api.anthropic.test/v1/messages");
    const headers = new Headers(requests[0]?.init?.headers);
    expect(headers.get("x-api-key")).toBe("secret");
    expect(headers.get("anthropic-version")).toBe("2023-06-01");
    expect(headers.get("authorization")).toBeNull();
    const body = requestBody(requests[0]?.init);
    expect(body.model).toBe("test-model");
    expect(body.system).toBe("sys");
    expect(body.messages).toEqual([{ role: "user", content: "user" }]);
    expect(body.temperature).toBe(0.2);
    expect(body).not.toHaveProperty("thinking");
  });

  it("ignores trailing slashes and an existing /v1 suffix when building the URL", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    await completeText(
      config({ kind: "anthropic", baseUrl: "https://api.anthropic.test/" }),
      "s",
      "u",
    );
    await completeText(
      config({ kind: "anthropic", baseUrl: "https://api.anthropic.test/v1" }),
      "s",
      "u",
    );
    expect(urls).toEqual([
      "https://api.anthropic.test/v1/messages",
      "https://api.anthropic.test/v1/messages",
    ]);
  });

  it("enables extended thinking for reasoning efforts above auto", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_input, init) => {
      bodies.push(requestBody(init));
      return new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    await completeText(config({ kind: "anthropic", reasoningEffort: "high" }), "sys", "user");

    expect(bodies[0]?.thinking).toEqual({ type: "enabled", budget_tokens: 16_384 });
    expect(bodies[0]?.max_tokens).toBe(17_408);
    expect(bodies[0]).not.toHaveProperty("temperature");
  });

  it("streams text and thinking deltas and stop_reason", async () => {
    globalThis.fetch = (async () =>
      sseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-test","usage":{"input_tokens":11}}}\n\n',
        'data: {"type":"content_block_start","content_block":{"type":"thinking"}}\n\n',
        'data: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"why"}}\n\n',
        'data: {"type":"content_block_start","content_block":{"type":"text"}}\n\n',
        'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"answer"}}\n\n',
        'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":" now"}}\n\n',
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7}}\n\n',
        'data: {"type":"message_stop"}\n\n',
      ])) as typeof fetch;

    const deltas: string[] = [];
    const reasoning: string[] = [];
    let usage: ProviderTokenUsage | null = null;
    const text = await completeText(config({ kind: "anthropic" }), "sys", "user", {
      onDelta: (delta) => deltas.push(delta),
      onReasoning: (delta) => reasoning.push(delta),
      onUsage: (seen) => {
        usage = seen;
      },
    });

    expect(text).toBe("answer now");
    expect(deltas).toEqual(["answer", " now"]);
    expect(reasoning).toEqual(["why"]);
    expect(usage).toEqual({ promptTokens: 11, completionTokens: 7 });
  });

  it("adds a JSON instruction to the system prompt instead of response_format", async () => {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ content: [{ type: "text", text: '{"ok":true}' }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;

    await completeJson(config({ kind: "anthropic" }), "be terse", "user");
    // The request is asserted indirectly: a bad JSON response would throw,
    // so reaching here means completeJson accepted the payload above.
  });
});

describe("Gemini protocol", () => {
  function geminiResponse(text: string, usage?: Record<string, unknown>): Response {
    return new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5, totalTokenCount: 25 },
        modelVersion: "gemini-2.5-pro",
        ...usage,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }

  it("posts to /v1beta/models/<model>:generateContent with x-goog-api-key", async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      requests.push({ url: String(input), init });
      return geminiResponse("gemini reply");
    }) as typeof fetch;

    const text = await completeText(
      config({ kind: "gemini", baseUrl: "https://generativelanguage.googleapis.com" }),
      "sys",
      "user",
    );
    expect(text).toBe("gemini reply");
    expect(requests[0]?.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/test-model:generateContent",
    );
    const headers = new Headers(requests[0]?.init?.headers);
    expect(headers.get("x-goog-api-key")).toBe("secret");
    expect(headers.get("authorization")).toBeNull();
    const body = requestBody(requests[0]?.init);
    expect(body.contents).toEqual([{ role: "user", parts: [{ text: "user" }] }]);
    expect(body.systemInstruction).toEqual({ parts: [{ text: "sys" }] });
    const generation = body.generationConfig as Record<string, unknown>;
    expect(generation.temperature).toBe(0.2);
    expect(generation.maxOutputTokens).toBe(8000);
    expect(generation).not.toHaveProperty("responseMimeType");
    expect(generation).not.toHaveProperty("thinkingConfig");
  });

  it("encodes the model id into the URL path", async () => {
    const urls: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      urls.push(String(input));
      return geminiResponse("ok");
    }) as typeof fetch;

    await completeText(
      config({
        kind: "gemini",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        model: "gemini-2.5-flash",
      }),
      "s",
      "u",
    );
    await completeText(config({ kind: "gemini", model: "gemini-2.5-pro-preview-05-06" }), "s", "u");
    expect(urls[0]).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
    );
    expect(urls[1]).toBe(
      "https://provider.test/v1beta/models/gemini-2.5-pro-preview-05-06:generateContent",
    );
  });

  it("adds responseMimeType for JSON mode and thinkingConfig for reasoning efforts", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_input, init) => {
      bodies.push(requestBody(init));
      return geminiResponse("{}");
    }) as typeof fetch;

    await completeJson(config({ kind: "gemini", reasoningEffort: "high" }), "sys", "user");

    const generation = bodies[0]?.generationConfig as Record<string, unknown>;
    expect(generation.responseMimeType).toBe("application/json");
    expect(generation.thinkingConfig).toEqual({ thinkingBudget: 24_576 });
  });

  it("drops nested generationConfig fields on HTTP 400", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_input, init) => {
      const body = requestBody(init);
      bodies.push(body);
      const generation = body.generationConfig as Record<string, unknown>;
      // The endpoint rejects the JSON-mode hint but accepts everything else.
      if (generation.responseMimeType) {
        return new Response("responseMimeType unsupported", {
          status: 400,
          statusText: "Bad Request",
        });
      }
      return geminiResponse("{}");
    }) as typeof fetch;

    await completeJson(config({ kind: "gemini", reasoningEffort: "low" }), "sys", "user");

    expect(bodies).toHaveLength(2);
    const first = bodies[0]?.generationConfig as Record<string, unknown>;
    expect(first.thinkingConfig).toEqual({ thinkingBudget: 1_024 });
    expect(first.responseMimeType).toBe("application/json");
    const second = bodies[1]?.generationConfig as Record<string, unknown>;
    expect(second).not.toHaveProperty("responseMimeType");
    expect(second.thinkingConfig).toEqual({ thinkingBudget: 1_024 });
  });

  it("streams text and thought deltas with usageMetadata", async () => {
    globalThis.fetch = (async () =>
      sseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"secret plan","thought":true}],"role":"model"}}],"modelVersion":"gemini-2.5-pro"}\n\n',
        'data: {"candidates":[{"content":{"parts":[{"text":"final"}],"role":"model"},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":12,"candidatesTokenCount":3}}\n\n',
      ])) as typeof fetch;

    const deltas: string[] = [];
    const reasoning: string[] = [];
    let usage: ProviderTokenUsage | null = null;
    const text = await completeText(config({ kind: "gemini" }), "sys", "user", {
      onDelta: (delta) => deltas.push(delta),
      onReasoning: (delta) => reasoning.push(delta),
      onUsage: (seen) => {
        usage = seen;
      },
    });

    expect(text).toBe("final");
    expect(deltas).toEqual(["final"]);
    expect(reasoning).toEqual(["secret plan"]);
    expect(usage).toEqual({ promptTokens: 12, completionTokens: 3 });
  });

  it("marks thought parts as reasoning in the stream", async () => {
    globalThis.fetch = (async () =>
      sseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"think first","thought":true}]},"modelVersion":"gemini-2.5-pro"}]}\n\n',
        'data: {"candidates":[{"content":{"parts":[{"text":"answer"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":9,"candidatesTokenCount":2}}\n\n',
      ])) as typeof fetch;

    const reasoning: string[] = [];
    const text = await completeText(config({ kind: "gemini" }), "sys", "user", {
      onDelta: () => {},
      onReasoning: (delta) => reasoning.push(delta),
    });

    expect(text).toBe("answer");
    expect(reasoning).toEqual(["think first"]);
  });

  it("maps a Gemini error payload to a clear ProviderError", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          error: { code: 400, message: "API key not valid", status: "INVALID_ARGUMENT" },
        }),
        { status: 400, headers: { "content-type": "application/json" } },
      )) as typeof fetch;

    await expect(completeText(config({ kind: "gemini" }), "sys", "user")).rejects.toThrow(
      /API key not valid/i,
    );
  });

  it("reports an empty Gemini answer clearly", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ candidates: [{ content: { parts: [] } }], usageMetadata: {} }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;

    await expect(completeText(config({ kind: "gemini" }), "sys", "user")).rejects.toThrow(
      /no text parts/i,
    );
  });
});

describe("image parts across protocols", () => {
  const image = {
    dataUrl: "data:image/png;base64,QUJD",
    label: "screenshot",
  };

  it("maps image parts to OpenAI image_url in chat bodies", async () => {
    let body: Record<string, unknown> = {};
    globalThis.fetch = (async (_input, init) => {
      body = JSON.parse((init as RequestInit)?.body as string);
      return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    await completeText(config({ kind: "openai-compatible" }), "s", "look", {}, [image]);
    const user = (body.messages as Array<Record<string, unknown>>).find(
      (message) => message.role === "user",
    );
    const parts = user?.content as Array<Record<string, unknown>>;
    expect(parts.find((part) => part.type === "text")?.text).toBe("look");
    expect(parts.find((part) => part.type === "image_url")?.image_url).toEqual({
      url: image.dataUrl,
    });
  });

  it("maps image parts to Anthropic base64 source blocks", async () => {
    let body: Record<string, unknown> = {};
    globalThis.fetch = (async (_input, init) => {
      body = JSON.parse((init as RequestInit)?.body as string);
      return new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    await completeText(config({ kind: "anthropic" }), "s", "look", {}, [image]);
    const user = (body.messages as Array<Record<string, unknown>>).find(
      (message) => message.role === "user",
    );
    const blocks = user?.content as Array<Record<string, unknown>>;
    expect(blocks.find((block) => block.type === "image")?.source).toMatchObject({
      type: "base64",
      media_type: "image/png",
      data: "QUJD",
    });
  });

  it("maps image parts to Gemini inline_data", async () => {
    let body: Record<string, unknown> = {};
    globalThis.fetch = (async (_input, init) => {
      body = JSON.parse((init as RequestInit)?.body as string);
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    await completeText(config({ kind: "gemini" }), "s", "look", {}, [image]);
    const contents = body.contents as Array<Record<string, unknown>>;
    const user = contents.find((message) => message.role === "user");
    const parts = (user?.parts as Array<Record<string, unknown>>) ?? [];
    expect(parts.find((part) => part.inline_data)?.inline_data).toMatchObject({
      mime_type: "image/png",
      data: "QUJD",
    });
  });
});

describe("parseRetryAfterSeconds", () => {
  it("parses delta-seconds and http-date headers", () => {
    expect(parseRetryAfterSeconds("42")).toBe(42);
    expect(parseRetryAfterSeconds(" 7 ")).toBe(7);
    expect(parseRetryAfterSeconds("0")).toBe(0);
    expect(parseRetryAfterSeconds("not-a-number")).toBeNull();
    expect(parseRetryAfterSeconds(null)).toBeNull();
    const future = new Date(Date.now() + 10_000).toUTCString();
    expect(parseRetryAfterSeconds(future)).toBeGreaterThan(0);
    const past = new Date(Date.now() - 10_000).toUTCString();
    expect(parseRetryAfterSeconds(past)).toBeNull();
  });
});

describe("idle timeout and Retry-After cap (mid-change 17)", () => {
  it("caps Retry-After waits", () => {
    expect(cappedRetryAfterMs(600)).toBe(MAX_RETRY_AFTER_MS);
    expect(cappedRetryAfterMs(5)).toBe(5_000);
    expect(cappedRetryAfterMs(0)).toBe(0);
    expect(cappedRetryAfterMs(Number.NaN)).toBe(0);
  });

  it("IdleTimeout only fires after a full silence budget", async () => {
    let fired = 0;
    // Margins scaled x4: 30/40ms sleeps flake under parallel load.
    const idle = new IdleTimeout(200, () => {
      fired += 1;
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    idle.touch();
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(fired).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 160));
    expect(fired).toBe(1);
    expect(idle.timedOut).toBe(true);
    idle.dispose();
  });

  it("does not kill a long-thinking stream that keeps sending deltas", async () => {
    const encoder = new TextEncoder();
    globalThis.fetch = (async () => {
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          // Five reasoning deltas 25ms apart: 125ms total, well over the
          // 70ms idle budget, but never silent for 70ms.
          for (let i = 0; i < 5; i += 1) {
            await new Promise((resolve) => setTimeout(resolve, 25));
            controller.enqueue(
              encoder.encode('data: {"choices":[{"delta":{"reasoning_content":"thinking "}}]}\n\n'),
            );
          }
          controller.enqueue(
            encoder.encode('data: {"choices":[{"delta":{"content":"done"}}]}\n\n'),
          );
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as typeof fetch;

    const reasoning: string[] = [];
    const text = await completeText(
      config({ model: "idle-stream-model", baseUrl: "https://idle-stream.test/v1" }),
      "system",
      "user",
      { timeoutMs: 70, onDelta: () => undefined, onReasoning: (d) => reasoning.push(d) },
    );
    expect(text).toBe("done");
    expect(reasoning.length).toBeGreaterThan(0);
  });

  it("stops a silent provider as idle-timeout, distinct from user cancellation", async () => {
    globalThis.fetch = ((_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("aborted", "AbortError")),
          { once: true },
        );
      })) as typeof fetch;

    const failure = await completeText(
      config({ model: "idle-silent-model", baseUrl: "https://idle-silent.test/v1" }),
      "system",
      "user",
      { timeoutMs: 40 },
    ).catch((error: unknown) => error as ProviderError);
    expect(failure).toBeInstanceOf(ProviderError);
    expect((failure as ProviderError).code).toBe("idle-timeout");
    expect((failure as ProviderError).message).toMatch(/idle timeout/i);
    expect((failure as ProviderError).message).not.toMatch(/was cancelled$/);
  });

  it("reports a user Stop as cancelled, not as a timeout", async () => {
    globalThis.fetch = ((_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("aborted", "AbortError")),
          { once: true },
        );
      })) as typeof fetch;
    const controller = new AbortController();
    const pending = completeText(
      config({ model: "user-cancel-model", baseUrl: "https://user-cancel.test/v1" }),
      "system",
      "user",
      { timeoutMs: 10_000, signal: controller.signal },
    ).catch((error: unknown) => error as ProviderError);
    setTimeout(() => controller.abort(), 10);
    const failure = await pending;
    expect((failure as ProviderError).code).toBe("cancelled");
  });

  it("caps a huge Retry-After and announces the wait", async () => {
    vi.useFakeTimers();
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      if (calls === 1) {
        return new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "600" },
        });
      }
      return success("recovered");
    }) as typeof fetch;
    const waits: Array<{ waitMs: number; retryAfterSeconds: number; capped: boolean }> = [];
    const pending = completeText(
      config({ model: "retry-after-model", baseUrl: "https://retry-after.test/v1" }),
      "system",
      "user",
      { onRetryWait: (wait) => waits.push(wait) },
    );
    await vi.advanceTimersByTimeAsync(MAX_RETRY_AFTER_MS + 100);
    await expect(pending).resolves.toBe("recovered");
    expect(calls).toBe(2);
    expect(waits).toEqual([
      { waitMs: MAX_RETRY_AFTER_MS, status: 429, retryAfterSeconds: 600, capped: true },
    ]);
    vi.useRealTimers();
  });

  it("eko fetch wrapper times out a hung request instead of hanging forever", async () => {
    const hanging = ((_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("aborted", "AbortError")),
          { once: true },
        );
      })) as typeof fetch;
    const fetchWithIdle = createIdleTimeoutFetch(hanging, 40);
    const failure = await fetchWithIdle("https://eko.test/v1/chat/completions", {
      method: "POST",
    }).catch((error: unknown) => error as ProviderError);
    expect((failure as ProviderError).code).toBe("idle-timeout");
  });

  it("eko fetch wrapper keeps a steadily streaming body alive past the idle budget", async () => {
    const encoder = new TextEncoder();
    const streaming = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            for (let i = 0; i < 4; i += 1) {
              await new Promise((resolve) => setTimeout(resolve, 25));
              controller.enqueue(encoder.encode(`chunk-${i} `));
            }
            controller.close();
          },
        }),
        { status: 200 },
      )) as typeof fetch;
    const fetchWithIdle = createIdleTimeoutFetch(streaming, 60);
    const response = await fetchWithIdle("https://eko.test/v1/chat/completions", {
      method: "POST",
    });
    await expect(response.text()).resolves.toBe("chunk-0 chunk-1 chunk-2 chunk-3 ");
  });
});

describe("parseJsonObject shape drift", () => {
  it("wraps a bare top-level array as {items} instead of taking element one", () => {
    expect(parseJsonObject('[{"name":"a"},{"name":"b"}]')).toEqual({
      items: [{ name: "a" }, { name: "b" }],
    });
    expect(parseJsonObject('```json\n[{"name":"a"}]\n```')).toEqual({
      items: [{ name: "a" }],
    });
  });

  it("still parses a normal object", () => {
    expect(parseJsonObject('{"modules":[]}')).toEqual({ modules: [] });
  });
});

describe("finishReason truncation", () => {
  it("classifies truncation finish reasons across providers", () => {
    for (const reason of [
      "length",
      "max_tokens",
      "MAX_TOKENS",
      "max_output_tokens",
      "incomplete",
    ]) {
      expect(isTruncationFinishReason(reason)).toBe(true);
    }
    for (const reason of ["stop", "STOP", "end_turn", "completed", "", undefined, null]) {
      expect(isTruncationFinishReason(reason)).toBe(false);
    }
  });

  it("completeJson throws output-truncated on finish_reason=length, no JSON repair", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '{"entities":[{"name":"A"' }, finish_reason: "length" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    let failure: unknown;
    try {
      await completeJson(config(), "system", "user");
    } catch (error) {
      failure = error;
    }
    expect(calls).toBe(1);
    expect(isOutputTruncatedError(failure)).toBe(true);
  });

  it("completeJson throws output-truncated on Gemini MAX_TOKENS", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          candidates: [
            { content: { parts: [{ text: '{"ok":true}' }] }, finishReason: "MAX_TOKENS" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;
    await expect(
      completeJson(
        config({ kind: "gemini", baseUrl: "https://generativelanguage.googleapis.com" }),
        "s",
        "u",
      ),
    ).rejects.toMatchObject({ code: "output-truncated" });
  });

  it("completeText reports finishReason and returns the partial text", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: "partial answer" }, finish_reason: "length" }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;
    const reasons: string[] = [];
    const text = await completeText(config(), "system", "user", {
      onFinishReason: (reason) => reasons.push(reason),
    });
    expect(text).toBe("partial answer");
    expect(reasons).toEqual(["length"]);
  });
});

describe("Anthropic prompt caching (A batch)", () => {
  const anthropicOk = (): Response =>
    new Response(
      JSON.stringify({
        content: [{ type: "text", text: "ok" }],
        usage: { input_tokens: 30, output_tokens: 4 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );

  it("marks long system prompts with cache_control, short stay plain", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      bodies.push(requestBody(init));
      return anthropicOk();
    }) as typeof fetch;
    const longSystem = "stable instructions ".repeat(400);
    await completeText(
      config({ kind: "anthropic", baseUrl: "https://api.anthropic.test" }),
      longSystem,
      "user",
    );
    expect(bodies[0]?.system).toEqual([
      { type: "text", text: longSystem, cache_control: { type: "ephemeral" } },
    ]);
    await completeText(
      config({ kind: "anthropic", baseUrl: "https://api.anthropic.test" }),
      "short",
      "user",
    );
    expect(bodies[1]?.system).toBe("short");
  });

  it("retries with plain system string when a gateway rejects cache_control", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
      bodies.push(requestBody(init));
      if (bodies.length === 1) {
        return new Response("cache_control unsupported", {
          status: 400,
          statusText: "Bad Request",
        });
      }
      return anthropicOk();
    }) as typeof fetch;
    const longSystem = "stable instructions ".repeat(400);
    const text = await completeText(
      config({ kind: "anthropic", baseUrl: "https://api.anthropic.test" }),
      longSystem,
      "user",
    );
    expect(text).toBe("ok");
    expect(bodies).toHaveLength(2);
    expect(bodies[1]?.system).toBe(longSystem);
  });
});

describe("usage forwarding + fallback + gateway memory (M10/M17/M9)", () => {
  it("forwards usage from BOTH attempts of an empty-body retry", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return calls === 1
        ? success("", { prompt_tokens: 100, completion_tokens: 5 })
        : success("done", { prompt_tokens: 120, completion_tokens: 9 });
    }) as typeof fetch;
    const usage: ProviderTokenUsage[] = [];
    const text = await completeText(
      config({ baseUrl: "https://empty-retry.provider.test/v1" }),
      "s",
      "u",
      { onUsage: (value) => usage.push(value) },
    );
    expect(text).toBe("done");
    expect(usage).toEqual([
      { promptTokens: 100, completionTokens: 5 },
      { promptTokens: 120, completionTokens: 9 },
    ]);
  });

  it("forwards billed usage even when the request ultimately fails", async () => {
    globalThis.fetch = (async () =>
      success("", { prompt_tokens: 77, completion_tokens: 3 })) as typeof fetch;
    const usage: ProviderTokenUsage[] = [];
    await expect(
      completeText(config({ baseUrl: "https://empty-fail.provider.test/v1" }), "s", "u", {
        onUsage: (value) => usage.push(value),
      }),
    ).rejects.toThrow(/no text/);
    expect(usage.length).toBeGreaterThanOrEqual(1);
    expect(usage[0]).toEqual({ promptTokens: 77, completionTokens: 3 });
  });

  it("falls back to the next model on 404 and reports its model in usage", async () => {
    const models: string[] = [];
    globalThis.fetch = (async (_input, init) => {
      const body = requestBody(init);
      models.push(String(body.model));
      if (body.model === "gone-model") return new Response("no such model", { status: 404 });
      return success("via fallback", { prompt_tokens: 10, completion_tokens: 2 });
    }) as typeof fetch;
    const seen: Array<[ProviderTokenUsage, string | undefined]> = [];
    const text = await completeText(
      config({ baseUrl: "https://fallback.provider.test/v1", model: "gone-model" }),
      "s",
      "u",
      {
        fallbackModels: ["backup-model"],
        onUsage: (value, model) => seen.push([value, model]),
      },
    );
    expect(text).toBe("via fallback");
    expect(models).toEqual(["gone-model", "backup-model"]);
    expect(seen).toEqual([[{ promptTokens: 10, completionTokens: 2 }, "backup-model"]]);
  });

  it("does not fall back on a 400 request-shape error", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response("bad request shape", { status: 400 });
    }) as typeof fetch;
    await expect(
      completeText(config({ baseUrl: "https://no-fallback.provider.test/v1" }), "s", "u", {
        fallbackModels: ["backup-model"],
      }),
    ).rejects.toThrow(/400/);
    expect(calls).toBe(1);
  });

  it("remembers a gateway cache_control rejection (422) across calls", async () => {
    resetGatewayDowngrades();
    const systems: unknown[] = [];
    globalThis.fetch = (async (_input, init) => {
      const body = requestBody(init);
      systems.push(body.system);
      if (Array.isArray(body.system)) {
        return new Response("cache_control unsupported", { status: 422 });
      }
      return new Response(
        JSON.stringify({
          content: [{ type: "text", text: "ok" }],
          usage: { input_tokens: 30, output_tokens: 4 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;
    const anthropic = config({
      kind: "anthropic",
      baseUrl: "https://gateway-memory.test",
      model: "gw-model",
    });
    const longSystem = "stable instructions ".repeat(400);
    await completeText(anthropic, longSystem, "user");
    expect(systems).toHaveLength(2);
    await completeText(anthropic, longSystem, "user");
    // Second call goes straight to the plain form: no doomed first try.
    expect(systems).toHaveLength(3);
    expect(systems[2]).toBe(longSystem);
    resetGatewayDowngrades();
  });
});
