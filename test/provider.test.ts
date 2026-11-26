/**
 * Provider assembly: the createProvider wiring, the login-time grant
 * sentence, and the zero-inference listing-only validation — all against
 * injected fetch stubs.
 */

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { openAICompletionsApi } from "@earendil-works/pi-ai";
import type { Provider } from "@earendil-works/pi-ai";
import {
  API_KEY_AUTH_NAME,
  API_KEY_ENV_VAR,
  alemApiKeyAuth,
  buildAlemProvider,
  describeGrant,
} from "../provider.ts";
import { CATALOG } from "../catalog.ts";
import { DEFAULT_BASE_URL, PROVIDER_ID } from "../models.ts";
import {
  CHAT_401_BAD_KEY,
  CHAT_401_NO_KEY,
  MODELS_LISTING_KEY1_QWEN,
} from "./fixtures.ts";

function stubFetch(status: number, body: string): typeof fetch {
  return (async () =>
    new Response(body, { status, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
}

describe("buildAlemProvider wiring", () => {
  function build(): Provider<any> {
    return buildAlemProvider(openAICompletionsApi() as any, DEFAULT_BASE_URL);
  }

  test("id/name/baseUrl, curated baseline, chat-only api map, fetchModels present", () => {
    const provider = build();
    assert.equal(provider.id, PROVIDER_ID);
    assert.equal(provider.id, "alem");
    assert.equal(provider.name, "Alem Plus");
    assert.equal(provider.baseUrl, DEFAULT_BASE_URL);
    const models = provider.getModels();
    assert.equal(models.length, CATALOG.length);
    for (const m of models) {
      assert.equal(m.provider, "alem");
      assert.equal(m.api, "openai-completions");
      assert.equal(m.baseUrl, DEFAULT_BASE_URL);
    }
    assert.ok(typeof provider.refreshModels === "function", "fetchModels surfaces as refreshModels");
    assert.ok(provider.auth.apiKey, "/login must be offered");
  });

  test("every model pins openai-completions — the only registered adapter (fail closed)", () => {
    for (const m of build().getModels()) assert.equal(m.api, "openai-completions");
  });

  test("baseUrl default is re-resolved, not hardcoded at import", () => {
    const provider = buildAlemProvider(openAICompletionsApi() as any);
    assert.equal(provider.baseUrl, resolveEnvDefault());
  });
});

function resolveEnvDefault(): string {
  return process.env.ALEM_BASE_URL?.trim().replace(/\/+$/, "") || DEFAULT_BASE_URL;
}

describe("describeGrant — the login-time sentence", () => {
  test("one granted id → names it and the 403 consequence", () => {
    const out = describeGrant(MODELS_LISTING_KEY1_QWEN);
    assert.ok(out.message.includes("1 model"));
    assert.ok(out.message.includes("qwen3-6"));
    assert.ok(out.message.includes("403"));
  });

  test("empty listing → says the grant is empty", () => {
    assert.ok(describeGrant('{"data":[]}').message.includes("no ids"));
  });

  test("non-JSON → saves with a pointer to pi auth check", () => {
    assert.ok(describeGrant("<html>").message.includes("did not answer JSON"));
  });
});

describe("alemApiKeyAuth — listing-only zero-inference validation", () => {
  test("env var and auth name", () => {
    assert.equal(API_KEY_ENV_VAR, "ALEM_API_KEY");
    assert.equal(API_KEY_AUTH_NAME, "Alem API key");
  });

  function fakeInteraction() {
    const notifications: string[] = [];
    let promptAnswer = "  sk-test-key \n";
    return {
      notifications,
      signal: new AbortController().signal,
      notify: (n: { message: string }) => void notifications.push(n.message),
      prompt: async () => promptAnswer,
      setAnswer(answer: string) {
        promptAnswer = answer;
      },
    };
  }

  test("200 listing → key saved, grant sentence shown", async () => {
    const auth = alemApiKeyAuth(stubFetch(200, MODELS_LISTING_KEY1_QWEN), () => DEFAULT_BASE_URL);
    const interaction = fakeInteraction();
    const result = await auth.login!(interaction as any);
    assert.deepEqual(result, { type: "api_key", key: "sk-test-key" });
    assert.ok(interaction.notifications.some((n) => n.includes("qwen3-6")));
  });

  test("401 token_not_found_in_db → rejected with the platform pointer", async () => {
    const auth = alemApiKeyAuth(stubFetch(401, CHAT_401_BAD_KEY), () => DEFAULT_BASE_URL);
    await assert.rejects(
      () => auth.login!(fakeInteraction() as any),
      /Alem rejected this key \(HTTP 401\).*alem\.ai/s,
    );
  });

  test("401 'No api key passed in.' on the listing path is NOT a credential verdict — key saved", async () => {
    // Measured: {origin}/v1/models without bearer middleware answers exactly
    // this sentence; treating it as a bad key would lock out a valid key.
    const auth = alemApiKeyAuth(stubFetch(401, CHAT_401_NO_KEY), () => DEFAULT_BASE_URL);
    const result = await auth.login!(fakeInteraction() as any);
    assert.deepEqual(result, { type: "api_key", key: "sk-test-key" });
  });

  test("network failure → key saved anyway (never half-check, never over-reject)", async () => {
    const failing = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const auth = alemApiKeyAuth(failing, () => DEFAULT_BASE_URL);
    const result = await auth.login!(fakeInteraction() as any);
    assert.deepEqual(result, { type: "api_key", key: "sk-test-key" });
  });

  test("empty entry → throws before any network call", async () => {
    const auth = alemApiKeyAuth(stubFetch(200, MODELS_LISTING_KEY1_QWEN), () => DEFAULT_BASE_URL);
    const interaction = fakeInteraction();
    interaction.setAnswer("   ");
    await assert.rejects(() => auth.login!(interaction as any), /No API key entered/);
  });

  test("resolve trims stored keys and passes them through", async () => {
    const auth = alemApiKeyAuth(stubFetch(200, "{}"), () => DEFAULT_BASE_URL);
    const resolved = await auth.resolve!({
      ctx: { env: (name: string) => process.env[name] } as any,
      credential: { type: "api_key", key: " sk-stored \n" },
      signal: new AbortController().signal,
    });
    assert.equal((resolved as any)?.auth?.apiKey, "sk-stored");
    const savedEnv = process.env.ALEM_API_KEY;
    delete process.env.ALEM_API_KEY;
    try {
      const none = await auth.resolve!({
        ctx: { env: (name: string) => process.env[name] } as any,
        signal: new AbortController().signal,
      });
      assert.equal(none, undefined, "no credential and no env → not configured");
    } finally {
      if (savedEnv !== undefined) process.env.ALEM_API_KEY = savedEnv;
    }
  });
});
