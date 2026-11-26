/**
 * Fake-pi entry test: import the real extension default export with a stubbed
 * `ExtensionAPI`, assert the wiring (provider + exactly the two error hooks,
 * and NO payload hook), then drive the hooks in pi's order — message_end's
 * replacement is applied in place before turn_end sees it (pitfalls P51), so
 * `runTurn` mutates the stored object exactly like pi's
 * `_replaceMessageInPlace`.
 */

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import alemExtension from "../index.ts";
import { CHAT_401_NO_KEY, CHAT_403_SCOPE_QWEN, CHAT_429_RPM } from "./fixtures.ts";
import { clarifyAlemError } from "../errors.ts";

type Handler = (event: any, context?: any) => any;

function fakePi(): {
  pi: ExtensionAPI;
  handlers: Map<string, Handler[]>;
  providers: any[];
} {
  const handlers = new Map<string, Handler[]>();
  const providers: any[] = [];
  const pi = {
    on: (event: string, handler: Handler) => {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerProvider: (provider: any) => {
      providers.push(provider);
    },
    registerCommand: () => {},
  } as unknown as ExtensionAPI;
  return { pi, handlers, providers };
}

function run(handlers: Map<string, Handler[]>, event: string, payload: any, context?: any): any {
  const list = handlers.get(event) ?? [];
  let result: any;
  for (const handler of list) result = handler(payload, context) ?? result;
  return result;
}

/** pi's `_replaceMessageInPlace`: mutate the stored object, keep its identity. */
function replaceInPlace(target: Record<string, unknown>, replacement: Record<string, unknown>): void {
  for (const key of Object.keys(target)) delete target[key];
  Object.assign(target, replacement);
}

/** message_end → in-place replacement → turn_end, exactly as pi sequences them. */
function runTurn(
  handlers: Map<string, Handler[]>,
  rawMessage: Record<string, unknown>,
  { hasUI = true, entries = [] as unknown[] } = {},
): { message: Record<string, unknown>; turnResult: any } {
  const message = { ...rawMessage };
  const endResult = run(handlers, "message_end", { message });
  if (endResult?.message) replaceInPlace(message, endResult.message as Record<string, unknown>);
  const turnResult = run(handlers, "turn_end", { outcome: "error", message, entries }, { hasUI });
  return { message, turnResult };
}

function errorStop(errorMessage: string, provider = "alem"): Record<string, unknown> {
  return {
    role: "assistant",
    stopReason: "error",
    provider,
    errorMessage,
    content: [],
  };
}

/** pi's exact composition for a bodied error: `<status>: <unwrapped error object>`
 *  (verified against the real adapter in errors.test.ts). */
function composed(status: number, rawBody: string): string {
  const parsed = JSON.parse(rawBody) as { error?: unknown };
  return `${status}: ${JSON.stringify(parsed.error ?? rawBody)}`;
}

describe("extension wiring", () => {
  test("registers the alem provider and exactly the two error hooks — no payload hook", () => {
    const { pi, handlers, providers } = fakePi();
    alemExtension(pi);
    assert.equal(providers.length, 1);
    assert.equal(providers[0].id, "alem");
    assert.equal(providers[0].name, "Alem Plus");
    // No before_provider_request: the catalog pins reasoning:false +
    // supportsReasoningEffort:false so pi never sends the fields the gateway
    // 400s on (c089/c090/c092), and the remaining chat shapes were accepted in
    // the 2026-11-26 probe. Adding a hook must flip this assertion deliberately.
    assert.deepEqual([...handlers.keys()].sort(), ["message_end", "turn_end"]);
    // one adapter registered: every model pins openai-completions, so a model
    // mapping nowhere fails closed inside pi-ai instead of rerouting
    for (const m of providers[0].getModels()) assert.equal(m.api, "openai-completions");
  });

  test("the registered provider exposes the curated baseline and /login", () => {
    const { pi, providers } = fakePi();
    alemExtension(pi);
    const provider = providers[0];
    const ids = provider.getModels().map((m: any) => m.id);
    assert.deepEqual(ids, ["alemllm", "qwen3-6", "kazllm", "gemma4", "gpt-oss", "deepseek-ocr"]);
    assert.ok(provider.auth.apiKey?.login, "/login offered");
    assert.equal(typeof provider.refreshModels, "function");
  });
});

describe("message_end rewrite", () => {
  test("401 auth error on an alem message is rewritten in place", () => {
    const { pi, handlers } = fakePi();
    alemExtension(pi);
    const raw = composed(401, CHAT_401_NO_KEY);
    const { message } = runTurn(handlers, errorStop(raw));
    assert.ok((message.errorMessage as string).startsWith("alem: authentication failed (HTTP 401)"));
    assert.ok((message.errorMessage as string).endsWith(raw));
  });

  test("403 scope error names the granted model", () => {
    const { pi, handlers } = fakePi();
    alemExtension(pi);
    const { message } = runTurn(handlers, errorStop(composed(403, CHAT_403_SCOPE_QWEN)));
    assert.ok((message.errorMessage as string).startsWith("alem: model not granted to this key"));
    assert.ok((message.errorMessage as string).includes("qwen3-6"));
  });

  test("429 is rewritten but keeps its retryable tokens", () => {
    const { pi, handlers } = fakePi();
    alemExtension(pi);
    const raw = composed(429, CHAT_429_RPM);
    const { message } = runTurn(handlers, errorStop(raw));
    const out = message.errorMessage as string;
    assert.ok(out.startsWith("alem: rate limited (HTTP 429"));
    assert.ok(/\b429\b/.test(out) && /rate limit/i.test(out));
  });

  test("foreign-provider and non-error messages are untouched", () => {
    const { pi, handlers } = fakePi();
    alemExtension(pi);
    const raw = composed(401, CHAT_401_NO_KEY);
    const foreign = runTurn(handlers, errorStop(raw, "openai"));
    assert.equal(foreign.message.errorMessage, raw);
    const ok = runTurn(handlers, { role: "assistant", stopReason: "stop", provider: "alem", content: [] });
    assert.equal(ok.message.errorMessage, undefined);
    const user = run(handlers, "message_end", { message: { role: "user", content: "hi" } });
    assert.equal(user, undefined);
  });

  test("unclassified errors pass through unchanged", () => {
    const { pi, handlers } = fakePi();
    alemExtension(pi);
    const raw = "400: " + JSON.stringify({ message: "whatever" });
    const { message } = runTurn(handlers, errorStop(raw));
    assert.equal(message.errorMessage, raw);
  });
});

describe("turn_end persistent help (TUI only, deduped)", () => {
  test("auth error in TUI → one alem-auth-help entry; print mode (hasUI=false) → none", () => {
    const { pi, handlers } = fakePi();
    alemExtension(pi);
    const raw = composed(401, CHAT_401_NO_KEY);
    const tui = runTurn(handlers, errorStop(raw), { hasUI: true });
    const entries = tui.turnResult?.entries ?? [];
    assert.equal(entries.length, 1);
    assert.equal(entries[0].customType, "alem-auth-help");
    assert.ok(entries[0].content.includes("/login alem"));

    const print = runTurn(handlers, errorStop(raw), { hasUI: false });
    assert.equal(print.turnResult, undefined);
  });

  test("scope error → alem-scope-help; rate-limit → no entry (transient, pi retries)", () => {
    const { pi, handlers } = fakePi();
    alemExtension(pi);
    const scope = runTurn(handlers, errorStop(composed(403, CHAT_403_SCOPE_QWEN)));
    assert.equal(scope.turnResult?.entries?.[0]?.customType, "alem-scope-help");
    const rpm = runTurn(handlers, errorStop(composed(429, CHAT_429_RPM)));
    assert.equal(rpm.turnResult, undefined);
  });

  test("dedup: an existing alem-auth-help entry is not stacked", () => {
    const { pi, handlers } = fakePi();
    alemExtension(pi);
    const raw = composed(401, CHAT_401_NO_KEY);
    const existing = [{ type: "custom_message", customType: "alem-auth-help", content: "x" }];
    const again = runTurn(handlers, errorStop(raw), { entries: existing });
    assert.equal(again.turnResult, undefined);
  });

  test("successful turn → no entry", () => {
    const { pi, handlers } = fakePi();
    alemExtension(pi);
    const result = run(handlers, "turn_end", { outcome: "success", message: {}, entries: [] }, { hasUI: true });
    assert.equal(result, undefined);
  });
});

describe("errors.ts stays in sync with the composed strings", () => {
  test("clarifyAlemError agrees with the entry path", () => {
    const raw = composed(403, CHAT_403_SCOPE_QWEN);
    assert.ok(clarifyAlemError(raw)?.startsWith("alem: model not granted"));
  });
});
