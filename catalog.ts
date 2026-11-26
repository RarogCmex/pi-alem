/**
 * Curated Alem (llm.alem.ai) catalog.
 *
 * Provenance — this gateway is a **LiteLLM Proxy 1.96.2** (`/openapi.json`,
 * `info.title: "LiteLLM API"`) in front of Alem Plus / Astana Hub models. It
 * publishes **no price list**, and its listing endpoint is **key-scoped**: a key
 * only sees the ids in its own `models` grant. Raw evidence:
 * `research/providers/alem/report.md` (live run 2026-11-26, 133 calls) and
 * `raw/probe-results.json`. Every number below is marked with where it came from:
 *
 *   id / scope        `GET /v1/models` per key — measured 2026-11-26:
 *                     KEY1→qwen3-6, KEY2→alemllm, KEY3→qwen3-6, KEY4→alemllm.
 *                     `GET /model/info` returns the same `models` grant.
 *   alemllm window    65536 — MEASURED live: a 700k-char prompt (~155.6k tokens)
 *                     was rejected `context length limit exceed, prompt_tokens:
 *                     155564, max_tokens: 1, max_model_len: 65536`. The model
 *                     card's 131072 is NOT enforced (the gateway serves half).
 *   qwen3-6 window    262144 — MEASURED live: ~155.6k tokens accepted, ~311k
 *                     rejected "maximum context length is 262144 tokens".
 *   windows, rest     NOT MEASURED. Every other id is documented by doc.alem.ai
 *                     or its upstream model card, and none is in any key's grant
 *                     (a request answers 403 `key_model_access_denied`, see
 *                     errors.ts). Documented numbers are a floor, so each
 *                     unmeasured row publishes the conservative default and a
 *                     note instead of the vendor figure spent as a fact.
 *   prices            UNKNOWN. No price list, no `input_cost_per_token` (null in
 *                     /model/info for qwen3-6; alemllm's recorded 0 is a logged value,
 *                     not a rate card), and `/key/info` `spend` stayed 0.0
 *                     through every accepted call. Published as all-zeros +
 *                     a priceNote, so pi shows $0.00 and never an invented number.
 *   thinking          NO CONTROL. `reasoning_effort` and `thinking` are rejected
 *                     400 UnsupportedParamsError on both models; the embedded
 *                     `chat_template_kwargs.enable_thinking` is accepted and
 *                     silently ignored, with no behavioural change either way.
 *                     The catalog states the fact; the README records the readout.
 *   limits            the keys that carry limits report rpm_limit 10,
 *                     tpm_limit 10000 and max_parallel_requests 2 (KEY3, KEY4 carry
 *                     none). Worth surfacing: pi's agent loop can hit 10 rpm.
 *
 * Deliberately NOT registered (README § Not registered has the reasons):
 *   `reranker`, `text-1024` (embeddings), the `reranker-llm.alem.ai` Score API,
 *   and speech-to-text. They are not chat-completions shapes, and here they are
 *   not even granted to the probe keys: `POST /v1/embeddings` and `/rerank`
 *   answered 403 `key_model_access_denied`, not 200.
 */

/** Alem serves the OpenAI chat-completions shape on `https://llm.alem.ai/v1`. */
export type GatewayApi = "openai-completions";

/**
 * Alem Plus platform home. There is no public key-page URL in the docs the
 * research reached — keys are provisioned per application and `/key/info` is
 * the only key-metadata endpoint — so the login prompt links the platform root
 * and the docs instead of inventing a deep link.
 */
export const API_KEYS_URL = "https://alem.ai/";

/** Alem's own docs: base URL, auth, model family (doc.alem.ai → AlemLLM). */
export const DOCS_URL = "https://doc.alem.ai/services/alemllm.html";

