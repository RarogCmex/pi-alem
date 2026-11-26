/**
 * Catalog invariants: unique ids, known = registered ∪ excluded, the measured
 * windows match the probe disclosures, and every row carries a priceNote (an
 * unpriced provider must never publish a bare zero that reads as "free").
 */

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  CATALOG,
  CATALOG_BY_ID,
  EXCLUDED_MODEL_IDS,
  UNMEASURED_WINDOW,
  isKnownModelId,
  normalizeModelId,
} from "../catalog.ts";

describe("catalog shape", () => {
  test("ids are unique and non-empty", () => {
    const ids = CATALOG.map((entry) => entry.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const id of ids) assert.ok(id.trim().length > 0 && id === id.trim());
  });

  test("registered and excluded sets are disjoint", () => {
    for (const entry of CATALOG) {
      assert.ok(!EXCLUDED_MODEL_IDS.has(normalizeModelId(entry.id)), entry.id);
    }
  });

  test("every row is a known id; exclusions are known too", () => {
    for (const entry of CATALOG) {
      assert.ok(isKnownModelId(entry.id));
      assert.ok(CATALOG_BY_ID.get(entry.id) === entry);
    }
    for (const id of ["reranker", "text-1024", "RERANKER", " score "]) {
      assert.ok(isKnownModelId(id), id);
    }
    assert.ok(!isKnownModelId("some-future-model"));
  });

  test("normalization is trim + lowercase only", () => {
    assert.equal(normalizeModelId("  Qwen3-6 "), "qwen3-6");
  });
});

describe("measured windows (probe 2026-11-26, r022/r024)", () => {
  test("alemllm publishes the enforced 65536, not the documented 131072", () => {
    const entry = CATALOG_BY_ID.get("alemllm");
    assert.ok(entry);
    assert.equal(entry.contextWindow, 65_536);
    assert.equal(entry.windowBasis, "measured");
  });

  test("qwen3-6 publishes the measured 262144", () => {
    const entry = CATALOG_BY_ID.get("qwen3-6");
    assert.ok(entry);
    assert.equal(entry.contextWindow, 262_144);
    assert.equal(entry.windowBasis, "measured");
  });

  test("unmeasured rows publish the conservative default, never a vendor figure", () => {
    for (const entry of CATALOG) {
      if (entry.windowBasis === "measured") continue;
      assert.equal(entry.contextWindow, UNMEASURED_WINDOW, entry.id);
      assert.notEqual(entry.windowBasis, "measured");
    }
  });
});

describe("row semantics", () => {
  test("every row: text input, always-on thinking, a scope, a priceNote, maxTokens inside the window", () => {
    for (const entry of CATALOG) {
      assert.deepEqual(entry.input, ["text"], entry.id);
      assert.deepEqual(entry.thinking, { kind: "always" }, entry.id);
      assert.ok(entry.scope === "probe" || entry.scope === "ungranted", entry.id);
      assert.ok(entry.priceNote && entry.priceNote.length > 10, entry.id);
      assert.ok(entry.maxTokens > 0 && entry.maxTokens <= entry.contextWindow, entry.id);
    }
  });

  test("only the two probed ids carry scope=probe", () => {
    const probed = CATALOG.filter((entry) => entry.scope === "probe").map((entry) => entry.id);
    assert.deepEqual(probed.sort(), ["alemllm", "qwen3-6"]);
  });
});
