/**
 * Live model discovery — the dynamic half of a key-scoped catalog.
 *
 * `GET {base}/models` is **authenticated and key-scoped** on this gateway
 * (measured 2026-11-26: an unauthenticated request answers 401 "No api key
 * passed in"; each key answers with exactly the ids in its own grant —
 * qwen3-6 or alemllm). That is the whole point of the overlay here: a key
 * provisioned for another Alem model only reveals it after the listing is
 * read, and this catalog is curated from a four-key probe, so a differently
 * scoped user would otherwise see an empty family.
 *
 * The overlay is deliberately **additive** and **unknowns-only**: known ids keep
 * their curated windows/notes (a live listing does not re-measure them), and a
 * failed or empty listing leaves the baseline untouched instead of emptying
 * the picker.
 *
 * "Known" is one predicate — **known = registered ∪ deliberately excluded**,
 * alias-normalised — applied here and in catalog.ts, so a refresh can neither
 * re-add `reranker`/`text-1024` nor a curated row under a different casing.
 */

import type { RefreshModelsContext } from "@earendil-works/pi-ai";
import { isKnownModelId, normalizeModelId } from "./catalog.ts";
import { unknownModelToModel, type AlemModel } from "./models.ts";

/** `GET /v1/models` body: {"object":"list","data":[{"id":…,"object":"model",…}]}. */
interface ModelsResponse {
  object?: string;
  data?: { id?: unknown }[];
}

/**
 * Pull chat-candidate ids out of a `/models` body. Pure so it is testable
 * offline without a key. Ids already decided about (registered or excluded) are
 * dropped here; the caller only ever sees unknowns.
 */
export function parseModelIds(payload: unknown): string[] {
  if (typeof payload !== "object" || payload === null) return [];
  const data = (payload as ModelsResponse).data;
  if (!Array.isArray(data)) return [];
  const ids: string[] = [];
  for (const entry of data) {
    if (typeof entry !== "object" || entry === null) continue;
    const id = (entry as { id?: unknown }).id;
    if (typeof id !== "string") continue;
    const trimmed = id.trim();
    // The gateway occasionally labels routes with an empty id when a model
    // group is misconfigured; an empty row is not a model.
    if (!trimmed) continue;
    if (isKnownModelId(trimmed)) continue;
    ids.push(trimmed);
  }
  // Dedupe alias-normalised so "Qwen3-6" and "qwen3-6" cannot become two rows.
  const seen = new Set<string>();
  return ids.filter((id) => {
    const key = normalizeModelId(id);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Overlay for discovered ids the catalog does not know. Known and excluded ids
 * are skipped so a plugin update to curated numbers wins without waiting for a
 * refresh; unknown ids get conservative limits and zero cost.
 */
export function buildOverlay(ids: readonly string[], baseUrl: string): AlemModel[] {
  return ids.filter((id) => !isKnownModelId(id)).map((id) => unknownModelToModel(id, baseUrl));
}

/**
 * Resolve the key for the listing call. Prefers pi's effective credential; falls
 * back to the environment so a refresh triggered before `/login` still works.
 * Both paths are trimmed (a trailing newline is the same opaque 401 as a
 * revoked key here).
 */
export function resolveDiscoveryKey(
  context: RefreshModelsContext,
  env: (name: string) => string | undefined = (name) => process.env[name],
): string | undefined {
  const credential = context.credential;
  if (credential?.type === "api_key" && typeof credential.key === "string") {
    const key = credential.key.trim();
    if (key) return key;
  }
  const fromEnv = env("ALEM_API_KEY")?.trim();
  return fromEnv || undefined;
}

/**
 * `fetchModels` implementation. Never throws: returning `[]` leaves the curated
 * baseline (and any previously persisted overlay) untouched, so an offline start
 * degrades to "static catalog" instead of "broken provider".
 */
export async function fetchAlemModels(
  baseUrl: string,
  context: RefreshModelsContext,
  key: string | undefined = resolveDiscoveryKey(context),
  timeoutMs = 8_000,
): Promise<AlemModel[]> {
  if (!context.allowNetwork || context.signal.aborted) return [];

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  context.signal.addEventListener("abort", onAbort, { once: true });

  try {
    const response = await fetch(`${baseUrl.replace(/\/+$/, "")}/models`, {
      headers: key ? { authorization: `Bearer ${key}` } : {},
      signal: controller.signal,
    });
    if (!response.ok) return [];
    const ids = parseModelIds(await response.json());
    return buildOverlay(ids, baseUrl);
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
    context.signal.removeEventListener("abort", onAbort);
  }
}
