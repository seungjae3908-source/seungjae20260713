/**
 * LOCKED FILE — auto-dev may never rewrite this module (see protected-lock.js).
 *
 * Dual free-tier AI router: Gemini first, Groq on any Gemini failure
 * (429 / 403 / timeout / 5xx / model unavailable / unparsable answer).
 *
 * All parsing and validation below is deterministic: the same model output
 * always produces the same accept/reject decision.
 */

import { readFile, unlink, writeFile, mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve, join } from "node:path";
import { pathToFileURL } from "node:url";

import { sanitizeParams } from "./param-intent.js";

export const PROVIDER_ENV_KEYS = Object.freeze([
  "GEMINI_API_KEY",
  "GEMINI_MODEL",
  "GEMINI_FALLBACK_MODEL",
  "GROQ_API_KEY",
  "GROQ_MODEL",
  "GROQ_FALLBACK_MODEL",
]);

const ENV_FILE_CANDIDATES = Object.freeze([
  "../api-server/.env",
  "/root/seungjae20260713/api-server/.env",
  "/root/alpha-scanner/.env",
]);

/**
 * Model chains — 2026-11-30 normalisation.
 *
 * Removed because the provider answered 404 for them on every cycle:
 *   gemini-2.5-flash-lite  -> "no longer available to new users" (use 3.5-flash-lite)
 *   gemini-2.5-flash       -> same
 *   llama-3.3-70b-versatile, qwen/qwen3-32b -> "model does not exist / no access"
 * Kept because they actually produced accepted answers:
 *   gemini-3.5-flash-lite (13 accepted cycles), openai/gpt-oss-20b (10 cycles)
 * gemini-3.6-flash is kept as the second Gemini rung (answered 200 OK).
 */
const DEFAULT_GEMINI_MODELS = Object.freeze(["gemini-3.5-flash-lite", "gemini-3.6-flash"]);
const DEFAULT_GROQ_MODELS = Object.freeze(["openai/gpt-oss-20b"]);

/** Hard ceilings so a broken provider can never spin the cron cycle. */
export const AI_LIMITS = Object.freeze({ maxAttemptsPerProvider: 2, maxTotalAttempts: 4, maxRetriesPerFailedCode: 1 });
const STRIP_MODELS_PREFIX = /^models\//;

/** Load provider keys from process.env first, then the known .env files. */
export async function loadProviderEnv(labRoot) {
  const envMap = {};
  for (const key of PROVIDER_ENV_KEYS) {
    const value = process.env[key];
    if (typeof value === "string" && value.trim()) envMap[key] = value.trim();
  }
  for (const candidate of ENV_FILE_CANDIDATES) {
    const filePath = candidate.startsWith("/") ? candidate : resolve(labRoot, candidate);
    let raw;
    try {
      raw = await readFile(filePath, "utf8");
    } catch {
      continue;
    }
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const name = trimmed.slice(0, eq).trim();
      if (!PROVIDER_ENV_KEYS.includes(name) || envMap[name]) continue;
      let value = trimmed.slice(eq + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (value) envMap[name] = value;
    }
  }
  return envMap;
}

export function providerAvailability(envMap) {
  return Object.freeze({
    gemini: Boolean(envMap?.GEMINI_API_KEY),
    groq: Boolean(envMap?.GROQ_API_KEY),
  });
}

function normalizeModelName(raw) {
  const value = String(raw ?? "").trim();
  return value.replace(STRIP_MODELS_PREFIX, "");
}

function modelChain(envMap, primaryKey, fallbackKey, defaults) {
  const chain = [];
  const primary = normalizeModelName(envMap?.[primaryKey]);
  const fallback = normalizeModelName(envMap?.[fallbackKey]);
  if (primary) chain.push(primary);
  for (const name of [fallback, ...defaults]) {
    if (name && !chain.includes(name)) chain.push(name);
  }
  return chain;
}

export function geminiModelChain(envMap) {
  return modelChain(envMap, "GEMINI_MODEL", "GEMINI_FALLBACK_MODEL", DEFAULT_GEMINI_MODELS);
}

/**
 * Groq chain order is fixed (llama-3.3-70b -> qwen3-32b -> gpt-oss-20b) so a
 * single model's per-model quota exhaustion cannot stop the fallback.
 * A custom model set in GROQ_MODEL/GROQ_FALLBACK_MODEL is tried first, then the
 * standard chain.
 */
