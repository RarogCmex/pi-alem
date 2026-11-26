/**
 * Error-message clarification for the Alem LiteLLM proxy (llm.alem.ai).
 *
 * All pure and unit-testable offline; the fixtures they key on are recorded
 * bodies from research/providers/alem/raw/probe-results.json (live run
 * 2026-11-26, 133 calls), and what pi composes from each was measured by
 * driving pi-ai 1.6.1's real `openAICompletionsApi` adapter over them with a
 * stub fetch (the composed string is `<status>: <unwrapped error object>`).
 *
 * The four measured failure modes of this gateway, and pi's measured
 * classification of each (pi-ai 1.6.1, 2026-11-26/27 probe + offline re-drive):
 *
 *   401 auth        `auth_error` "No api key passed in." (no bearer sent) and
 *                   `token_not_found_in_db` "Invalid proxy server token
 *                   passed. … Unable to find token in cache or
 *                   `LiteLLM_VerificationTokenTable`" (bad/revoked key).
 *                   Composed: `401: {"message":…,"type":"auth_error"|"token_not_found_in_db",…}`
 *                   → NOT retryable, NOT overflow. Rewrite: name the credential
 *                   problem and the fix (platform + /login / ALEM_API_KEY).
 *
 *   403 scope       `key_model_access_denied` "key not allowed to access model.
 *                   This key can only access models=['qwen3-6']. Tried to
 *                   access X". Alem scopes every key to specific model ids
 *                   (measured: KEY1/KEY3→qwen3-6, KEY2/KEY4→alemllm; an
 *                   impossible id answers the same 403, so 403 is the scope
 *                   verdict, not a dead model).
 *                   → NOT retryable, NOT overflow. Rewrite: the key is VALID,
 *                   the model is not granted — use `--model alem/<granted id>`
 *                   or re-scope the key at the platform. Rotating the key
 *                   within the same account does not help.
 *
 *   429 rate-limit  `throttling_error` "Rate limit exceeded for api_key: <hash>.
 *                   Limit type: requests. Current limit: 10, Remaining: 0.
 *                   Limit resets at: <ts> UTC" (rpm_limit=10/min on the
 *                   limited keys; the rerank probe shows the same body with a
 *                   `litellm.RateLimitError: ` message prefix).
 *                   → RETRYABLE (composed text carries `429` and `Rate limit`,
 *                   both in pi's retryable set). Rewrite is readability-only:
 *                   say pi will retry with backoff and the reset time is in
 *                   the original. The rewrite MUST keep the `429`/`Rate limit`
 *                   tokens — appending the original verbatim does that.
 *
 *   500 server      `internal_server_error` "Internal server error" (broken
 *                   route) and proxy-bug bodies `{"message":"'model'"}` /
 *                   `{"message":"invalid literal for int() …"}` with
 *                   `"type":"None"` (c047/c075/r005).
 *                   → RETRYABLE in pi (the standalone `500` status token is in
 *                   pi's retryable set) — a permanent proxy bug will burn
 *                   retries, but reclassifying it non-retryable from a
 *                   substring is not safe either (a real upstream 500 IS
 *                   transient), so the rewrite keeps the original and adds a
 *                   sentence: transient proxy/upstream failure, pi retries;
 *                   persistent → report to Alem.
 *
 * NOT rewritten, deliberately: the two overflow dialects (r022 "context length
 * limit exceed … max_model_len: 65536" on alemllm, r024 "This model's maximum
 * context length is 262144 tokens" on qwen3-6) are ALREADY classified as
 * context overflow by pi-ai (`isContextOverflow` → true on the full composed
 * messages, measured), so auto-compaction fires without any rewrite. Rewriting
 * an already-correct classification risks the opposite direction; the tests
 * assert both the raw and the rewritten text classify identically.
 *
 * Every rewrite is idempotent (sentinel prefix) and appends the original
 * message verbatim, so pi's retry/overflow classifiers see exactly the tokens
 * they saw before (pitfalls S33).
 */

import { API_KEYS_URL, PROVIDER_ID } from "./models.ts";

/** Prefix marking a message this module already rewrote — rewrites are idempotent. */
const SENTINEL = "alem:";

// --- measured error shapes (raw bodies: research/providers/alem/raw/) -------
// 401, no bearer (c005): {"error":{"message":"Authentication Error, No api key
//   passed in.","type":"auth_error","param":"None","code":"401"}}
// 401, fake bearer (c006): type token_not_found_in_db, message "Invalid proxy
//   server token passed. … Unable to find token in cache or
//   `LiteLLM_VerificationTokenTable`".
const AUTH_RE = /auth_error|token_not_found_in_db|no api key passed in|invalid proxy server token/i;

// 403, key scope (c037–c044): type key_model_access_denied, message
// "key not allowed to access model. This key can only access models=['qwen3-6']. Tried to access X"
const SCOPE_RE = /key_model_access_denied|key not allowed to access model/i;
const GRANTED_RE = /models=\[([^\]]*)\]/i;

// 429, rpm (c095): type throttling_error, "Rate limit exceeded for api_key: …".
// c072 shows the same verdict with a "litellm.RateLimitError: " message prefix.
const RATE_LIMIT_RE = /throttling_error|rate limit exceeded|litellm\.RateLimitError/i;

// 500 (r005/c047/c075): type internal_server_error "Internal server error", or
// proxy-bug bodies with "type":"None". Keyed on the status prefix pi composes.
const SERVER_RE = /^500(?::|\s|$)|internal_server_error/i;