/**
 * How a model exposes reasoning.
 *
 * Alem is the *third* world from the skill: a gateway with no switch at all.
 * `qwen3-6` reasons unconditionally (measured: `reasoning_content` on every
 * response, `reasoning_tokens` under `/v1/responses`, while `reasoning_effort`
 * and `thinking` are rejected 400 and `enable_thinking` is accepted and
 * ignored). There is therefore no `ThinkingLevelMap` to publish, and pi does
 * not turn `reasoning_content` into a thinking block on its own — the catalog
 * reports the fact, the README records the readout.
 */
export interface ThinkingControl {
  kind: "always";
}

export interface CatalogEntry {
  /** Exact id the gateway routes on — case-sensitive. */
  id: string;
  name: string;
  /**
   * Total input window published to pi, and how that number was obtained:
   *
   *   "measured"    a live rejection disclosed the ceiling (or a bracket did);
   *                 the number is what the gateway enforces.
   *   "documented"  read from doc.alem.ai / the upstream model card and never
   *                 probed: this key is not granted the id.
   *   "estimate"    nothing usable is published; the conservative default
   *                 stands so compaction fires well before an overflow.
   */
  contextWindow: number;
  windowBasis: WindowBasis;
  /**
   * `max_tokens` pi can send.
   *
   * NOT the model's own output cap — Alem never discloses one, and measuring it
   * would mean generating output (the #1 cost pitfall). It is pi's default
   * compaction reserve, applied at the top of the window so pi's arithmetic
   * (`contextTokens > contextWindow - reserveTokens`) holds on a gateway that
   * shares the window between prompt and completion.
   */
  maxTokens: number;
  /** `["text"]` until a key able to see images proves otherwise. */
  input: ("text" | "image")[];
  thinking: ThinkingControl;
  scope: ModelScope;
  /** Free-text caveat surfaced in the README; pi's Model has no notes field. */
  priceNote?: string;
  /** Capability/provenance caveat with the same purpose. */
  note?: string;
}

/** How the window was obtained — see `contextWindow`. */
export type WindowBasis = "measured" | "documented" | "estimate";

/**
 * Who is allowed to run the id:
 *
 *  - "probe"      the current keys are granted it and it answered 200.
 *  - "ungranted"  a documented id no key here is scoped to; it 403s
 *                 `key_model_access_denied`, which is fixable by re-scoping a
 *                 key, not evidence of a dead model.
 */
export type ModelScope = "probe" | "ungranted";

/**
 * Conservative publish for any row whose real window was never measured by a
 * rejection. Equal to pi's default compaction reserve: compaction triggered at
 * this ceiling leaves the prompt no room to be even one token smaller, so the
 * number is safe whether or not the true cap is higher (a lower published cap
 * only compacts earlier — the one direction that costs nothing but turns).
 */
export const UNMEASURED_WINDOW = 16_384;