export function groqModelChain(envMap) {
  const chain = [];
  for (const name of [normalizeModelName(envMap?.GROQ_MODEL), normalizeModelName(envMap?.GROQ_FALLBACK_MODEL)]) {
    if (name && !DEFAULT_GROQ_MODELS.includes(name) && !chain.includes(name)) chain.push(name);
  }
  for (const name of DEFAULT_GROQ_MODELS) {
    if (!chain.includes(name)) chain.push(name);
  }
  return chain;
}

function classifyStatus(status) {
  if (status === 429) return "rate_limited";
  if (status === 403) return "forbidden";
  if (status === 401) return "unauthorized";
  if (status === 404) return "model_unavailable";
  if (status === 400 || status === 422) return "bad_request";
  if (status >= 500) return "server_error";
  return "http_error";
}

function parseRetryAfterMs(headers) {
  const raw = headers?.get?.("retry-after");
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 60 * 60 * 1000);
  const when = Date.parse(raw);
  if (Number.isFinite(when)) return Math.max(0, Math.min(when - Date.now(), 60 * 60 * 1000));
  return null;
}

/** Strip anything that looks like a provider key before it reaches a log/record. */
export function redactSecrets(text) {
  return String(text ?? "")
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, "AIza***REDACTED***")
    .replace(/gsk_[0-9A-Za-z]{10,}/g, "gsk_***REDACTED***")
    .replace(/(x-goog-api-key|Authorization)["'\s:]+[^",}\s]+/gi, "$1 ***REDACTED***")
    .slice(0, 400);
}

async function readBodySnippet(response) {
  try {
    const text = await response.text();
    return redactSecrets(text);
  } catch {
    return "";
  }
}

async function requestJson(url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    return { response, timedOut: false };
  } catch (error) {
    const aborted = error?.name === "AbortError" || controller.signal.aborted;
    return {
      response: null,
      timedOut: aborted,
      error,

      retryAfterMs: null,
    };
  } finally {
    clearTimeout(timer);
  }
}

function extractGeminiText(data) {
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return "";
  return parts.map((part) => (typeof part?.text === "string" ? part.text : "")).join("").trim();
}

function extractGroqText(data) {
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("").trim();
  }
  return "";
}

/**
 * Single provider attempt. Never throws.
 * @returns {Promise<{ok:boolean, provider:string, model:string, text?:string, code?:string, status?:number, retryAfterMs?:number|null, detail?:string}>}
 */
export async function callGeminiModel({ apiKey, model, prompt, system, maxOutputTokens = 900, timeoutMs = 20_000 }) {
  const base = { provider: "gemini", model };
  if (!apiKey) return { ...base, ok: false, code: "missing_api_key" };
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const body = {
    generationConfig: { temperature: 0.2, maxOutputTokens, topP: 0.9 },
    contents: [{ role: "user", parts: [{ text: system ? `${system}\n\n${prompt}` : prompt }] }],
  };
  const { response, timedOut, error, retryAfterMs } = await requestJson(
    url,
    { method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey }, body: JSON.stringify(body) },
    timeoutMs,
  );
  if (!response) {
    return { ...base, ok: false, code: timedOut ? "timeout" : "network_error", retryAfterMs, detail: redactSecrets(error?.message ?? "") };
  }
  if (!response.ok) {
    return {
      ...base,
      ok: false,
      code: classifyStatus(response.status),
      status: response.status,
      retryAfterMs: parseRetryAfterMs(response.headers),
      detail: await readBodySnippet(response),
    };
  }
  let data;
  try {
    data = await response.json();
  } catch {
    return { ...base, ok: false, code: "unparsable_response" };
  }
  const text = extractGeminiText(data);
  if (!text) {
    return { ...base, ok: false, code: "empty_completion", detail: redactSecrets(JSON.stringify(data?.promptFeedback ?? {})) };
  }
  return { ...base, ok: true, text };
}

