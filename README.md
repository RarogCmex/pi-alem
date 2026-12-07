# @rarogcmex/pi-alem

Alem (Alem Plus / Astana Hub) provider for [pi](https://github.com/earendil-works/pi) —
registers provider id **`alem`** against the LiteLLM Proxy at `https://llm.alem.ai/v1`.

- **Base URL:** `https://llm.alem.ai/v1` (override: `ALEM_BASE_URL`)
- **Auth:** `Authorization: Bearer sk-…`, env **`ALEM_API_KEY`**, or `/login alem`
- **Keys are model-scoped:** every Alem Plus key is granted a specific model list
  (measured 2026-11-26: one id per key). A request for an ungranted id answers
  `403 key_model_access_denied` — re-scope the key at <https://alem.ai/> or pick a
  granted id with `--model alem/<id>`.

```bash
node scripts/link-pi.mjs   # link pi's own packages for typecheck/tests (once per machine)
npm run check              # typecheck + offline tests
npm run live               # live harness — needs a real key, never part of npm test
```

## Install

```bash
pi install git:github.com/RarogCmex/pi-alem@main
# or from a checkout:  pi install ./
/login alem                 # or: export ALEM_API_KEY=sk-…
```

## Models

Generated from `catalog.ts` (2026-11-26). `maxTokens` is pi's compaction reserve at the
top of the window, not the model's output cap (Alem never discloses one; measuring it would
mean generating output). Prices: **Alem publishes no rate card**, so every row is
all-zeros with a `priceNote` — `$0.00` in pi is a recorded observation
(`/key/info` `spend` stayed `0.0` through every accepted call, 2026-11-26), not a price.

| id | name | context window | window basis | probe-key scope |
|---|---|---:|---|---|
| `alemllm` | AlemLLM | 65,536 | measured | probe |
| `qwen3-6` | Qwen3-6 | 262,144 | measured | probe |
| `kazllm` | KazLLM | 16,384 | documented | ungranted |
| `gemma4` | Gemma 4 | 16,384 | documented | ungranted |
| `gpt-oss` | GPT OSS | 16,384 | documented | ungranted |
| `deepseek-ocr` | DeepSeek OCR | 16,384 | documented | ungranted |

- **Measured windows:** alemllm — a ~155.6k-token prompt was rejected
  `context length limit exceed … max_model_len: 65536` (the model card's 131072 is *not*
  enforced; the gateway serves half). qwen3-6 — 155.6k accepted, ~311k rejected
  `maximum context length is 262144 tokens` (probe calls r022/r024,
  `research/providers/alem/raw/probe-results.json`).
- **Documented windows** (kazllm, gemma4, gpt-oss, deepseek-ocr): no probe key is scoped to
  these ids, so the conservative default `16384` is published instead of the vendor figure.
  A key scoped to one of them reveals it via the live `/models` overlay and can re-measure
  the window with an oversize rejection.
- **Not registered (deliberate):** `reranker`, `text-1024` (embeddings — `POST /v1/rerank`
  and `/v1/embeddings` answer 403 to the probe keys, not chat shapes), `speech-to-text`,
  `speech-to-text-kazakh` (manual e-mail gate), `score` (different host,
  `reranker-llm.alem.ai`). KazLLM carries a non-commercial HF licence — check before
  commercial use.

## Surfaces — three states (2026-11-26)

| surface | state |
|---|---|
| `POST /v1/chat/completions` (`openai-completions`) | **registered** — the measured floor: 200 on both granted ids with pi's request shape; the only surface this plugin registers |
| `POST /v1/responses`, `/v1/messages`, `/v1/completions` | **exists, deliberately not added** — LiteLLM adapts them and they answered 200 in the probe (c098/f103/f104), but they were probed with bodies that are not pi's; registering a second surface would add a second thinking/usage dialect to trust without a measured need. Chat carries none of that risk |
| `POST /anthropic/v1/messages` | **checked and absent for these keys** — 401 with both `Authorization: Bearer` and `x-api-key` (c097/r019) |
| `/v1/embeddings`, `/v1/rerank` | **exists, deliberately not added** — not chat shapes; not granted to any probe key (403) |
| images / OCR input on `deepseek-ocr` | **deliberately not investigated** — no key grants the id; the docs pass images via `image_url`, published `input: ["text"]` until a granted key proves it |

## Auth and `/login`

`/login alem` prompts for the key, then validates **listing-only**: `GET {base}/models`
costs zero inference and needs no model grant. The two 401 sentences are told apart:
`token_not_found_in_db` ("Invalid proxy server token passed…") is a credential verdict and
rejects the login; `auth_error` "No api key passed in." on the listing path means that path
runs no bearer middleware (measured: `{origin}/v1/models` without a key answers exactly
that), so the key is saved anyway — never half-check, never over-reject. A network failure
also saves the key; the first real request reports. On success the login prints the key's
grant (`/models` is key-scoped) so the user knows which `--model alem/<id>` works.
`resolve` trims stored keys — a trailing newline otherwise earns the same opaque 401 as a
revoked key (probe c007).

## Thinking — no control at all

