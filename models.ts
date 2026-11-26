/**
 * Catalog → pi `Model` conversion.
 *
 * Three things pi cannot infer for Alem:
 *
 *  1. Price. Alem publishes none, the account's reported `spend` stayed 0.0
 *     through every accepted generation (2026-11-26), and `/model/info` gives
 *     `null` for qwen3-6. Cost is therefore all-zeros with a `priceNote` on
 *     every row — the skill's "unpriced" state, which a test keeps distinct
 *     from a model that is genuinely free (there is no such row here, because a
 *     zero we did not get from a rate card is not a verified zero either).
 *
 *  2. The wire surface. `POST {base}/chat/completions` answered 200 for both
 *     granted ids; `{base}/responses` and `{base}/messages` answered 200 too
 *     (LiteLLM adapts them), but chat is the only one measured with the exact
 *     body pi sends, and it is the floor. Only `openai-completions` is
 *     registered — see README § Surfaces for the three-state table.
 *
 *  3. Thinking. There is no switch, so there is no `thinkingFormat` and no
 *     `thinkingLevelMap`: `reasoning` is false, because pi-ai must not be asked
 *     to send an effort field this gateway answers with `400
 *     UnsupportedParamsError`. qwen3-6 still *reasons* — its CoT arrives as
 *     `reasoning_content` beside a `content: null` — and pi-ai parses that
 *     field into a thinking block regardless of the flag
 *     (`openai-completions.js`, reasoning detour). The flag is a wire-shape
 *     claim, and the true wire shape is "nothing is sent".
 */

import type { Model, ModelCost, OpenAICompletionsCompat } from "@earendil-works/pi-ai";
export { API_KEYS_URL, DOCS_URL } from "./catalog.ts";
import {
  CATALOG,
  UNMEASURED_WINDOW,
  normalizeModelId,
  type CatalogEntry,
  type GatewayApi,
} from "./catalog.ts";

export type { GatewayApi } from "./catalog.ts";

export const PROVIDER_ID = "alem";

/** Alem Plus / Astana Hub LiteLLM proxy. */
export const DEFAULT_BASE_URL = "https://llm.alem.ai/v1";
export const BASE_URL_ENV_VAR = "ALEM_BASE_URL";

/**
 * The base URL, resolvable per call. Alem is a LiteLLM proxy behind one host,
 * so unlike the per-tier siblings there is no channel switch — only the standard
 * escape hatch for a proxy or mirror.
 */
export function resolveBaseUrl(
  env: (name: string) => string | undefined = (name) => process.env[name],
): string {
  const override = env(BASE_URL_ENV_VAR)?.trim().replace(/\/+$/, "");
  return override ? override : DEFAULT_BASE_URL;
}

/**
 * Compatibility flags for `llm.alem.ai`.
 *
 * Auto-detection classifies an unknown OpenAI-compatible host as vanilla
 * OpenAI, which is right about the surface (LiteLLM forwards it verbatim to
 * vLLM) and wrong in three ways this gateway measurably answers:
 *
 *  - maxTokensField        LiteLLM and vLLM both read `max_tokens`; the
 *                          probed bodies used it and the ceilings validated
 *                          through it. `max_completion_tokens` is *accepted
 *                          and not validated* on alemllm (c051: -1 came back
 *                          200 with 41 generated tokens), so it is not the
 *                          field to trust. Pin `max_tokens`.
 *  - supportsReasoningEffort
 *                          explicit **false**: pi-ai only emits the field when
 *                          `model.reasoning` is true, and `reasoning_effort`
 *                          is answered `400 UnsupportedParamsError` (c089,
 *                          c092) on both models. Sending it is a guaranteed
 *                          failed turn.
 *  - supportsDeveloperRole false — LiteLLM passes roles through to an
 *                          OpenAI-compatible chat model; `system` is the
 *                          documented and probed shape.
 *  - supportsStore        false: no store/tool-search route is documented and
 *                          LiteLLM 1.96.2 does not manage Responses state on
 *                          this chat surface.
 *  - supportsLongCacheRetention / supportsStrictMode
 *                          false: neither is in Alem's documented parameter set.
 *                          (`supported_openai_params` in /model/info is the
 *                          LiteLLM->OpenAI mapping list, not a gateway feature
 *                          claim; do not read it as capability evidence.)
 *  - supportsUsageInStreaming / supportsFinishReason
 *                          left **true**, the measured defaults: `usage` and
 *                          `finish_reason` arrive in the body
 *                          (`finish_reason: "length"`, `usage: {prompt_tokens,
 *                          completion_tokens, total_tokens}`), and turning them
 *                          off breaks token accounting.
 */