export async function callGroqModel({ apiKey, model, prompt, system, maxOutputTokens = 900, timeoutMs = 20_000 }) {
  const base = { provider: "groq", model };
  if (!apiKey) return { ...base, ok: false, code: "missing_api_key" };
  const messages = [];
  if (system) messages.push({ role: "system", content: system });
  messages.push({ role: "user", content: prompt });
  const { response, timedOut, error, retryAfterMs } = await requestJson(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, temperature: 0.2, max_tokens: maxOutputTokens, messages }),
    },
    timeoutMs,
  );
  if (!response) {
    return { ...base, ok: false, code: timedOut ? "timeout" : "network_error", retryAfterMs, detail: redactSecrets(error?.message ?? "") };
  }
  if (!response.ok) {
    return {
      ...base,
      ok: false,
      code: classifyStatus(response.status),
      status: response.status,
      retryAfterMs: parseRetryAfterMs(response.headers),
      detail: await readBodySnippet(response),
    };
  }
  let data;
  try {
    data = await response.json();
  } catch {
    return { ...base, ok: false, code: "unparsable_response" };
  }
  const text = extractGroqText(data);
  if (!text) return { ...base, ok: false, code: "empty_completion" };
  return { ...base, ok: true, text };
}

/** Codes that mean "try the next model of the same provider" rather than "give up on this provider". */
const SAME_PROVIDER_RETRY_CODES = new Set(["model_unavailable", "bad_request", "empty_completion", "unparsable_response", "server_error"]);

/**
 * Gemini quota is project-wide, so a 429 means "switch provider".
 * Groq limits are per model, so a 429/403 on one model still allows the next
 * model of the same provider to succeed.
 */
const PROVIDER_RETRY_CODES = Object.freeze({
  gemini: SAME_PROVIDER_RETRY_CODES,
  groq: new Set([...SAME_PROVIDER_RETRY_CODES, "rate_limited", "forbidden"]),
});

/**
 * Gemini (all models) -> Groq (all models). Returns the first usable answer
 * plus a full attempt trail for the cycle record.
 */
export async function routeDualAi({ envMap, prompt, system, maxOutputTokens = 900, timeoutMs = 20_000, accept = null, limits = AI_LIMITS }) {
  const attempts = [];
  const chains = [
    { provider: "gemini", models: geminiModelChain(envMap), call: callGeminiModel, apiKey: envMap?.GEMINI_API_KEY },
    { provider: "groq", models: groqModelChain(envMap), call: callGroqModel, apiKey: envMap?.GROQ_API_KEY },
  ];
  const summary = {};
  for (const chain of chains) {
    if (!chain.apiKey) {
      attempts.push({ provider: chain.provider, model: null, ok: false, code: "missing_api_key" });
      summary[chain.provider] = "missing_api_key";
      continue;
    }
    if (attempts.length >= limits.maxTotalAttempts) {
      summary[chain.provider] = "skipped_attempt_budget";
      continue;
    }
    let triedForProvider = 0;
    for (const model of chain.models) {
      if (triedForProvider >= limits.maxAttemptsPerProvider) break;
      if (attempts.length >= limits.maxTotalAttempts) break;
      triedForProvider += 1;
      const result = await chain.call({ apiKey: chain.apiKey, model, prompt, system, maxOutputTokens, timeoutMs });
      const accepted = result.ok && (typeof accept === "function" ? accept(result.text) : true);
      attempts.push({
        provider: chain.provider,
        model,
        ok: Boolean(result.ok),
        accepted: Boolean(accepted),
        code: result.ok ? (accepted ? "ok" : "rejected_by_validator") : result.code,
        status: result.status ?? null,
        retryAfterMs: result.retryAfterMs ?? null,
        detail: result.detail ? redactSecrets(result.detail) : null,
      });
      if (accepted) {
        summary[chain.provider] = "ok";
        return { ok: true, provider: chain.provider, model, text: result.text, attempts, summary, fellBack: chain.provider !== "gemini" };
      }
      // 401/403 on the first model means the credential is the problem: trying
      // the next model of the same provider cannot fix it.
      if (result.ok === false && (result.code === "unauthorized" || result.code === "forbidden")) {
        summary[chain.provider] = result.code;
        break;
      }
      if (result.ok === false && !(PROVIDER_RETRY_CODES[chain.provider] ?? SAME_PROVIDER_RETRY_CODES).has(result.code)) {
        summary[chain.provider] = result.code;
        break;
      }
      if (result.ok === true && !accepted) {
        summary[chain.provider] = "rejected_by_validator";
        continue;
      }
      summary[chain.provider] = result.ok ? "exhausted" : result.code;
    }
    if (!summary[chain.provider]) summary[chain.provider] = "exhausted";
  }
  return { ok: false, provider: null, model: null, text: null, attempts, summary, fellBack: true };
}

/* ------------------------------------------------------------------ *
 * Deterministic markdown/code parsing
 * ------------------------------------------------------------------ */