export const CATALOG: readonly CatalogEntry[] = [
  {
    id: "alemllm",
    name: "AlemLLM",
    // MEASURED: 700k-char prompt (~155,564 tokens) → 400 "context length limit
    // exceed, prompt_tokens: 155564, max_tokens: 1, max_model_len: 65536".
    // The model card advertises 131072; the gateway enforces half of it, and
    // the enforced number is what pi must compact against.
    contextWindow: 65_536,
    windowBasis: "measured",
    maxTokens: 16_384,
    input: ["text"],
    thinking: { kind: "always" },
    scope: "probe",
    priceNote: "no published rate: /key/info spend stayed 0.0 through accepted generations and /model/info lists 0/0 — $0.00 is a recorded observation, not a price",
    note: "Kazakh/Russian/English; window and thinking measured live 2026-11-26",
  },
  {
    id: "qwen3-6",
    name: "Qwen3-6",
    // MEASURED: 155.6k tokens accepted; ~311k rejected "This model's maximum
    // context length is 262144 tokens" (ContextWindowExceededError).
    contextWindow: 262_144,
    windowBasis: "measured",
    maxTokens: 16_384,
    input: ["text"],
    thinking: { kind: "always" },
    scope: "probe",
    priceNote: "no published rate: /model/info returns null costs and /key/info spend stayed 0.0 across accepted calls — $0.00 is an observation, not a price",
    note: "reasons by default and returns reasoning_content with content: null until the answer starts; there is no off switch (README § Thinking)",
  },
  {
    id: "kazllm",
    name: "KazLLM",
    contextWindow: UNMEASURED_WINDOW,
    windowBasis: "documented",
    maxTokens: 16_384,
    input: ["text"],
    thinking: { kind: "always" },
    scope: "ungranted",
    priceNote: "unpriced and unprobed: no granted key, no published rate",
    note: "Nazarbayev University ISSAI Llama-3.1 derivative (Kazakh/Russian/English); non-commercial licence on HF — check before shipping",
  },
  {
    id: "gemma4",
    name: "Gemma 4",
    contextWindow: UNMEASURED_WINDOW,
    windowBasis: "documented",
    maxTokens: 16_384,
    input: ["text"],
    thinking: { kind: "always" },
    scope: "ungranted",
    priceNote: "unpriced and unprobed: no granted key, no published rate",
    note: "documented by Alem; the window stays the conservative default until a granting key answers an oversize rejection",
  },
  {
    id: "gpt-oss",
    name: "GPT OSS",
    contextWindow: UNMEASURED_WINDOW,
    windowBasis: "documented",
    maxTokens: 16_384,
    input: ["text"],
    thinking: { kind: "always" },
    scope: "ungranted",
    priceNote: "unpriced and unprobed: no granted key, no published rate",
    note: "Alem's docs print this row's URL without the /v1 segment; only /v1 answers (probed 2026-11-26) — docs bug recorded, documented id kept",
  },
  {
    id: "deepseek-ocr",
    name: "DeepSeek OCR",
    contextWindow: UNMEASURED_WINDOW,
    windowBasis: "documented",
    maxTokens: 16_384,
    // The docs pass images through image_url on the chat surface; no key here is
    // scoped to it, so text-only is all that can be claimed.
    input: ["text"],
    thinking: { kind: "always" },
    scope: "ungranted",
    priceNote: "unpriced and unprobed: no granted key, no published rate",
    note: "documented as OCR via image_url with temperature 0; empty content means 'no text in the image', not a failure — unverified here, no key grants the id",
  },
];

export const CATALOG_BY_ID: ReadonlyMap<string, CatalogEntry> = new Map(
  CATALOG.map((entry) => [entry.id, entry]),
);

/**
 * `known = registered ∪ deliberately excluded`, id-normalised to lower case
 * (LiteLLM model groups are exact strings; the set is only for predicates, the
 * ids above keep their exact spelling).
 */
export function normalizeModelId(id: string): string {
  return id.trim().toLowerCase();
}

const REGISTERED_IDS: ReadonlySet<string> = new Set(
  [...CATALOG_BY_ID.keys()].map(normalizeModelId),
);

/**
 * Documented ids the gateway names but this plugin deliberately does not
 * register as chat models. Kept in code as well as the README so the discovery
 * overlay shares one predicate with its test.
 */
export const EXCLUDED_MODEL_IDS: ReadonlySet<string> = new Set(
  [
    "reranker", // POST /v1/rerank — a rerank shape, not chat
    "text-1024", // POST /v1/embeddings — embeddings
    "speech-to-text", // manual e-mail gate
    "speech-to-text-kazakh", // manual e-mail gate
    "score", // reranker-llm.alem.ai/v1/score, a different host
  ].map(normalizeModelId),
);

/** True when an id has already been decided about: registered or excluded. */
export function isKnownModelId(id: string): boolean {
  const normalized = normalizeModelId(id);
  return REGISTERED_IDS.has(normalized) || EXCLUDED_MODEL_IDS.has(normalized);
}