export const CHAT_COMPAT: OpenAICompletionsCompat = {
  maxTokensField: "max_tokens",
  supportsReasoningEffort: false,
  supportsDeveloperRole: false,
  supportsStore: false,
  supportsLongCacheRetention: false,
  supportsStrictMode: false,
  supportsUsageInStreaming: true,
  supportsFinishReason: true,
  requiresToolResultName: false,
  requiresAssistantAfterToolResult: false,
  requiresThinkingAsText: false,
};

/**
 * Alem publishes no rate card. `ModelCost` is USD per million tokens; 0.00 is
 * what pi prints when the plugin has no number to publish — and every row
 * carries a `priceNote` that says so, so nobody reads the zero as "free".
 */
const UNPRICED_COST: ModelCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export type AlemModel = Model<GatewayApi>;

export function entryToModel(entry: CatalogEntry, baseUrl: string): AlemModel {
  return {
    id: entry.id,
    name: entry.name,
    api: "openai-completions",
    provider: PROVIDER_ID,
    baseUrl,
    // Alem has no thinking switch to express, so pi must not present one:
    // `reasoning: false` keeps `thinkingFormat`/`thinkingLevelMap` off the wire
    // and out of the picker. The models still emit `reasoning_content`, which
    // pi-ai reads back — see the header comment.
    reasoning: false,
    input: [...entry.input],
    cost: { ...UNPRICED_COST },
    contextWindow: entry.contextWindow,
    maxTokens: entry.maxTokens,
    compat: { ...CHAT_COMPAT },
  };
}

export function buildModels(
  baseUrl: string = resolveBaseUrl(),
): AlemModel[] {
  return CATALOG.map((entry) => entryToModel(entry, baseUrl));
}

/**
 * Window published for an id this build has never seen (a relabel, a newly
 * granted model): never a vendor figure from memory, and below the lowest
 * measured window of the line where that is known, so compaction fires long
 * before an overflow.
 */
export const UNKNOWN_MODEL_DEFAULT_WINDOW = UNMEASURED_WINDOW;
export const UNKNOWN_MODEL_DEFAULT_MAX_TOKENS = 16_384;

/**
 * Family heuristics kept deliberately thin. Alem's ids are generic upstream
 * names (`qwen3-6`, `gemma4`), not vendor-stable prefixes, so the only rule
 * worth a regex is the measured one: a `qwen3-*` point release is Qwen's line,
 * which speaks the OpenAI chat shape and reasons by default. Everything else
 * gets the conservative defaults.
 */
export function guessWindow(id: string): number {
  // A new Qwen point release inherits the ONE window measured on that line
  // (qwen3-6 = 262144). A new gemma/kazllm/alem/gpt-oss/deepseek id inherits
  // nothing: their documented figures were never enforced-verified here.
  const normalized = normalizeModelId(id);
  return /^qwen3(?:[-.]|$)/.test(normalized) ? 262_144 : UNKNOWN_MODEL_DEFAULT_WINDOW;
}

/**
 * Overlay row for an id the curated catalog has never seen (a new grant, a
 * relabel). Text-only, unpriced, no thinking control — every capability it does
 * not claim is one the probe did not measure.
 */
export function unknownModelToModel(id: string, baseUrl: string): AlemModel {
  return {
    id,
    name: id,
    api: "openai-completions",
    provider: PROVIDER_ID,
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { ...UNPRICED_COST },
    contextWindow: guessWindow(id),
    maxTokens: UNKNOWN_MODEL_DEFAULT_MAX_TOKENS,
    compat: { ...CHAT_COMPAT },
  };
}
