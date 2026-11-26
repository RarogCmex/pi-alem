/**
 * Provider assembly.
 *
 * Split out from `index.ts` so it loads under plain Node (and `node --test`):
 * everything here resolves through pi-ai's core entrypoint. The one symbol that
 * does not — `openAICompletionsApi`, which pi's loader serves from the compat
 * entrypoint — is injected by `index.ts` instead of imported here.
 */

import {
  createProvider,
  envApiKeyAuth,
  type ApiKeyAuth,
  type Provider,
  type ProviderStreams,
} from "@earendil-works/pi-ai";
import { fetchAlemModels } from "./discovery.ts";
import {
  API_KEYS_URL,
  BASE_URL_ENV_VAR,
  buildModels,
  DEFAULT_BASE_URL,
  DOCS_URL,
  PROVIDER_ID,
  resolveBaseUrl,
  type GatewayApi,
} from "./models.ts";

export {
  API_KEYS_URL,
  BASE_URL_ENV_VAR,
  CHAT_COMPAT,
  DEFAULT_BASE_URL,
  DOCS_URL,
  PROVIDER_ID,
  resolveBaseUrl,
} from "./models.ts";

export const API_KEY_AUTH_NAME = "Alem API key";
export const API_KEY_ENV_VAR = "ALEM_API_KEY";

/** Zero-inference validation: unauthenticated => 401 "No api key passed in.". */
const VALIDATION_TIMEOUT_MS = 8_000;

/**
 * Standard stored-key-then-env resolution, plus the Alem-specific touches:
 * a link to the platform during `/login`, and whitespace trimming on both
 * paths — a key pasted with a trailing newline gets the same opaque
 * `401 Authentication Error` as a revoked one (probe c007).
 *
 * Validation is **listing-only**: `GET {base}/models` costs zero inference and
 * needs no model grant. It cannot validate the key on its own, though — an
 * invalid key answers 401 with `token_not_found_in_db`, while a *valid* key on
 * the wrong path answers the same 401 with `No api key passed in.` (see
 * errors.ts), so the two sentences are told apart, and the wrong-path half is
 * surfaced as documentation rather than silently mislabelled "bad key".
 */
export function alemApiKeyAuth(
  fetchImpl: typeof fetch = globalThis.fetch,
  baseUrl: () => string = resolveBaseUrl,
): ApiKeyAuth {
  const base = envApiKeyAuth(API_KEY_AUTH_NAME, [API_KEY_ENV_VAR]);
  return {
    ...base,

    async login(interaction) {
      interaction.signal.throwIfAborted();
      interaction.notify({
        type: "info",
        message:
          "Alem Plus issues keys per application from its platform (Astana Hub); " +
          "the console link and the docs are below. One key is scoped to a single model id.",
        links: [
          { url: API_KEYS_URL, label: "Alem Plus platform" },
          { url: DOCS_URL, label: "AlemLLM API docs" },
        ],
      });
      const entered = await interaction.prompt({
        type: "secret",
        message: API_KEY_AUTH_NAME + " (takes the form sk-…)",
      });
      interaction.signal.throwIfAborted();
      const key = entered.trim();
      if (!key) throw new Error("No API key entered.");
      if (!key.startsWith("sk-")) {
        // Warn, don't reject: formats change, and a rejection here would lock
        // out a user whose key is valid but not the shape we remember.
        interaction.notify({
          type: "info",
          message: "That does not look like an Alem key (expected sk-…). Saving it regardless.",
        });
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), VALIDATION_TIMEOUT_MS);
      try {
        const response = await fetchImpl(`${baseUrl().replace(/\/+$/, "")}/models`, {
          headers: { authorization: `Bearer ${key}` },
          signal: controller.signal,
        });
        const body = await response.text();
        // 401 with the "no key passed" sentence is not the credential's fault:
        // it means the path we asked does not run the bearer middleware at all
        // (measured: {origin}/v1/models without a key answers exactly that, while
        // {origin}/models answers the token verdict). Any other credential
        // complaint is about the key.
        const noAuthPlumbing = /no api key passed in/i.test(body);
        const credentialRejected =
          !response.ok && !noAuthPlumbing && /authentication|invalid proxy server token|token_not_found/i.test(body);
        if (credentialRejected) {
          throw new Error(
            `Alem rejected this key (HTTP ${response.status}). Create or copy it at ${API_KEYS_URL} ` +
              `and paste the exact sk-… value. ${body.slice(0, 200)}`,
          );
        }
        if (response.status === 200) {
          const outcome = describeGrant(body);
          interaction.notify({ type: "info", ...outcome });
        }
      } catch (error) {
        if (error instanceof Error && /Alem rejected this key/.test(error.message)) throw error;
        // A timeout or a network failure is not proof the key is bad: save it
        // and let the first request report. Never half-check, never over-reject.
      } finally {
        clearTimeout(timer);
      }

      return { type: "api_key", key };
    },

    async resolve(input) {
      const resolved = await base.resolve(input);
      const key = resolved?.auth.apiKey?.trim();
      if (!resolved || !key) return undefined;
      return { ...resolved, auth: { ...resolved.auth, apiKey: key } };
    },
  };
}

/**
 * Turn /models into a login-time sentence the user can act on: a scoped key
 * sees one id and only that model works with it.
 */
export function describeGrant(body: string): { message: string } {
  let ids: string[] = [];
  try {
    const parsed = JSON.parse(body) as { data?: Array<{ id?: unknown }> };
    ids = (parsed.data ?? []).map((entry) => entry.id).filter((id): id is string => typeof id === "string");
  } catch {
    return { message: "Key saved. /models did not answer JSON; check it with `pi auth check` if requests fail." };
  }
  if (ids.length === 0) {
    return { message: "Key saved, but /models returned no ids: the grant is empty. Ask Alem Plus to scope the key to a model." };
  }
  return {
    message:
      `Key saved. It is granted ${ids.length} model${ids.length === 1 ? "" : "s"}: ${ids.join(", ")}. ` +
      "Alem scopes keys per model, so use `--model alem/<one of these>` (other ids answer 403).",
  };
}

/**
 * Build the `alem` provider.
 *
 * `models` is the curated baseline, always present and never network-dependent.
 * `fetchModels` layers live discovery on top: pi merges the overlay per id and
 * persists it, so a key scoped to an id this release never saw starts working
 * without a catalog edit, while a failed listing degrades to the baseline.
 *
 * Only `openai-completions` is registered. `/responses` and `/messages` answer
 * 200 on this proxy (LiteLLM adapts them), but they were probed with bodies that
 * are not pi's — the chat surface is the measured floor and carries no second
 * thinking/usage dialect to distrust. README § Surfaces records all three states.
 */
export function buildAlemProvider(
  api: ProviderStreams,
  baseUrl: string = resolveBaseUrl(),
): Provider<GatewayApi> {
  return createProvider<GatewayApi>({
    id: PROVIDER_ID,
    name: "Alem Plus",
    baseUrl,
    auth: { apiKey: alemApiKeyAuth(globalThis.fetch, () => resolveBaseUrl()) },
    models: buildModels(baseUrl),
    fetchModels: (context) => fetchAlemModels(baseUrl, context),
    // One route, one adapter: a model whose api maps nowhere fails closed
    // (pi-ai emits a stream error) instead of silently using the wrong surface.
    api: { "openai-completions": api },
  });
}