`reasoning_effort` and `thinking` are answered `400 UnsupportedParamsError` on both granted
models (c089/c090/c092); `chat_template_kwargs.enable_thinking` is accepted and silently
ignored. So every catalog row is `reasoning: false` with **no** `thinkingLevelMap` /
`thinkingFormat`, and the wire-format tests assert the outgoing body is byte-identical
across all thinking levels and carries none of those fields. qwen3-6 still *reasons*: the
CoT arrives as `reasoning_content` beside `content: null` (probe c085), which pi-ai parses
into a thinking block regardless of the flag — asserted in the wire tests.

## Errors — the four measured LiteLLM failure modes

`errors.ts` rewrites each into a readable sentence and appends the original verbatim, so
pi's retry/overflow classifiers see the same tokens (verified against pi-ai 1.6.1's real
adapter + `isContextOverflow` / `isRetryableAssistantError` in `test/errors.test.ts`):

| mode | measured body (probe id) | pi classifies | rewrite |
|---|---|---|---|
| 401 auth | `auth_error` "No api key passed in." (c005); `token_not_found_in_db` "Invalid proxy server token passed…" (c006) | non-retryable, non-overflow | credential problem → platform + `/login alem` / `ALEM_API_KEY` |
| 403 scope | `key_model_access_denied` "key not allowed to access model. This key can only access models=['qwen3-6']…" (c037–c044) | non-retryable, non-overflow | key is **valid**, model not granted → `--model alem/<granted id>` or re-scope; rotating keys in the same account doesn't help |
| 429 rate limit | `throttling_error` "Rate limit exceeded for api_key: … Current limit: 10, Remaining: 0. Limit resets at: …" (c095; c072 with `litellm.RateLimitError:` prefix) | **retryable** (`429` + `Rate limit` tokens — kept) | readability only; rpm_limit=10/min on the limited keys, reset time in the original; pi retries with backoff |
| 500 server | `internal_server_error` "Internal server error" (r005); proxy bugs `"'model'"`, `"invalid literal for int()…"` (c075/c047) | **retryable** (`500` token — kept) | readability only; persistent → report to Alem |

Overflow needs **no** rewrite: both measured 400 dialects (r022 alemllm
"context length limit exceed", r024 qwen3-6 "maximum context length is 262144 tokens") are
already classified as context overflow by pi-ai, so auto-compaction fires; the tests assert
this on the raw composed strings. The persistent TUI help (`turn_end`, gated on
`ctx.hasUI`, deduped) fires only for 401 and 403 — the two failures a human must fix outside
pi.

## Spend / ledger

The 2026-11-26 probe run: **133 calls, 16 accepted generation events / 163 output tokens
(15 bounded `max_tokens≤8` = 122 tokens + one silently-accepted cap-oracle probe c051 =
41 tokens), reported `spend` $0.0 before and after on all four keys.** Ledgers (keys only
as sha256/12):

- `research/providers/alem/raw/probe-results.json` — 133 calls, sha256/12 `ad9f820757b3`
- `research/providers/alem/raw/ledger.json` — per-key spend/scope, sha256/12 `95c91a45e7e1`
- `research/providers/alem/raw/build-ledger.json` — build ledger, sha256/12 `682c66ddc18f`
- `research/providers/alem/report.md` — full research report

Cost discipline: free-only by construction (pre-inference rejections), designed-to-reject
POSTs carried `max_tokens=1`, accepted generations bounded to `max_tokens≤8`, pacing
0.9–1.0 s (≥7 s on the rpm-limited keys). The output-cap ceiling was deliberately never
measured by generating output.

## Verification log

- **2026-11-26** — live probe of `llm.alem.ai` (133 calls, 4 keys, spend $0.0): key matrix
  (2 scopes, not a pool), surface matrix, cap oracle → windows 65536 / 262144, thinking
  readouts, error dialects. Evidence: `research/providers/alem/raw/probe-results.json`.
- **2026-11-26** — this plugin's gate against installed pi 1.6.1 / pi-ai 1.6.1:
  `npm run typecheck` exit 0; `npm test` **95/95 green** (offline, `test/no-network.ts`
  preload makes dialing out impossible): catalog invariants, model conversion, discovery
  overlay, provider/login wiring, wire-format tests driving pi's real adapter over the
  whole catalog × all thinking levels, error rewrites + negative-safety against pi's real
  classifiers, fake-pi entry tests (incl. the asserted **absence** of a
  `before_provider_request` hook).
- **Not verified live by this build:** `npm run live` was not run in the build session
  (it needs a real key and paces past rpm limits); run it with `ALEM_API_KEY` or `KEY1` in
  `./secret.env`. It re-checks the listing, both 401 dialects, the 403 scope verdict, the
  400 unsupported-params claim, and one bounded `max_tokens≤8` generation per granted id,
  printing spend before/after.

## Layout

```
index.ts        the only pi-runtime-coupled file: hooks + registerProvider (thin)
provider.ts     createProvider assembly, /login (listing-only validation), grant sentence
catalog.ts      pure data: ids, windows (+basis), scopes, exclusions
models.ts       catalog → pi Model: compat flags, unpriced zeros, base URL, guesser
discovery.ts    key-scoped GET /models overlay — additive, unknowns-only, never throws
errors.ts       the four measured failure modes → readable sentences (classifier-safe)
test/           offline suite (node --test + no-network preload), fixtures from the probe
live/check.ts   explicit live harness, gated on a real key, never part of npm test
```
