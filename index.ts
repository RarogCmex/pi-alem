/**
 * Alem Plus (llm.alem.ai) provider for pi.
 *
 * Registers `alem` as a first-class pi-ai provider: the curated six-id
 * catalog (alemllm, qwen3-6 measured windows; kazllm, gemma4, gpt-oss,
 * deepseek-ocr documented), a key-scoped live `GET /v1/models` overlay
 * (Alem scopes every key to a model list, so the listing is what reveals a
 * differently-scoped key's grant), `/login` with zero-inference listing-only
 * validation, and a readability layer over the four measured LiteLLM failure
 * modes (401 auth / 403 key scope / 429 rpm / 500 proxy) — see errors.ts.
 *
 * There is deliberately NO `before_provider_request` hook: the catalog pins
 * `reasoning: false` + `supportsReasoningEffort: false`, so pi never sends
 * `reasoning_effort`/`thinking` (both answered 400 UnsupportedParamsError,
 * c089/c090/c092), and the remaining chat shapes pi builds were accepted by
 * the gateway in the 2026-11-26 probe run. `test/entry.test.ts` asserts the
 * absence — adding a hook must flip that assertion deliberately.
 *
 * pi boundaries, verified against installed pi 1.6.1 / pi-ai 1.6.1: the
 * transient error rewrite runs through `message_end` (applied in place before
 * persistence), the persistent help through `turn_end` (gated on `ctx.hasUI`,
 * because appending after the errored assistant message makes `pi -p` print
 * nothing), and the guard reads OUR rewritten marker at `turn_end` because pi
 * applies `message_end` in place (pitfalls P51).
 */

// NOTE on this import: pi's extension loader aliases the bare
// "@earendil-works/pi-ai" specifier to pi-ai's compat entrypoint, a strict
// superset of the core one that re-exports `openAICompletionsApi`. Subpaths
// other than /compat, /oauth and /providers/all are NOT aliased. tsconfig.json
// mirrors the loader's alias so `npm run typecheck` sees what pi sees, and
// test/no-network.ts mirrors it at runtime for the entry test. This is the
// only pi-runtime-only import in the package; everything else lives in modules
// plain Node can load, which is what makes them testable.
import { openAICompletionsApi } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { clarifyAlemError, needsPersistentHelp } from "./errors.ts";
import { PROVIDER_ID } from "./models.ts";
import { API_KEYS_URL, buildAlemProvider } from "./provider.ts";

const AUTH_HELP_TYPE = "alem-auth-help";
const SCOPE_HELP_TYPE = "alem-scope-help";

export default function (pi: ExtensionAPI) {
  // One rewrite per finalized assistant message, guarded on the message's own
  // provider (never `ctx.model` — it can be stale or foreign) and on the error
  // stop: the readable sentence for the four measured failure modes. Returns
  // a replacement message, which pi applies in place before persisting.
  pi.on("message_end", (event) => {
    const message = event.message;
    if (message.role !== "assistant") return;
    if (message.stopReason !== "error") return;
    if (message.provider !== PROVIDER_ID) return;
    const clarified = clarifyAlemError(message.errorMessage ?? "");
    if (!clarified) return;
    return { message: { ...message, errorMessage: clarified } };
  });

  // Persistent TUI help for the two failures a human must act on outside pi
  // (bad key, model not granted to the key). `ctx.hasUI` is load-bearing: an
  // entry appended after the errored assistant message makes `pi -p` print
  // nothing at all, so print/json mode keeps only the rewritten error bubble.
  // Deduped on customType so a re-emitted turn cannot stack entries; the guard
  // reads OUR rewritten marker, because pi applies `message_end` in place and
  // `turn_end` never sees the raw gateway body (pitfalls P51).
  pi.on("turn_end", (event, ctx) => {
    if (!ctx.hasUI) return;
    if (event.outcome !== "error") return;
    const message = event.message as unknown as {
      role: string;
      stopReason?: string;
      provider?: string;
      errorMessage?: string;
    };
    if (!needsPersistentHelp(message)) return;
    const scope = (message.errorMessage ?? "").startsWith("alem: model not granted to this key");
    const customType = scope ? SCOPE_HELP_TYPE : AUTH_HELP_TYPE;
    if (event.entries.some((entry) => (entry as { customType?: string }).customType === customType)) {
      return;
    }
    const content = scope
      ? "Alem: this key is valid but not granted the requested model (HTTP 403 key_model_access_denied). " +
        "Pick a granted id with `/model` (the key's grant is listed at login and in `GET /v1/models`), " +
        `or re-scope the key at ${API_KEYS_URL}.`
      : "Alem: the API key was rejected (HTTP 401). Run `/login alem` or update `ALEM_API_KEY`; " +
        `keys are provisioned per application at ${API_KEYS_URL}.`;
    return {
      entries: [
        ...event.entries,
        { type: "custom_message", customType, content, display: true },
      ],
    };
  });

  // One route, one adapter: openai-completions is the measured floor (see
  // provider.ts). A model whose api maps nowhere fails closed instead of
  // silently using the wrong surface.
  pi.registerProvider(buildAlemProvider(openAICompletionsApi()));
}
