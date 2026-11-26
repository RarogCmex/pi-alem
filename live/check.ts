/**
 * Live verification harness for the Alem provider — run explicitly with
 * `npm run live`, NEVER part of `npm test`.
 *
 * Cost classes (stated per check; the probe ledger
 * research/providers/alem/raw/build-ledger.json proves the discipline):
 *
 *   FREE (rejected pre-inference / no inference — not billed)
 *     - GET /models with the real key (listing is key-scoped, zero inference)
 *     - GET /key/info (reported spend before/after)
 *     - impossible-id POST with max_tokens=1 → 403 key_model_access_denied
 *     - no-auth and fake-key POSTs → 401 (the /login oracle end-to-end)
 *     - reasoning_effort on the chat surface → free 400 UnsupportedParamsError
 *
 *   BOUNDED GENERATION (accepted → bounded client-side, max_tokens ≤ 8;
 *   the 2026-11-26 probe run spent $0 across 16 accepted events / 163 output
 *   tokens, spend stayed 0.0 on every key)
 *     - one "Say OK" per granted id found in the listing
 *
 * Worst case ≈ 2 accepted calls × ≤8 output tokens. Every accepted call is
 * itemized below; a missing usage or an unexpected status fails the check.
 *
 * Key source, in order: `ALEM_API_KEY`, `./secret.env` (KEY1..KEY4),
 * `~/.pi/agent/auth.json` (stored alem credential).
 */

import { readFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const BASE =
  process.env.ALEM_BASE_URL?.trim().replace(/\/+$/, "") || "https://llm.alem.ai/v1";

interface Check {
  name: string;
  costClass: "free" | "bounded";
  pass: boolean;
  detail: string;
  usage?: unknown;
}

const checks: Check[] = [];

function record(check: Check): Check {
  checks.push(check);
  console.log(`${check.pass ? "[PASS]" : "[FAIL]"} ${check.name}  [${check.costClass}]`);
  console.log(`        ${check.detail}`);
  return check;
}

function sha12(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

function loadKeys(): string[] {
  const fromEnv = process.env.ALEM_API_KEY?.trim();
  if (fromEnv) return [fromEnv];
  const here = fileURLToPath(new URL(".", import.meta.url));
  for (const candidate of [join(here, "..", "secret.env"), join(here, "secret.env")]) {
    if (!existsSync(candidate)) continue;
    const text = readFileSync(candidate, "utf8");
    const keys = [...text.matchAll(/^KEY\d+=(.+)$/gm)].map((m) => m[1].trim()).filter(Boolean);
    if (keys.length > 0) return keys;
  }
  try {
    const auth = JSON.parse(readFileSync(join(homedir(), ".pi", "agent", "auth.json"), "utf8"));
    const key = auth?.providers?.alem?.auth?.apiKey;
    if (typeof key === "string" && key) return [key.trim()];
  } catch {
    /* fall through */
  }
  throw new Error("No Alem key found. Set ALEM_API_KEY, put KEY1=… in ./secret.env, or run /login alem.");
}

const KEYS = loadKeys();
console.log(`alem live checks — base ${BASE}, keys: ${KEYS.map((k) => sha12(k)).join(", ")}`);

async function req(
  method: string,
  path: string,
  key: string | null,
  payload?: unknown,
): Promise<{ status: number; body: string }> {
  const headers: Record<string, string> = {};
  if (payload !== undefined) headers["content-type"] = "application/json";
  if (key) headers.authorization = `Bearer ${key}`;
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: payload === undefined ? undefined : JSON.stringify(payload),
    signal: AbortSignal.timeout(30_000),
  });
  return { status: response.status, body: await response.text() };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main(): Promise<void> {
  const key = KEYS[0];

  // --- FREE checks ---------------------------------------------------------
  const listing = await req("GET", "/models", key);
  let granted: string[] = [];
  try {
    granted = (JSON.parse(listing.body).data ?? [])
      .map((entry: any) => entry?.id)
      .filter((id: any) => typeof id === "string");
  } catch {
    /* handled by the check below */
  }
  record({
    name: "GET /models with real key → 200 + key-scoped grant",
    costClass: "free",
    pass: listing.status === 200 && granted.length > 0,
    detail: `status=${listing.status} ids=[${granted.join(", ")}]`,
  });

  const keyInfoBefore = await req("GET", "/key/info", key).catch(() => null);
  let spendBefore: unknown = null;
  try {
    spendBefore = JSON.parse(keyInfoBefore?.body ?? "{}")?.key?.spend ?? JSON.parse(keyInfoBefore?.body ?? "{}")?.spend;
  } catch {
    /* reported below as unreadable */
  }
  record({
    name: "GET /key/info answers (spend readout)",
    costClass: "free",
    pass: keyInfoBefore?.status === 200,
    detail: `status=${keyInfoBefore?.status} spend=${JSON.stringify(spendBefore)}`,
  });

  const noAuth = await req("POST", "/chat/completions", null, {
    model: granted[0] ?? "qwen3-6",
    messages: [{ role: "user", content: "hi" }],
    max_tokens: 1,
  });
  record({
    name: "no bearer → 401 auth_error (login oracle)",
    costClass: "free",
    pass: noAuth.status === 401 && /auth_error|no api key passed in/i.test(noAuth.body),
    detail: `status=${noAuth.status} ${noAuth.body.slice(0, 120)}`,
  });

  const fakeKey = "sk-" + "0".repeat(32);
  const fake = await req("POST", "/chat/completions", fakeKey, {
    model: granted[0] ?? "qwen3-6",
    messages: [{ role: "user", content: "hi" }],
    max_tokens: 1,
  });
  record({
    name: "fake bearer → 401 token_not_found_in_db",
    costClass: "free",
    pass: fake.status === 401 && /token_not_found_in_db|invalid proxy server token/i.test(fake.body),
    detail: `status=${fake.status} ${fake.body.slice(0, 120)}`,
  });

  const impossible = await req("POST", "/chat/completions", key, {
    model: "__pi_live_definitely_not_a_model__",
    messages: [{ role: "user", content: "hi" }],
    max_tokens: 1,
  });
  record({
    name: "impossible id → 403 key_model_access_denied (key valid, scope verdict)",
    costClass: "free",
    pass: impossible.status === 403 && /key_model_access_denied/.test(impossible.body),
    detail: `status=${impossible.status} ${impossible.body.slice(0, 160)}`,
  });

  const unsupported = await req("POST", "/chat/completions", key, {
    model: granted[0] ?? "qwen3-6",
    messages: [{ role: "user", content: "hi" }],
    max_tokens: 1,
    reasoning_effort: "low",
  });
  record({
    name: "reasoning_effort → free 400 UnsupportedParamsError (no-thinking claim)",
    costClass: "free",
    pass: unsupported.status === 400 && /UnsupportedParamsError/.test(unsupported.body),
    detail: `status=${unsupported.status} ${unsupported.body.slice(0, 140)}`,
  });

  // --- BOUNDED checks (max_tokens ≤ 8, paced past the 10 rpm limit) --------
  for (const id of granted.slice(0, 2)) {
    await sleep(6_500); // rpm_limit=10/min on the limited keys
    const gen = await req("POST", "/chat/completions", key, {
      model: id,
      messages: [{ role: "user", content: "Reply with exactly: OK" }],
      max_tokens: 8,
    });
    let usage: unknown = null;
    let finish: unknown = null;
    try {
      const parsed = JSON.parse(gen.body);
      usage = parsed.usage ?? null;
      finish = parsed.choices?.[0]?.finish_reason ?? null;
    } catch {
      /* reported below */
    }
    record({
      name: `bounded generation ${id} (max_tokens=8)`,
      costClass: "bounded",
      pass: gen.status === 200 && usage !== null && typeof (usage as any)?.completion_tokens === "number",
      detail: `status=${gen.status} finish_reason=${JSON.stringify(finish)} usage=${JSON.stringify(usage)}`,
      usage,
    });
  }

  const keyInfoAfter = await req("GET", "/key/info", key).catch(() => null);
  let spendAfter: unknown = null;
  try {
    spendAfter = JSON.parse(keyInfoAfter?.body ?? "{}")?.key?.spend ?? JSON.parse(keyInfoAfter?.body ?? "{}")?.spend;
  } catch {
    /* reported below */
  }
  record({
    name: "spend after the run",
    costClass: "free",
    pass: true,
    detail: `spend before=${JSON.stringify(spendBefore)} after=${JSON.stringify(spendAfter)}`,
  });

  const failed = checks.filter((c) => !c.pass);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
  if (failed.length > 0) {
    console.log("FAILED: " + failed.map((c) => c.name).join("; "));
    process.exit(1);
  }
}

await main();