const FENCE = /```([A-Za-z0-9_+-]*)[ \t]*\r?\n([\s\S]*?)```/g;
const JS_LANGS = new Set(["js", "javascript", "mjs", "cjs", "node"]);

/** Extract every fenced block, in document order. Deterministic. */
export function extractCodeBlocks(text) {
  const source = typeof text === "string" ? text : "";
  const blocks = [];
  FENCE.lastIndex = 0;
  let match;
  while ((match = FENCE.exec(source)) !== null) {
    const lang = String(match[1] || "").toLowerCase();
    const code = match[2].replace(/^\s*\n/, "");
    blocks.push({ index: blocks.length, lang, code, isJavaScript: JS_LANGS.has(lang) || (lang === "" && looksLikeModule(code)) });
  }
  return blocks;
}

function looksLikeModule(code) {
  return /export\s+(?:async\s+)?(?:function|const|let|class)\s/.test(code) && !/^\s*[{[]/.test(code);
}

/** Prefer the first explicit ```js/```javascript block, else the first JS-looking block. */
export function pickCandidateCode(text) {
  const blocks = extractCodeBlocks(text);
  if (blocks.length === 0) return null;
  const explicit = blocks.find((block) => block.lang && JS_LANGS.has(block.lang));
  if (explicit) return explicit;
  const heuristic = blocks.find((block) => block.isJavaScript);
  return heuristic ?? null;
}

/** Strip fences so a JSON payload that the model wrapped in ```json can still be read. */
export function stripFences(text) {
  return String(text ?? "").replace(/```[A-Za-z0-9_+-]*/g, "").trim();
}

/** Deterministically pull the first balanced JSON object out of a reply. */
export function extractJsonObject(text) {
  const source = stripFences(text);
  const start = source.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < source.length; index += 1) {
    const char = source[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(source.slice(start, index + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * Static + dynamic validation of a candidate auto-features module
 * ------------------------------------------------------------------ */

const FORBIDDEN_PATTERNS = Object.freeze([
  { pattern: /\bimport\s+(?:[\w*{$]|\()/m, reason: "imports_are_forbidden" },
  { pattern: /\brequire\s*\(/m, reason: "require_is_forbidden" },
  { pattern: /\bimport\s*\(/m, reason: "dynamic_import_is_forbidden" },
  { pattern: /\bprocess\s*\./m, reason: "process_access_is_forbidden" },
  { pattern: /\bchild_process\b/m, reason: "child_process_is_forbidden" },
  { pattern: /\bnode:(?:fs|net|http|https|child_process|worker_threads|vm|os|dns|tls)\b/m, reason: "node_io_is_forbidden" },
  { pattern: /\bfetch\s*\(/m, reason: "network_is_forbidden" },
  { pattern: /\bDate\s*\.\s*now\b/m, reason: "clock_access_is_forbidden" },
  { pattern: /\bnew\s+Date\b/m, reason: "clock_access_is_forbidden" },
  { pattern: /\bMath\s*\.\s*random\b/m, reason: "randomness_is_forbidden" },
  { pattern: /\beval\s*\(/m, reason: "eval_is_forbidden" },
  { pattern: /\bnew\s+Function\b/m, reason: "dynamic_code_is_forbidden" },
  { pattern: /\bglobalThis\b/m, reason: "global_access_is_forbidden" },
  { pattern: /\bwhile\s*\(\s*true\s*\)/m, reason: "unbounded_loop_is_forbidden" },
  { pattern: /\bfor\s*\(\s*;\s*;\s*\)/m, reason: "unbounded_loop_is_forbidden" },
]);

export const REQUIRED_EXPORTS = Object.freeze(["deriveAutoFeatures"]);

/**
 * Remove comments before static analysis so prose like "no imports, no globals"
 * can never be mistaken for an import statement. Deterministic and
 * string-literal aware (quotes are preserved verbatim).
 */
export function stripComments(code) {
  const source = typeof code === "string" ? code : "";
  let output = "";
  let state = "code";
  let quote = "";
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];
    if (state === "code") {
      if (char === "/" && next === "/") { state = "line"; index += 1; continue; }
      if (char === "/" && next === "*") { state = "block"; index += 1; continue; }
      if (char === '"' || char === "'" || char === "`") { state = "string"; quote = char; output += char; continue; }
      output += char;
      continue;
    }
    if (state === "line") {
      if (char === "\n") { state = "code"; output += char; }
      continue;
    }
    if (state === "block") {
      if (char === "*" && next === "/") { state = "code"; index += 1; }
      continue;
    }
    // string
    if (char === "\\") { output += char + (next ?? ""); index += 1; continue; }
    if (char === quote) { state = "code"; quote = ""; }
    output += char;
  }
  return output;
}

/** Pure static gate; returns {ok, reasons[]}. */
export function staticValidateCandidate(code, { maxChars = 24_000 } = {}) {
  const reasons = [];
  if (typeof code !== "string" || code.trim().length < 40) reasons.push("code_too_short");
  if (typeof code === "string" && code.length > maxChars) reasons.push("code_too_long");
  const source = typeof code === "string" ? code : "";
  const analyzable = stripComments(source);
  for (const { pattern, reason } of FORBIDDEN_PATTERNS) {
    if (pattern.test(analyzable)) reasons.push(reason);
  }
  for (const name of REQUIRED_EXPORTS) {
    const exportPattern = new RegExp(`export\\s+(?:async\\s+)?(?:function|const|let|var)\\s+${name}\\b`, "m");
    if (!exportPattern.test(analyzable)) reasons.push(`missing_export:${name}`);
  }
  if (!/AUTO_FEATURE_KEYS|feature\s*[Kk]eys|keys\s*[:=]/m.test(analyzable)) reasons.push("missing_feature_key_list");
  return { ok: reasons.length === 0, reasons };
}

const FIXTURE_INPUTS = Object.freeze([
  {},
  null,
  { return5: 0.02, return20: 0.01, emaGap: 0.004, rsiCentered: 12, macdHistogramPct: 0.001, atrPct: 0.01, volumeRatio: 1.4 },
  { return5: -0.05, return20: 0.03, emaGap: -0.02, rsiCentered: -30, macdHistogramPct: -0.002, atrPct: 0.05, volumeRatio: 0.6, fundingRate: -0.0004, foreignNetRatio: 0.2, institutionNetRatio: -0.1, openInterestChange: 0.03, longShortBias: 0.4 },
  { return5: Number.NaN, return20: Number.POSITIVE_INFINITY, emaGap: "0.1", rsiCentered: null, atrPct: undefined, volumeRatio: -3, fundingRate: 1e9 },
  { return5: 1e12, return20: -1e12, emaGap: 1e12, rsiCentered: 1e12, macdHistogramPct: 1e12, atrPct: 1e12, volumeRatio: 1e12 },
]);

function readNumericFeatureRecord(output) {
  if (!output || typeof output !== "object" || Array.isArray(output)) {
    return { ok: false, reason: `output_not_object:${Array.isArray(output) ? "array" : typeof output}` };
  }
  const entries = Object.entries(output);
  if (entries.length === 0) return { ok: false, reason: "output_empty" };
  for (const [key, value] of entries) {
    if (typeof value !== "number" || !Number.isFinite(value)) return { ok: false, reason: `non_finite_output:${key}` };
  }
  return { ok: true, keys: entries.map(([key]) => key).sort() };
}

/**
 * Deterministic dynamic gate: import the candidate in an isolated staging file,
 * exercise it with hostile fixtures, and require finite, stable, bounded output.
 */
export async function dynamicValidateCandidate(code, { labRoot, stagingDir = join(labRoot, "docs/research-loop/.staging"), limit = 8 } = {}) {
  const reasons = [];
  await mkdir(stagingDir, { recursive: true });
  const digest = createHash("sha256").update(code).digest("hex").slice(0, 16);
  const file = join(stagingDir, `auto-features.${digest}.mjs`);
  try {
    await writeFile(file, code, { encoding: "utf8", mode: 0o600 });
    const module = await import(`${pathToFileURL(file).href}?v=${digest}`);
    const derive = module.deriveAutoFeatures;
    if (typeof derive !== "function") return { ok: false, reasons: ["deriveAutoFeatures_not_callable"] };

    let referenceKeys = null;
    const outputs = [];
    for (const [index, fixture] of FIXTURE_INPUTS.entries()) {
      let output;
      try {
        output = derive(fixture);
      } catch (error) {
        reasons.push(`threw_on_fixture:${index}`);
        continue;
      }
      const verdict = readNumericFeatureRecord(output);
      if (!verdict.ok) {
        reasons.push(`${verdict.reason}@fixture:${index}`);
        continue;
      }
      for (const [key, value] of Object.entries(output)) {
        if (Math.abs(value) > limit) reasons.push(`out_of_range:${key}@fixture:${index}`);
      }
      if (referenceKeys === null) referenceKeys = verdict.keys;
      else if (verdict.keys.join(",") !== referenceKeys.join(",")) reasons.push(`unstable_key_set@fixture:${index}`);
      outputs.push(JSON.stringify(output));
    }
    if (referenceKeys === null) reasons.push("no_valid_output");
    if (referenceKeys && referenceKeys.length < 1) reasons.push("empty_feature_set");

    // Determinism: calling twice with identical input must yield identical output.
    const stableInput = FIXTURE_INPUTS[3];
    try {
      const first = JSON.stringify(derive(stableInput));
      const second = JSON.stringify(derive(stableInput));
      if (first !== second) reasons.push("non_deterministic_output");
    } catch {
      reasons.push("threw_on_determinism_probe");
    }

    const fallback = module.deriveAutoFeaturesSafely;
    if (typeof fallback === "function") {
      try {
        const safe = fallback({ return5: Number.NaN });
        if (!readNumericFeatureRecord(safe).ok) reasons.push("safe_wrapper_invalid_output");
      } catch {
        reasons.push("safe_wrapper_threw");
      }
    }
    return { ok: reasons.length === 0, reasons: [...new Set(reasons)], keys: referenceKeys ?? [] };
  } catch (error) {
    return { ok: false, reasons: [`module_load_failed:${String(error?.message ?? error).slice(0, 160)}`], keys: [] };
  } finally {
    try {
      await unlink(file);
    } catch {
      /* staging cleanup is best effort */
    }
  }
}

/* ------------------------------------------------------------------ *
 * Hypothesis payload parsing
 * ------------------------------------------------------------------ */

export const TARGET_ALIASES = Object.freeze({
  "crypto-futures-1h": ["crypto-futures-1h", "futures-1h", "futures_1h", "crypto_futures_1h", "crypto-futures"],
  "spot-upbit-4h": ["spot-upbit-4h", "spot_upbit_4h", "upbit-spot-4h", "upbit_spot_4h", "spot", "upbit"],
  "kr-stock-1d": ["kr-stock-1d", "kr_stock_1d", "kr-stock", "kospi"],
  "us-stock-1d": ["us-stock-1d", "us_stock_1d", "us-stock", "sp500"],
});

export function canonicalTarget(raw) {
  const value = String(raw ?? "").trim().toLowerCase().replace(/\s+/g, "-");
  if (!value) return null;
  for (const [canonical, aliases] of Object.entries(TARGET_ALIASES)) {
    if (aliases.includes(value)) return canonical;
  }
  for (const [canonical, aliases] of Object.entries(TARGET_ALIASES)) {
    if (aliases.some((alias) => value.includes(alias))) return canonical;
  }
  return null;
}

// Param bounds/clamping live in param-intent.js so the router, the loop and
// apply-hypothesis-params.js can never disagree about a valid parameter set.

/**
 * Deterministic interpretation of the model reply.
 * @returns {{ok:boolean, payload:object|null, warnings:string[], code:object|null}}
 */
export function parseHypothesisPayload(text, { fallbackTarget = null } = {}) {
  const warnings = [];
  const json = extractJsonObject(text);
  if (!json) return { ok: false, payload: null, warnings: ["no_json_object"], code: pickCandidateCode(text) };
  const hypothesis = String(json.hypothesis ?? json.idea ?? json.proposal ?? "").trim();
  const target = canonicalTarget(json.target) ?? fallbackTarget;
  if (!hypothesis) warnings.push("missing_hypothesis");
  if (!target) warnings.push("missing_target");
  const { params, warnings: paramWarnings } = sanitizeParams(json.params ?? json.hyperparameters);
  warnings.push(...paramWarnings);
  const focus = ["long_rebound", "short_distribution", "calibration", "general"].includes(json.focus)
    ? json.focus
    : "general";
  return {
    ok: Boolean(hypothesis && target),
    payload: {
      target,
      hypothesis,
      focus,
      params,
      codeIntent: Boolean(json.codeIntent ?? json.code_intent ?? false),
      notes: typeof json.notes === "string" ? json.notes.slice(0, 600) : "",
    },
    warnings,
    code: pickCandidateCode(text),
  };
}