export type AlemErrorKind = "auth" | "scope" | "rate-limit" | "server";

/**
 * Which acted-on class a composed Alem error belongs to. First match wins, in
 * the order server → scope → auth → rate-limit is NOT used; the shapes are
 * disjoint in the measured set, and the chain below resolves any future
 * overlap deterministically (auth before rate-limit, because a 401 body never
 * carries throttling text and vice versa).
 */
export function classifyAlemError(errorMessage: string): AlemErrorKind | undefined {
  const text = errorMessage.trim();
  if (text.startsWith(SENTINEL)) return rewrittenKind(text);
  if (AUTH_RE.test(text)) return "auth";
  if (SCOPE_RE.test(text)) return "scope";
  if (RATE_LIMIT_RE.test(text) || /^429(?::|\s|$)/i.test(text)) return "rate-limit";
  if (SERVER_RE.test(text)) return "server";
  return undefined;
}

/** Read our own marker back at `turn_end` (pi applies `message_end` in place — pitfalls P51). */
function rewrittenKind(text: string): AlemErrorKind | undefined {
  if (text.startsWith(`${SENTINEL} authentication failed`)) return "auth";
  if (text.startsWith(`${SENTINEL} model not granted to this key`)) return "scope";
  if (text.startsWith(`${SENTINEL} rate limited`)) return "rate-limit";
  if (text.startsWith(`${SENTINEL} server error`)) return "server";
  return undefined;
}

/** Extract the granted model list from a 403 scope message, e.g. ['qwen3-6'] → "qwen3-6". */
export function grantedModels(errorMessage: string): string[] {
  const match = GRANTED_RE.exec(errorMessage);
  if (!match) return [];
  return match[1]
    .split(",")
    .map((entry) => entry.trim().replace(/^['"]|['"]$/g, ""))
    .filter(Boolean);
}

const AUTH_TEXT =
  `${SENTINEL} authentication failed (HTTP 401). The key is missing, invalid or revoked — ` +
  "LiteLLM answers `token_not_found_in_db` for an unknown token and `auth_error` \"No api key " +
  "passed in.\" when no bearer is sent. This is a credential problem, not a balance or model " +
  `problem. Create or copy a key at ${API_KEYS_URL} (Alem Plus platform, per-application keys), ` +
  `then run \`/login ${PROVIDER_ID}\` or update \`ALEM_API_KEY\`. ` +
  "Note: Alem scopes each key to specific model ids — a valid key asking for an ungranted id " +
  "answers 403, not 401. Original message: ";

const scopeText = (granted: string[]): string =>
  `${SENTINEL} model not granted to this key (HTTP 403 key_model_access_denied). The key itself ` +
  "was accepted — Alem scopes every key to a model list, and this request named an id outside " +
  (granted.length > 0
    ? `it. This key can only access: ${granted.join(", ")}. `
    : "it. ") +
  `Use \`--model ${PROVIDER_ID}/<one of the granted ids>\` (check \`/model\`), or re-scope the key ` +
  `at ${API_KEYS_URL}. Rotating keys inside the same account does not change the grant. ` +
  "Original message: ";

const RATE_LIMIT_TEXT =
  `${SENTINEL} rate limited (HTTP 429 throttling_error). The keys that carry limits report ` +
  "rpm_limit 10 / tpm_limit 10000 (measured 2026-11-26); the reset time is in the original " +
  "message. pi retries this automatically with backoff — do not restart the turn. " +
  "Original message: ";

const SERVER_TEXT =
  `${SENTINEL} server error (HTTP 500). LiteLLM answers internal_server_error for a broken route ` +
  "and bare proxy exceptions (\"'model'\", \"invalid literal for int()\") for its own bugs; a " +
  "real upstream 500 is transient. pi retries this automatically; if it persists, report it to " +
  "Alem (the proxy logs carry a request id). Original message: ";

/**
 * Return a clearer message for an acted-on Alem error class, or `undefined`
 * when the message should be left exactly as pi produced it. Idempotent
 * (sentinel); the original text is always appended so pi's classifiers keep
 * the tokens they key on.
 */
export function clarifyAlemError(errorMessage: string): string | undefined {
  const trimmed = errorMessage.trim();
  if (!trimmed || trimmed.startsWith(SENTINEL)) return undefined;
  const kind = classifyAlemError(trimmed);
  switch (kind) {
    case "auth":
      return AUTH_TEXT + trimmed;
    case "scope":
      return scopeText(grantedModels(trimmed)) + trimmed;
    case "rate-limit":
      return RATE_LIMIT_TEXT + trimmed;
    case "server":
      return SERVER_TEXT + trimmed;
    default:
      return undefined;
  }
}

/**
 * True when an assistant message is an Alem error worth a persistent TUI help
 * entry at `turn_end` — the two failures a human must fix outside pi: a bad
 * key (auth) and a model the key is not scoped to (scope). Rate-limit and
 * server errors are transient; pi's retry already handles them, so no entry.
 */
export function needsPersistentHelp(message: {
  role: string;
  stopReason?: string;
  provider?: string;
  errorMessage?: string;
}): boolean {
  if (message.role !== "assistant" || message.stopReason !== "error") return false;
  if (message.provider !== PROVIDER_ID) return false;
  const kind = classifyAlemError(message.errorMessage ?? "");
  return kind === "auth" || kind === "scope";
}
