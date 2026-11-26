/**
 * Catalog → pi Model conversion: the wire-shape claims (reasoning off, no
 * thinking map, max_tokens field, no reasoning-effort flag), the unpriced
 * zero-cost policy, base-URL resolution, and the family guesser for unknown
 * overlay ids.
 */

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { CATALOG } from "../catalog.ts";
import {
  BASE_URL_ENV_VAR,
  CHAT_COMPAT,
  DEFAULT_BASE_URL,
  PROVIDER_ID,
  UNKNOWN_MODEL_DEFAULT_MAX_TOKENS,
  UNKNOWN_MODEL_DEFAULT_WINDOW,
  buildModels,
  entryToModel,
  guessWindow,
  resolveBaseUrl,
  unknownModelToModel,
} from "../models.ts";

describe("entryToModel — the wire-shape claims", () => {
  const m = entryToModel(CATALOG[0], DEFAULT_BASE_URL);

  test("pins the single registered surface and provider", () => {
    assert.equal(m.api, "openai-completions");
    assert.equal(m.provider, PROVIDER_ID);
    assert.equal(m.baseUrl, DEFAULT_BASE_URL);
  });

  test("reasoning: false and NO thinkingLevelMap/thinkingFormat — Alem has no switch", () => {
    for (const entry of CATALOG) {
      const model = entryToModel(entry, DEFAULT_BASE_URL);
      assert.equal(model.reasoning, false, entry.id);
      assert.equal((model as unknown as Record<string, unknown>).thinkingLevelMap, undefined, entry.id);
      assert.equal((model as unknown as Record<string, unknown>).thinkingFormat, undefined, entry.id);
    }
  });

  test("cost is all-zeros (unpriced — an observation, not a rate card)", () => {
    assert.deepEqual(m.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  });

  test("compat pins: max_tokens field, no reasoning effort, no store/strict", () => {
    assert.equal(m.compat?.maxTokensField, "max_tokens");
    assert.equal(m.compat?.supportsReasoningEffort, false);
    assert.equal(m.compat?.supportsDeveloperRole, false);
    assert.equal(m.compat?.supportsStore, false);
    assert.equal(m.compat?.supportsStrictMode, false);
    // Measured live: usage and finish_reason arrive in the body — keep them on
    // so token accounting works.
    assert.equal(m.compat?.supportsUsageInStreaming, true);
    assert.equal(m.compat?.supportsFinishReason, true);
    assert.deepEqual(CHAT_COMPAT, m.compat);
  });

  test("window and maxTokens come from the entry", () => {
    assert.equal(entryToModel(CATALOG.find((e) => e.id === "alemllm")!, DEFAULT_BASE_URL).contextWindow, 65_536);
    assert.equal(m.maxTokens, CATALOG[0].maxTokens);
  });
});

describe("resolveBaseUrl", () => {
  test("defaults to the measured https://llm.alem.ai/v1", () => {
    assert.equal(resolveBaseUrl(() => undefined), "https://llm.alem.ai/v1");
    assert.equal(DEFAULT_BASE_URL, "https://llm.alem.ai/v1");
    assert.equal(BASE_URL_ENV_VAR, "ALEM_BASE_URL");
  });

  test("env override wins and trailing slashes are stripped", () => {
    assert.equal(
      resolveBaseUrl((name) => (name === "ALEM_BASE_URL" ? "https://proxy.example/v1/" : undefined)),
      "https://proxy.example/v1",
    );
    assert.equal(resolveBaseUrl((name) => (name === "ALEM_BASE_URL" ? "   " : undefined)), DEFAULT_BASE_URL);
  });
});

describe("buildModels / unknown-model overlay rows", () => {
  test("buildModels converts the whole catalog", () => {
    const models = buildModels();
    assert.equal(models.length, CATALOG.length);
    assert.deepEqual(models.map((x) => x.id), CATALOG.map((x) => x.id));
  });

  test("guessWindow: a qwen3-* point release inherits the one measured Qwen window", () => {
    assert.equal(guessWindow("qwen3-7"), 262_144);
    assert.equal(guessWindow("Qwen3.6-Future"), 262_144);
    assert.equal(guessWindow("gemma5"), UNKNOWN_MODEL_DEFAULT_WINDOW);
    assert.equal(guessWindow("alemllm-plus"), UNKNOWN_MODEL_DEFAULT_WINDOW);
  });

  test("unknownModelToModel is conservative: text-only, unpriced, no thinking control", () => {
    const m = unknownModelToModel("brand-new-id", DEFAULT_BASE_URL);
    assert.equal(m.id, "brand-new-id");
    assert.equal(m.api, "openai-completions");
    assert.equal(m.provider, PROVIDER_ID);
    assert.equal(m.reasoning, false);
    assert.deepEqual(m.input, ["text"]);
    assert.deepEqual(m.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    assert.equal(m.contextWindow, UNKNOWN_MODEL_DEFAULT_WINDOW);
    assert.equal(m.maxTokens, UNKNOWN_MODEL_DEFAULT_MAX_TOKENS);
    assert.deepEqual(m.compat, { ...CHAT_COMPAT });
  });
});
