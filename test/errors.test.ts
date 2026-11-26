/**
 * The error layer, tested against recorded bodies and pi's REAL classifiers.
 *
 * Two halves:
 *
 *  1. Unit: classifyAlemError / clarifyAlemError over the recorded 401/403/
 *     429/500 bodies — the four measured LiteLLM failure modes — plus
 *     idempotency and the "leave everything else alone" cases.
 *
 *  2. Negative-safety: drive pi-ai's real adapter over each recorded body
 *     (composeError), take the exact string pi composes, and assert that
 *     pi's own isContextOverflow / isRetryableAssistantError classify it the
 *     SAME before and after our rewrite — a rewrite may not turn a permanent
 *     failure into a retry loop or an auth error into a compaction trigger
 *     (pitfalls S33). The overflow bodies are asserted to be classified as
 *     overflow already, which is why errors.ts ships no overflow rewrite.
 */

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
  isContextOverflow,
  isRetryableAssistantError,
  openAICompletionsApi,
} from "@earendil-works/pi-ai";
import {
  CHAT_400_MISSING_MESSAGES,
  CHAT_400_OVERFLOW_ALEMLLM,
  CHAT_400_OVERFLOW_QWEN,
  CHAT_400_UNSUPPORTED_PARAMS,
  CHAT_401_BAD_KEY,
  CHAT_401_NO_KEY,
  CHAT_403_SCOPE_CROSS,
  CHAT_403_SCOPE_QWEN,
  CHAT_429_RPM,
  CHAT_500_PROXY_BUG,
  RERANK_429_RATELIMIT_PREFIX,
  RERANK_500_PROXY_BUG,
  ROUTE_500_INTERNAL,
} from "./fixtures.ts";
import {
  classifyAlemError,
  clarifyAlemError,
  grantedModels,
  needsPersistentHelp,
} from "../errors.ts";
import { assistantError, composeError, model } from "./helpers.ts";

/** pi's exact composition for a bodied error: `<status>: <unwrapped error object>`. */
function composed(status: number, rawBody: string): string {
  const parsed = JSON.parse(rawBody) as { error?: unknown };
  return `${status}: ${JSON.stringify(parsed.error ?? rawBody)}`;
}

const RECORDED: Array<[string, number, string, string]> = [
  // [fixture name, status, raw body, expected kind]
  ["c005 no bearer", 401, CHAT_401_NO_KEY, "auth"],
  ["c006 fake key", 401, CHAT_401_BAD_KEY, "auth"],
  ["c037 scope qwen3-6", 403, CHAT_403_SCOPE_QWEN, "scope"],
  ["c041 cross-scope", 403, CHAT_403_SCOPE_CROSS, "scope"],
  ["c095 rpm 429", 429, CHAT_429_RPM, "rate-limit"],
  ["c072 RateLimitError prefix", 429, RERANK_429_RATELIMIT_PREFIX, "rate-limit"],
  ["r005 internal", 500, ROUTE_500_INTERNAL, "server"],
  ["c047 proxy bug", 500, CHAT_500_PROXY_BUG, "server"],
  ["c075 proxy bug", 500, RERANK_500_PROXY_BUG, "server"],
];

describe("classifyAlemError over recorded bodies (pi-composed strings)", () => {
  for (const [name, status, body, kind] of RECORDED) {
    test(`${name} → ${kind}`, () => {
      assert.equal(classifyAlemError(composed(status, body)), kind);
    });
  }

  test("unrelated errors classify as undefined", () => {
    assert.equal(classifyAlemError(composed(400, CHAT_400_MISSING_MESSAGES)), undefined);
    assert.equal(classifyAlemError(composed(400, CHAT_400_UNSUPPORTED_PARAMS)), undefined);
    assert.equal(classifyAlemError(""), undefined);
    assert.equal(classifyAlemError("some random transport failure"), undefined);
  });
});

describe("clarifyAlemError", () => {
  test("auth: names the credential problem, the platform, /login and the env var", () => {
    const out = clarifyAlemError(composed(401, CHAT_401_BAD_KEY))!;
    assert.ok(out.startsWith("alem: authentication failed (HTTP 401)"));
    assert.ok(out.includes("ALEM_API_KEY"));
    assert.ok(out.includes("/login alem"));
    assert.ok(out.includes("alem.ai"));
    // original appended verbatim — the classifier tokens survive
    assert.ok(out.endsWith(composed(401, CHAT_401_BAD_KEY)));
    assert.ok(out.includes("token_not_found_in_db"));
  });

  test("scope: says the key is VALID, extracts the grant, points at --model", () => {
    const out = clarifyAlemError(composed(403, CHAT_403_SCOPE_CROSS))!;
    assert.ok(out.startsWith("alem: model not granted to this key (HTTP 403"));
    assert.ok(out.includes("key_model_access_denied"));
    assert.ok(out.includes("qwen3-6"), "the granted list is extracted");
    assert.ok(out.includes("--model alem/"));
    assert.ok(out.includes("Rotating keys inside the same account does not change the grant"));
    assert.ok(out.endsWith(composed(403, CHAT_403_SCOPE_CROSS)));
    assert.deepEqual(grantedModels(composed(403, CHAT_403_SCOPE_QWEN)), ["qwen3-6"]);
  });

  test("rate-limit: keeps 429 + Rate limit tokens, says pi retries", () => {
    const raw = composed(429, CHAT_429_RPM);
    const out = clarifyAlemError(raw)!;
    assert.ok(out.startsWith("alem: rate limited (HTTP 429"));
    assert.ok(out.includes("rpm_limit 10"));
    assert.ok(out.endsWith(raw));
    assert.ok(/\b429\b/.test(out) && /rate limit/i.test(out));
  });

  test("server: keeps the 500 token, says pi retries", () => {
    const raw = composed(500, ROUTE_500_INTERNAL);
    const out = clarifyAlemError(raw)!;
    assert.ok(out.startsWith("alem: server error (HTTP 500)"));
    assert.ok(out.endsWith(raw));
    assert.ok(/\b500\b/.test(out));
  });

  test("idempotent — a rewritten message is returned unchanged (undefined)", () => {
    const once = clarifyAlemError(composed(401, CHAT_401_NO_KEY))!;
    assert.equal(clarifyAlemError(once), undefined);
    assert.equal(classifyAlemError(once), "auth");
    const once429 = clarifyAlemError(composed(429, CHAT_429_RPM))!;
    assert.equal(clarifyAlemError(once429), undefined);
    assert.equal(classifyAlemError(once429), "rate-limit");
  });

  test("non-acted-on errors pass through untouched", () => {
    for (const body of [CHAT_400_MISSING_MESSAGES, CHAT_400_UNSUPPORTED_PARAMS]) {
      assert.equal(clarifyAlemError(composed(400, body)), undefined);
    }
  });
});

