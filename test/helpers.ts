/**
 * Shared offline helpers for the test suite: a model from the catalog, a
 * normalized transcript, and a "drive the real adapter, capture the composed
 * error" utility. Every stub lives here so no test can reach the network (the
 * no-network preload would stop it, but the point is that nothing tries).
 */

import assert from "node:assert/strict";
import { normalizeContext } from "@earendil-works/pi-ai";
import type {
  AssistantMessage,
  Model,
  TranscriptContext,
  Usage,
} from "@earendil-works/pi-ai";
import { CATALOG_BY_ID } from "../catalog.ts";
import { DEFAULT_BASE_URL, entryToModel, type GatewayApi } from "../models.ts";

export const ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

export function model(id: string): Model<GatewayApi> {
  const entry = CATALOG_BY_ID.get(id);
  assert.ok(entry, `${id} missing from catalog`);
  return entryToModel(entry, DEFAULT_BASE_URL);
}

export function context(
  overrides: Partial<Parameters<typeof normalizeContext>[0]> = {},
): TranscriptContext {
  return normalizeContext({
    systemPrompt: "You are pi, a coding agent.",
    messages: [{ role: "user", content: "Say hi.", timestamp: Date.now() }],
    ...overrides,
  });
}

/**
 * Drive a real pi-ai adapter against a recorded error body (stub fetch, zero
 * network) and return the `errorMessage` pi composes — the exact string the
 * classifiers and the rewrites will see. This is canon step 0 of error design:
 * never match on a remembered flattening format, match on what pi produced.
 */
export async function composeError(
  api: { stream: (m: any, c: any, o: any) => AsyncIterable<any> },
  target: Model<GatewayApi>,
  status: number,
  body: string,
  transcript: TranscriptContext = context(),
): Promise<{ stopReason?: string; errorMessage?: string }> {
  const stream = api.stream(target, transcript, {
    apiKey: "sk-alem_test_key_not_real",
    fetch: (async () =>
      new Response(body, {
        status,
        headers: { "content-type": "application/json" },
      })) as unknown as typeof fetch,
  });
  let out: { stopReason?: string; errorMessage?: string } = {};
  for await (const event of stream) {
    if (event.type === "error") {
      out = { stopReason: event.error.stopReason, errorMessage: event.error.errorMessage };
    }
    if (event.type === "done") {
      out = {
        stopReason: event.message.stopReason,
        errorMessage: event.message.errorMessage,
      };
    }
  }
  return out;
}

/** An assistant error message shaped the way pi's classifiers receive it. */
export function assistantError(errorMessage: string, provider = "alem"): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "openai-completions",
    provider,
    model: "qwen3-6",
    usage: ZERO_USAGE,
    stopReason: "error",
    errorMessage,
    timestamp: Date.now(),
  };
}
