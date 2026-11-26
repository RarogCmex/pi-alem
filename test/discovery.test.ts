/**
 * Live-discovery overlay: parsing a key-scoped /models body, the additive
 * unknowns-only policy, key resolution, and fetchAlemModels' never-throw
 * contract — all against injected fetch stubs (the no-network preload would
 * stop any real dial).
 */

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import { buildOverlay, fetchAlemModels, parseModelIds, resolveDiscoveryKey } from "../discovery.ts";
import { DEFAULT_BASE_URL } from "../models.ts";
import { MODELS_LISTING_KEY1_QWEN, MODELS_LISTING_KEY2_ALEMLLM } from "./fixtures.ts";

function ctx(overrides: Partial<RefreshModelsContext> = {}): RefreshModelsContext {
  return {
    allowNetwork: true,
    signal: new AbortController().signal,
    credential: undefined,
    ...overrides,
  } as RefreshModelsContext;
}

describe("parseModelIds", () => {
  test("extracts ids from a recorded listing body", () => {
    assert.deepEqual(parseModelIds(JSON.parse(MODELS_LISTING_KEY1_QWEN)), []); // qwen3-6 is known
    assert.deepEqual(parseModelIds(JSON.parse(MODELS_LISTING_KEY2_ALEMLLM)), []); // alemllm is known
  });

  test("keeps unknowns, drops known/excluded/empty/duplicate-alias ids", () => {
    const payload = {
      object: "list",
      data: [
        { id: "qwen3-6" }, // known — curated row wins
        { id: "Qwen3-6" }, // alias of a known id — dropped
        { id: "reranker" }, // deliberately excluded
        { id: " brand-new-model " }, // unknown — trimmed and kept
        { id: "Brand-New-Model" }, // alias duplicate — dropped
        { id: "" }, // empty row — dropped
        { id: 42 }, // non-string — dropped
        "not-an-object",
      ],
    };
    assert.deepEqual(parseModelIds(payload), ["brand-new-model"]);
  });

  test("non-list payloads yield no ids", () => {
    assert.deepEqual(parseModelIds(null), []);
    assert.deepEqual(parseModelIds("nope"), []);
    assert.deepEqual(parseModelIds({ data: "not-an-array" }), []);
  });
});

describe("buildOverlay", () => {
  test("unknowns only, mapped through the conservative row builder", () => {
    const overlay = buildOverlay(["qwen3-6", "new-thing", "text-1024"], DEFAULT_BASE_URL);
    assert.equal(overlay.length, 1);
    assert.equal(overlay[0].id, "new-thing");
    assert.equal(overlay[0].provider, "alem");
  });
});

describe("resolveDiscoveryKey", () => {
  test("prefers the pi credential, trims it, falls back to ALEM_API_KEY", () => {
    assert.equal(
      resolveDiscoveryKey(ctx({ credential: { type: "api_key", key: "  sk-x \n" } as any })),
      "sk-x",
    );
    assert.equal(
      resolveDiscoveryKey(ctx(), (name) => (name === "ALEM_API_KEY" ? " sk-env " : undefined)),
      "sk-env",
    );
    assert.equal(
      resolveDiscoveryKey(ctx({ credential: { type: "api_key", key: "   " } as any }), () => undefined),
      undefined,
    );
    assert.equal(resolveDiscoveryKey(ctx(), () => undefined), undefined);
  });
});

describe("fetchAlemModels — never throws, additive", () => {
  test("no network allowed → empty overlay (baseline untouched)", async () => {
    assert.deepEqual(await fetchAlemModels(DEFAULT_BASE_URL, ctx({ allowNetwork: false })), []);
  });

  test("aborted signal → empty overlay", async () => {
    const controller = new AbortController();
    controller.abort();
    assert.deepEqual(
      await fetchAlemModels(DEFAULT_BASE_URL, ctx({ signal: controller.signal })),
      [],
    );
  });

  test("non-OK listing → empty overlay", async () => {
    // fetchAlemModels uses global fetch — swap it for this test only.
    const g = globalThis as { fetch: typeof fetch };
    const real = g.fetch;
    g.fetch = (async () => new Response('{"error":{}}', { status: 401 })) as unknown as typeof fetch;
    try {
      assert.deepEqual(await fetchAlemModels(DEFAULT_BASE_URL, ctx()), []);
    } finally {
      g.fetch = real;
    }
  });

  test("200 listing with only known ids → empty overlay; with an unknown id → overlay row", async () => {
    const g = globalThis as { fetch: typeof fetch };
    const real = g.fetch;
    let seenUrl = "";
    let seenAuth: unknown;
    g.fetch = (async (input: any, init: any) => {
      seenUrl = String(input);
      seenAuth = init?.headers?.authorization;
      return new Response(
        JSON.stringify({ object: "list", data: [{ id: "qwen3-6" }, { id: "future-model" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;
    try {
      const overlay = await fetchAlemModels(
        DEFAULT_BASE_URL,
        ctx({ credential: { type: "api_key", key: "sk-test" } as any }),
      );
      assert.equal(seenUrl, "https://llm.alem.ai/v1/models");
      assert.equal(seenAuth, "Bearer sk-test");
      assert.equal(overlay.length, 1);
      assert.equal(overlay[0].id, "future-model");
    } finally {
      g.fetch = real;
    }
  });

  test("network throw → empty overlay, never rejects", async () => {
    const g = globalThis as { fetch: typeof fetch };
    const real = g.fetch;
    g.fetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    try {
      assert.deepEqual(await fetchAlemModels(DEFAULT_BASE_URL, ctx()), []);
    } finally {
      g.fetch = real;
    }
  });
});
