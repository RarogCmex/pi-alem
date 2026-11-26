/**
 * Wire-format tests — the highest-value suite in the plugin.
 *
 * These drive pi's REAL adapter (the same `openAICompletionsApi()` `index.ts`
 * registers) and capture the outgoing body through `onPayload`. Nothing
 * touches the network: `fetch` is a stub that records the URL and throws.
 * Every compat flag in models.ts exists to change these bytes, and a wrong pin
 * fails only at runtime against a paid API.
 *
 * Alem-specific claims under test (measured 2026-11-26, probe c089/c090/c092):
 * `reasoning_effort` and `thinking` are answered 400 UnsupportedParamsError,
 * so with `reasoning: false` on every model NO thinking field may appear on the
 * wire at ANY level — the body must be byte-identical across all levels. The
 * payloads are JSON round-tripped before asserting: pi assigns literal
 * `undefined` to several fields, so `key in body` would lie about the wire.
 */

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import type { Model, ThinkingLevel, Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { CATALOG } from "../catalog.ts";
import { DEFAULT_BASE_URL, entryToModel, type GatewayApi } from "../models.ts";
import { context, model } from "./helpers.ts";

const chatApi = openAICompletionsApi();

const weatherTool: Tool = {
  name: "get_weather",
  description: "Look up the weather for a city.",
  parameters: Type.Object({ city: Type.String({ description: "City name" }) }),
};

const ALL_LEVELS: (ThinkingLevel | undefined)[] = [
  undefined,
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

let requestedUrl: string | undefined;
let requestedAuth: string | undefined;

async function capture(
  target: Model<GatewayApi>,
  options: { reasoning?: ThinkingLevel; maxTokens?: number; tools?: Tool[] } = {},
): Promise<Record<string, any>> {
  let payload: Record<string, any> | undefined;
  const stream = chatApi.streamSimple(target, context({ tools: options.tools }), {
    apiKey: "sk-alem_test_key_not_real",
    reasoning: options.reasoning,
    maxTokens: options.maxTokens,
    onPayload: (body) => {
      payload = body as Record<string, any>;
    },
    fetch: ((url: any, init: any) => {
      requestedUrl = String(url);
      requestedAuth = new Headers(init?.headers).get("authorization") ?? undefined;
      throw new Error("network blocked by test");
    }) as unknown as typeof fetch,
  });
  for await (const event of stream) {
    if (event.type === "error" || event.type === "done") break;
  }
  assert.ok(payload, "completions adapter never built a request payload");
  return JSON.parse(JSON.stringify(payload));
}

describe("chat surface request shape (measured 2026-11-26)", () => {
  test("posts to {base}/chat/completions with the bearer key", async () => {
    await capture(model("qwen3-6"));
    assert.equal(requestedUrl, "https://llm.alem.ai/v1/chat/completions");
    assert.equal(requestedAuth, "Bearer sk-alem_test_key_not_real");
  });

  test("uses max_tokens (the field the gateway validates), never max_completion_tokens", async () => {
    const body = await capture(model("alemllm"), { maxTokens: 512 });
    assert.equal(body.max_tokens, 512);
    assert.ok(!("max_completion_tokens" in body));
  });

  test("every catalog id is sent verbatim as model (case-sensitive routing)", async () => {
    for (const entry of CATALOG) {
      const body = await capture(entryToModel(entry, DEFAULT_BASE_URL));
      assert.equal(body.model, entry.id);
    }
  });

  test("stream is requested and the standard chat fields are present", async () => {
    const body = await capture(model("qwen3-6"));
    assert.equal(body.stream, true);
    assert.ok(Array.isArray(body.messages));
    assert.equal(body.messages.at(-1).role, "user");
  });

  test("tools pass through in the OpenAI shape", async () => {
    const body = await capture(model("qwen3-6"), { tools: [weatherTool] });
    assert.equal(body.tools[0].type, "function");
    assert.equal(body.tools[0].function.name, "get_weather");
  });
});

describe("no thinking field at ANY level — the gateway 400s on reasoning_effort/thinking", () => {
  for (const entry of CATALOG) {
    test(`${entry.id}: byte-identical body across undefined + all six levels`, async () => {
      const target = entryToModel(entry, DEFAULT_BASE_URL);
      const bodies: string[] = [];
      for (const level of ALL_LEVELS) {
        const body = await capture(target, { reasoning: level, maxTokens: 64 });
        assert.ok(!("reasoning_effort" in body), `${entry.id}/${level}: reasoning_effort leaked`);
        assert.ok(!("thinking" in body), `${entry.id}/${level}: thinking leaked`);
        assert.ok(!("chat_template_kwargs" in body), `${entry.id}/${level}: chat_template_kwargs leaked`);
        bodies.push(JSON.stringify(body));
      }
      assert.equal(new Set(bodies).size, 1, `${entry.id}: body changed with thinking level`);
    });
  }
});

describe("recorded 200 body parses (bounded generation, probe c085/c091)", () => {
  async function runSse(target: Model<GatewayApi>, chunks: unknown[]) {
    const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
    const stream = chatApi.streamSimple(target, context(), {
      apiKey: "sk-alem_test_key_not_real",
      fetch: (async () =>
        new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        })) as unknown as typeof fetch,
    });
    const events: any[] = [];
    for await (const event of stream) events.push(event);
    return events;
  }

  test("qwen3-6: reasoning_content becomes a thinking block even with reasoning:false", async () => {
    const events = await runSse(model("qwen3-6"), [
      {
        id: "chatcmpl-x",
        object: "chat.completion.chunk",
        choices: [
          {
            index: 0,
            delta: { role: "assistant", reasoning_content: "thinking…" },
            finish_reason: null,
          },
        ],
      },
      {
        id: "chatcmpl-x",
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 56, completion_tokens: 8, total_tokens: 64 },
      },
    ]);
    const done = events.find((e) => e.type === "done");
    assert.ok(done, "no done event");
    const kinds = done.message.content.map((b: any) => b.type);
    assert.deepEqual(kinds, ["thinking", "text"]);
    assert.equal(done.message.stopReason, "stop");
    assert.equal(done.message.usage.input, 56);
    assert.equal(done.message.usage.output, 8);
  });

  test("alemllm: plain content, no reasoning field needed", async () => {
    const events = await runSse(model("alemllm"), [
      {
        id: "cmpl-x",
        object: "chat.completion.chunk",
        choices: [
          { index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: "stop" },
        ],
        usage: { prompt_tokens: 13, completion_tokens: 2, total_tokens: 15 },
      },
    ]);
    const done = events.find((e) => e.type === "done");
    assert.deepEqual(done.message.content.map((b: any) => b.type), ["text"]);
    assert.equal(done.message.content[0].text, "OK");
  });

  test("recorded error body surfaces as an error event with the composed message", async () => {
    const { CHAT_403_SCOPE_QWEN } = await import("./fixtures.ts");
    const stream = chatApi.streamSimple(model("qwen3-6"), context(), {
      apiKey: "sk-alem_test_key_not_real",
      fetch: (async () =>
        new Response(CHAT_403_SCOPE_QWEN, {
          status: 403,
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch,
    });
    const events: any[] = [];
    for await (const event of stream) events.push(event);
    const err = events.find((e) => e.type === "error");
    assert.ok(err, "no error event");
    assert.ok(err.error.errorMessage.startsWith("403: "));
    assert.ok(err.error.errorMessage.includes("key_model_access_denied"));
  });
});