describe("needsPersistentHelp — only auth and scope get a TUI entry", () => {
  const msg = (errorMessage: string, provider = "alem") => ({
    role: "assistant",
    stopReason: "error",
    provider,
    errorMessage,
  });
  test("auth and scope → true; rate-limit, server, foreign provider → false", () => {
    assert.ok(needsPersistentHelp(msg(composed(401, CHAT_401_NO_KEY))));
    assert.ok(needsPersistentHelp(msg(composed(403, CHAT_403_SCOPE_QWEN))));
    assert.ok(!needsPersistentHelp(msg(composed(429, CHAT_429_RPM))));
    assert.ok(!needsPersistentHelp(msg(composed(500, ROUTE_500_INTERNAL))));
    assert.ok(!needsPersistentHelp(msg(composed(401, CHAT_401_NO_KEY), "openai")));
    assert.ok(!needsPersistentHelp({ role: "assistant", stopReason: "stop", provider: "alem" }));
  });
});

describe("negative-safety against pi's real classifiers (pi-ai 1.6.1)", () => {
  const api = openAICompletionsApi();
  const target = model("qwen3-6");

  const CASES: Array<[string, number, string, { overflow: boolean; retryable: boolean }]> = [
    ["401 no key", 401, CHAT_401_NO_KEY, { overflow: false, retryable: false }],
    ["401 bad key", 401, CHAT_401_BAD_KEY, { overflow: false, retryable: false }],
    ["403 scope", 403, CHAT_403_SCOPE_QWEN, { overflow: false, retryable: false }],
    ["429 rpm", 429, CHAT_429_RPM, { overflow: false, retryable: true }],
    ["500 internal", 500, ROUTE_500_INTERNAL, { overflow: false, retryable: true }],
    ["500 proxy bug", 500, CHAT_500_PROXY_BUG, { overflow: false, retryable: true }],
    ["400 overflow alemllm", 400, CHAT_400_OVERFLOW_ALEMLLM, { overflow: true, retryable: false }],
    ["400 overflow qwen3-6", 400, CHAT_400_OVERFLOW_QWEN, { overflow: true, retryable: false }],
    ["400 unsupported params", 400, CHAT_400_UNSUPPORTED_PARAMS, { overflow: false, retryable: false }],
  ];

  for (const [name, status, body, expected] of CASES) {
    test(`${name}: pi composes it as expected and the rewrite does not change classification`, async () => {
      const { errorMessage } = await composeError(api, target, status, body);
      assert.ok(errorMessage, `${name}: adapter produced no errorMessage`);
      assert.ok(errorMessage.startsWith(`${status}: `), `${name}: composed prefix`);

      const raw = assistantError(errorMessage!);
      assert.equal(isContextOverflow(raw), expected.overflow, `${name}: raw overflow`);
      assert.equal(isRetryableAssistantError(raw), expected.retryable, `${name}: raw retryable`);

      const rewritten = clarifyAlemError(errorMessage!);
      if (rewritten) {
        const after = assistantError(rewritten);
        assert.equal(isContextOverflow(after), expected.overflow, `${name}: rewritten overflow`);
        assert.equal(isRetryableAssistantError(after), expected.retryable, `${name}: rewritten retryable`);
        // the original text survives verbatim inside the rewrite
        assert.ok(rewritten.endsWith(errorMessage!), `${name}: original appended`);
      }
    });
  }

  test("both overflow dialects are already overflow for pi — no rewrite is needed or shipped", async () => {
    for (const body of [CHAT_400_OVERFLOW_ALEMLLM, CHAT_400_OVERFLOW_QWEN]) {
      const { errorMessage } = await composeError(api, target, 400, body);
      assert.ok(isContextOverflow(assistantError(errorMessage!)));
      assert.equal(clarifyAlemError(errorMessage!), undefined, "errors.ts must not touch overflow bodies");
    }
  });
});
