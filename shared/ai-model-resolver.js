/**
 * 무료 AI 모델 레지스트리 · 자동 탐색 · 로테이션 · 캐시 (v3)
 * 2026-12-01 / AI 연구센터 안정화
 *
 * 이 파일이 Gemini / Groq 모델 선택의 **단일 소스**다.
 * 다른 코드는 모델 ID를 하드코딩하지 말고 이 모듈을 호출해야 한다.
 *
 * 핵심 동작
 *   1) 레지스트리: 모델별 접근 가능 여부·무료 여부·기능·성공/실패 시각·실패 유형·
 *      응답 시간·사용 제한 상태·우선순위·마지막 검증 시각을 캐시에 보존한다.
 *   2) 로테이션: 404(폐기) → 즉시 제외, 429(쿼터) → Retry-After 만큼 제외,
 *      5xx/타임아웃 → 1회 재시도 후 다음 모델, 401/403 → 인증 오류로 즉시 중단,
 *      400 → 요청 형식 문제로 진단 후 중단(무의미한 순환 금지), 토큰 초과 → 다음 모델.
 *   3) 자동 복구: 캐시가 비었거나 손상됐거나 전부 실패하면 공급자 모델 목록 API로 재탐색.
 *   4) 캐시: 원자적 tmp→rename + 배타적 잠금(.lock). 손상 시에도 throw 하지 않는다.
 *   5) 폴백: Gemini 전체 제한 → Groq, 둘 다 불가 → deterministic-fallback(작업 보존).
 *
 * 무료 여부 판정(정직한 표기)
 *   FREE_CONFIRMED : 무료 키로 실제 200 응답을 받아 사용 가능 확인
 *   FREE_LIKELY    : 무료 티어 제공이 알려진 계열(fast/flash 계열), 아직 미검증 → 선택 가능
 *   FREE_STATUS_UNKNOWN : 목록에는 있으나 무료 여부 불명 → **검증 전 선택하지 않음**
 *   PAID_ONLY      : 유료 전용으로 알려진 계열(pro/ultra 등) → 선택 제외
 *
 * 보안: API 키는 저장/로그/캐시에 남기지 않는다. Gemini 키는 URL이 아니라 헤더로 전달한다.
 * 안전: 백테스트·누수 판정·승격 판정은 기존 결정론적 코드 담당. 이 모듈은 모델 선택만 한다.
 */

import { readFile, writeFile, rename, mkdir, chmod, open, unlink, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

export const CACHE_SCHEMA_VERSION = 3;
export const DEFAULT_CACHE_PATH = '/root/seungjae20260713/data/ai-working-models.json';
export const DEFAULT_LOCK_STALE_MS = 10_000;

/** 정적 시드 우선순위(가용성·무료 여부는 레지스트리가 우선). */
export const MODEL_PRIORITIES = Object.freeze({
  gemini: Object.freeze([
    'gemini-3.5-flash-lite',
    'gemini-3.6-flash',
    'gemini-3.8-flash',
    'gemini-flash-lite-latest',
    'gemini-flash-latest',
    'gemini-3.1-flash-lite',
  ]),
  groq: Object.freeze([
    'openai/gpt-oss-20b',
    'qwen/qwen3.8-27b',
    'openai/gpt-oss-120b',
    'openai/gpt-oss-safeguard-20b',
  ]),
});

/** 2026-12-01 실측 404(폐기/접근불가) — 후보에서 항상 제외. */
export const KNOWN_DEAD_MODELS = Object.freeze([
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.0-flash',
  'llama-3.3-70b-versatile',
  'llama-3.1-8b-instant',
  'qwen/qwen3-32b',
]);

const PROVIDER_ENDPOINTS = Object.freeze({
  gemini: { list: 'https://generativelanguage.googleapis.com/v1beta/models' },
  groq: { list: 'https://api.groq.com/openai/v1/models' },
});

/** 무료 티어 제공이 알려진 모델 계열(선택 허용, 성공 시 FREE_CONFIRMED 로 승격) */
const FREE_LIKELY_PATTERNS = Object.freeze({
  gemini: [/^gemini-[\d.]*-flash-lite$/, /^gemini-[\d.]*-flash$/, /^gemini-flash-lite-latest$/, /^gemini-flash-latest$/],
  groq: [/^openai\/gpt-oss-/, /^qwen\//, /^llama-[\d.]/, /^allam-/],
});
/** 유료 전용으로 알려진 계열 — 선택 제외 */
const PAID_ONLY_PATTERNS = Object.freeze({
  gemini: [/-pro/, /-ultra/, /^gemini-4-/, /deep-research/, /antigravity/, /^lyria/, /^veo/, /^imagen/],
  groq: [],
});
const GEMINI_NON_TEXT = /(?:image|tts|audio|embedding|embed|veo|imagen|lyria|nano-banana|computer-use|robotics|deep-research|antigravity|transcribe|gemma|aqa|learnlm)/i;

/* ── 유틸 ────────────────────────────────────────────── */
export function maskSecret(value, keep = 0) {
  const s = String(value ?? '');
  if (!s) return '';
  return keep <= 0 ? '<redacted>' : `${s.slice(0, keep)}<redacted>`;
}

export function sanitizeMessage(input) {
  return String(input ?? '')
    .replace(/[A-Za-z0-9_-]{24,}/g, '<redacted>')
    .replace(/key=[^&\s]+/gi, 'key=<redacted>')
    .replace(/Bearer\s+\S+/gi, 'Bearer <redacted>')
    .slice(0, 300);
}

export function resolveCachePath(input) {
  const raw = input || process.env.AI_MODEL_CACHE_PATH || DEFAULT_CACHE_PATH;
  return raw.startsWith('/') ? raw : resolve(process.cwd(), raw);
}

/* ── 오류 분류 ───────────────────────────────────────── */
export const FAILURE_TYPES = Object.freeze({
  MODEL_GONE: 'MODEL_GONE',            // 404 폐기/미지원
  RATE_LIMITED: 'RATE_LIMITED',        // 429
  AUTH: 'AUTH',                        // 401
  FORBIDDEN: 'FORBIDDEN',              // 403
  BAD_REQUEST: 'BAD_REQUEST',          // 400/422 (모델 무관 요청 문제)
  TOKEN_LIMIT: 'TOKEN_LIMIT',          // 413 / context length
  SERVER: 'SERVER_ERROR',              // 5xx
  TIMEOUT: 'TIMEOUT',                  // abort/network
  UNPARSABLE: 'UNPARSABLE_RESPONSE',
  UNKNOWN: 'UNKNOWN',
});

export function classifyFailure(status, errorText = '') {
  const code = Number(status);
  const text = String(errorText || '').toLowerCase();
  if (code === 0 || code === -1) return { type: FAILURE_TYPES.TIMEOUT, retryable: true, action: 'retry_then_rotate' };
  if (code === 401) return { type: FAILURE_TYPES.AUTH, retryable: false, action: 'stop_provider' };
  if (code === 403) return { type: FAILURE_TYPES.FORBIDDEN, retryable: false, action: 'stop_provider' };
  if (code === 404) return { type: FAILURE_TYPES.MODEL_GONE, retryable: false, action: 'exclude_model' };
  if (code === 429) return { type: FAILURE_TYPES.RATE_LIMITED, retryable: false, action: 'cooldown_and_rotate' };
  if (code === 413 || /context length|token limit|too many tokens|maximum context/.test(text)) {
    return { type: FAILURE_TYPES.TOKEN_LIMIT, retryable: false, action: 'rotate' };
  }
  if (code === 400 || code === 409 || code === 422) {
    if (/model|deprecat|not found|unsupported/i.test(text)) return { type: FAILURE_TYPES.MODEL_GONE, retryable: false, action: 'exclude_model' };
    return { type: FAILURE_TYPES.BAD_REQUEST, retryable: false, action: 'stop_provider' };
  }
  if (code >= 500) return { type: FAILURE_TYPES.SERVER, retryable: true, action: 'retry_then_rotate' };
  return { type: FAILURE_TYPES.UNKNOWN, retryable: false, action: 'rotate' };
}

export function classifyStatus(status) {
  const code = Number(status);
  if (code >= 200 && code < 300) return 'ok';
  return classifyFailure(code).retryable ? 'rotate' : (classifyFailure(code).action === 'stop_provider' ? 'stop' : 'rotate');
}

export function reasonForStatus(status) {
  const code = Number(status);
  if (code >= 200 && code < 300) return 'OK';
  return classifyFailure(code).type;
}

export function parseRetryAfterMs(headers) {
  const raw = headers?.get?.('retry-after') ?? headers?.['retry-after'];
  if (!raw) return null;
  const n = Number(raw);
  if (Number.isFinite(n)) return Math.max(0, n * 1000);
  const at = Date.parse(String(raw));
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

/* ── 캐시/레지스트리 ─────────────────────────────────── */
export function emptyCache() {
  return { schemaVersion: CACHE_SCHEMA_VERSION, updatedAt: null, providers: {}, registry: { gemini: { models: {} }, groq: { models: {} } }, history: [] };
}

function normalizeModel(raw) {
  return String(raw ?? '').trim().replace(/^models\//, '');
}

/** v1/v2 → v3 마이그레이션(기존 캐시를 버리지 않고 승계) */
export function migrateCache(input) {
  const cache = emptyCache();
  if (!input || typeof input !== 'object') return cache;
  cache.updatedAt = input.updatedAt ?? null;
  cache.history = Array.isArray(input.history) ? input.history.slice(-50) : [];
  const legacyProviders = input.providers && typeof input.providers === 'object' ? input.providers : {};
  for (const [provider, entry] of Object.entries(legacyProviders)) {
    const modelId = normalizeModel(entry?.model);
    if (!modelId) continue;
    cache.providers[provider] = {
      model: modelId,
      verifiedAt: entry?.verifiedAt ?? null,
      status: entry?.status ?? 200,
      latencyMs: entry?.latencyMs ?? null,
    };
    if (!cache.registry[provider]) cache.registry[provider] = { models: {} };
    cache.registry[provider].models[modelId] = {
      modelId,
      provider,
      accessible: true,
      freeStatus: 'FREE_CONFIRMED',
      features: ['chat'],
      contextWindow: null,
      priority: priorityFor(provider, modelId),
      lastSuccessAt: entry?.verifiedAt ?? null,
      lastFailureAt: null,
      lastFailureType: null,
      lastFailureStatus: null,
      lastLatencyMs: entry?.latencyMs ?? null,
      rateLimitUntil: null,
      excluded: false,
      excludeReason: null,
      lastVerifiedAt: entry?.verifiedAt ?? null,
      source: 'cache-migrated',
    };
  }
  const incoming = input.registry && typeof input.registry === 'object' ? input.registry : {};
  for (const [provider, group] of Object.entries(incoming)) {
    if (!cache.registry[provider]) cache.registry[provider] = { models: {} };
    const models = group?.models && typeof group.models === 'object' ? group.models : {};
    for (const [modelId, entry] of Object.entries(models)) {
      cache.registry[provider].models[normalizeModel(modelId)] = { ...entry, modelId: normalizeModel(modelId), provider };
    }
  }
  return cache;
}

export async function readCache(cachePath) {
  const file = resolveCachePath(cachePath);
  try {
    const raw = await readFile(file, 'utf8');
    try {
      return migrateCache(JSON.parse(raw));
    } catch {
      // 손상된 캐시: 빈 레지스트리로 복구(전체 중단 금지). 원본은 .corrupt 로 보존.
      await rename(file, `${file}.corrupt.${Date.now()}`).catch(() => {});
      return emptyCache();
    }
  } catch {
    return emptyCache();
  }
}

/** 배타적 잠금 — 동시 실행이 캐시를 서로 덮어쓰지 못하게 한다. */
async function withCacheLock(file, fn, { staleMs = DEFAULT_LOCK_STALE_MS } = {}) {
  const lockPath = `${file}.lock`;
  let handle = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      handle = await open(lockPath, 'wx');
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') break; // 잠금 불가 환경 → 잠금 없이 진행
      try {
        const info = await stat(lockPath);
        if (Date.now() - info.mtimeMs > staleMs) { await unlink(lockPath).catch(() => {}); continue; }
      } catch { /* 다른 프로세스가 해제 */ }
      await new Promise((r) => setTimeout(r, 25 + attempt * 10));
    }
  }
  try {
    return await fn();
  } finally {
    if (handle) { await handle.close().catch(() => {}); await unlink(lockPath).catch(() => {}); }
  }
}

/** 원자적 저장(tmp → rename) + 잠금. 실패해도 호출자를 죽이지 않는다. */
export async function writeCache(cachePath, cache) {
  const file = resolveCachePath(cachePath);
  const payload = {
    schemaVersion: CACHE_SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
    providers: cache?.providers ?? {},
    registry: cache?.registry ?? emptyCache().registry,
    history: (cache?.history ?? []).slice(-50),
  };
  try {
    await mkdir(dirname(file), { recursive: true });
    return await withCacheLock(file, async () => {
      const tmp = `${file}.${process.pid}.tmp`;
      await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      await rename(tmp, file);
      await chmod(file, 0o600).catch(() => {});
      return { ok: true, file };
    });
  } catch (error) {
    return { ok: false, file, error: sanitizeMessage(error?.message) };
  }
}

export function priorityFor(provider, modelId) {
  const list = MODEL_PRIORITIES[provider] ?? [];
  const idx = list.indexOf(normalizeModel(modelId));
  return idx >= 0 ? idx : list.length + 50;
}

export function classifyFreeStatus(provider, modelId) {
  const id = normalizeModel(modelId);
  if ((PAID_ONLY_PATTERNS[provider] ?? []).some((re) => re.test(id))) return 'PAID_ONLY';
  if ((FREE_LIKELY_PATTERNS[provider] ?? []).some((re) => re.test(id))) return 'FREE_LIKELY';
  return 'FREE_STATUS_UNKNOWN';
}

export function upsertModel(cache, provider, modelId, patch = {}) {
  const id = normalizeModel(modelId);
  if (!cache.registry[provider]) cache.registry[provider] = { models: {} };
  const models = cache.registry[provider].models;
  const prev = models[id] ?? {
    modelId: id,
    provider,
    accessible: null,
    freeStatus: classifyFreeStatus(provider, id),
    features: [],
    contextWindow: null,
    priority: priorityFor(provider, id),
    lastSuccessAt: null,
    lastFailureAt: null,
    lastFailureType: null,
    lastFailureStatus: null,
    lastLatencyMs: null,
    rateLimitUntil: null,
    excluded: false,
    excludeReason: null,
    lastVerifiedAt: null,
    source: 'unknown',
  };
  const merged = { ...prev, ...patch, modelId: id, provider };
  // 무료 확인(FREE_CONFIRMED)은 목록 재조회로 downgrade 하지 않는다.
  if (prev.freeStatus === 'FREE_CONFIRMED' && merged.freeStatus !== 'PAID_ONLY') merged.freeStatus = 'FREE_CONFIRMED';
  models[id] = merged;
  return models[id];
}

/** 선택 가능 모델: 제외/쿨다운/무료 불명/유료 제외 → 제외. 우선순위 → 최근 성공 순. */
export function selectableModels(cache, provider, now = Date.now()) {
  const group = cache.registry?.[provider]?.models ?? {};
  return Object.values(group)
    .filter((entry) => {
      if (!entry || entry.excluded) return false;
      if (entry.freeStatus === 'PAID_ONLY' || entry.freeStatus === 'FREE_STATUS_UNKNOWN') return false;
      if (entry.rateLimitUntil && Date.parse(entry.rateLimitUntil) > now) return false;
      if (KNOWN_DEAD_MODELS.includes(entry.modelId)) return false;
      return true;
    })
    .sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999)
      || String(b.lastSuccessAt ?? '').localeCompare(String(a.lastSuccessAt ?? '')))
    .map((entry) => entry.modelId);
}

export async function recordWorkingModel(cachePath, cache, provider, model, extra = {}) {
  const next = cache ?? emptyCache();
  const at = new Date().toISOString();
  next.providers = { ...(next.providers ?? {}) };
  next.providers[provider] = { model, verifiedAt: at, status: 200, reason: null, ...extra };
  upsertModel(next, provider, model, {
    accessible: true,
    freeStatus: 'FREE_CONFIRMED',
    lastSuccessAt: at,
    lastFailureAt: null,
    lastFailureType: null,
    lastFailureStatus: null,
    lastLatencyMs: extra.latencyMs ?? null,
    lastVerifiedAt: at,
    rateLimitUntil: null,
    excluded: false,
    excludeReason: null,
    source: 'live-verified',
  });
  next.history = [...(next.history ?? []), { provider, model, status: 200, at }].slice(-50);
  const saved = await writeCache(cachePath, next);
  return { ...next, saved: saved.ok, file: saved.file };
}

export async function recordFailedModel(cachePath, cache, provider, model, status, extra = {}) {
  const next = cache ?? emptyCache();
  const at = new Date().toISOString();
  const failure = classifyFailure(status, extra.errorText);
  const patch = {
    lastFailureAt: at,
    lastFailureType: failure.type,
    lastFailureStatus: Number(status) || 0,
    lastVerifiedAt: at,
  };
  if (failure.action === 'exclude_model') { patch.excluded = true; patch.excludeReason = failure.type; patch.accessible = false; }
  if (failure.action === 'cooldown_and_rotate') {
    patch.rateLimitUntil = new Date(Date.now() + (extra.retryAfterMs ?? 60_000)).toISOString();
  }
  upsertModel(next, provider, model, patch);
  next.history = [...(next.history ?? []), { provider, model, status: Number(status) || 0, reason: failure.type, at }].slice(-50);
  await writeCache(cachePath, next);
  return next;
}

/* ── 모델 목록 탐색 ──────────────────────────────────── */
function rankModels(provider, ids) {
  const text = ids.filter((id) => !KNOWN_DEAD_MODELS.includes(id));
  const usable = provider === 'gemini' ? text.filter((id) => !GEMINI_NON_TEXT.test(id)) : text.filter((id) => !/(?:whisper|orpheus|prompt-guard)/i.test(id));
  const score = (id) => {
    let s = 0;
    if (provider === 'gemini') {
      if (/^gemini-[\d.]+-flash$/.test(id)) s += 60;
      if (/^gemini-[\d.]+-flash-lite$/.test(id)) s += 55;
      if (/^gemini-flash-lite-latest$/.test(id)) s += 48;
      if (/^gemini-flash-latest$/.test(id)) s += 45;
      if (/preview/.test(id)) s -= 25;
      const m = /^gemini-(\d+)\.?(\d+)?/.exec(id);
      if (m) s += Number(m[1]) * 100 + Number(m[2] ?? 0);
      if ((PAID_ONLY_PATTERNS.gemini ?? []).some((re) => re.test(id))) s -= 200;
    } else {
      if (/gpt-oss-20b/.test(id)) s += 60;
      if (/gpt-oss-120b/.test(id)) s += 50;
      if (/^qwen\//.test(id)) s += 40;
      if (/^llama/.test(id)) s += 30;
      if (/safeguard/.test(id)) s += 15;
      if (/allam/.test(id)) s += 10;
    }
    return s;
  };
  return usable.map((id) => ({ id, s: score(id) })).sort((a, b) => b.s - a.s || a.id.localeCompare(b.id)).map((x) => x.id);
}

export async function discoverModels(provider, apiKey, fetchImpl = globalThis.fetch) {
  const endpoint = PROVIDER_ENDPOINTS[provider];
  if (!endpoint || !apiKey || typeof fetchImpl !== 'function') {
    return { ok: false, provider, status: 0, reason: !apiKey ? 'NO_API_KEY' : 'UNSUPPORTED_PROVIDER', models: [], detailed: [] };
  }
  const headers = provider === 'gemini' ? { 'x-goog-api-key': apiKey } : { Authorization: `Bearer ${apiKey}` };
  try {
    const res = await fetchImpl(endpoint.list, { headers, signal: AbortSignal.timeout(15000) });
    if (!res.ok) return { ok: false, provider, status: res.status, reason: reasonForStatus(res.status), models: [], detailed: [] };
    const body = await res.json();
    const detailed = provider === 'gemini'
      ? (body?.models ?? []).map((m) => ({
        id: String(m.name ?? '').replace(/^models\//, ''),
        methods: m.supportedGenerationMethods ?? [],
        contextWindow: m.inputTokenLimit ?? null,
      })).filter((m) => m.methods.includes('generateContent'))
      : (body?.data ?? []).map((m) => ({ id: String(m.id ?? ''), methods: ['chat'], contextWindow: m.context_window ?? null }));
    const models = rankModels(provider, detailed.map((m) => m.id));
    return {
      ok: true, provider, status: res.status, models,
      detailed: detailed.map((m) => ({ ...m, freeStatus: classifyFreeStatus(provider, m.id), rank: models.indexOf(m.id) })),
    };
  } catch (error) {
    return { ok: false, provider, status: 0, reason: 'TIMEOUT_OR_NETWORK', error: sanitizeMessage(error?.message), models: [], detailed: [] };
  }
}

/** 탐색 결과를 레지스트리에 등록(무료 여부·기능·컨텍스트 보존). */
export function registerDiscovered(cache, provider, detailed = []) {
  for (const m of detailed) {
    const id = normalizeModel(m.id);
    if (!id) continue;
    // 텍스트 생성에 쓸 수 없는 모델(이미지/TTS/임베딩 등)은 레지스트리에 넣지 않는다.
    if (provider === 'gemini' && GEMINI_NON_TEXT.test(id)) continue;
    if (provider === 'groq' && /(?:whisper|orpheus|prompt-guard)/i.test(id)) continue;
    const dead = KNOWN_DEAD_MODELS.includes(id);
    upsertModel(cache, provider, id, {
      accessible: !dead,
      features: m.methods?.includes('chat') ? ['chat'] : ['generateContent'],
      contextWindow: m.contextWindow ?? null,
      priority: m.rank >= 0 ? m.rank : priorityFor(provider, id),
      freeStatus: classifyFreeStatus(provider, id),
      excluded: dead,
      excludeReason: dead ? FAILURE_TYPES.MODEL_GONE : null,
      source: 'models.list',
    });
  }
  // 과거 버전이 등록한 비텍스트/비활성 모델 정리(레지스트리 위생)
  const group = cache.registry?.[provider]?.models ?? {};
  for (const [id, entry] of Object.entries(group)) {
    const nonText = provider === 'gemini' ? GEMINI_NON_TEXT.test(id) : /(?:whisper|orpheus|prompt-guard)/i.test(id);
    if (nonText && entry?.source === 'models.list') delete group[id];
  }
  return cache;
}

/* ── 후보 정렬(레지스트리 + 환경변수) ────────────────── */
export function orderCandidates(provider, { cache = null, envModels = [], discovered = [] } = {}) {
  const out = [];
  const push = (name) => {
    const model = normalizeModel(name);
    if (!model || KNOWN_DEAD_MODELS.includes(model) || out.includes(model)) return;
    if ((PAID_ONLY_PATTERNS[provider] ?? []).some((re) => re.test(model))) return;
    out.push(model);
  };
  push(cache?.providers?.[provider]?.model);
  for (const m of envModels) push(m);
  if (cache?.registry?.[provider]) for (const m of selectableModels(cache, provider)) push(m);
  if (discovered.length) for (const m of discovered) push(m);
  else for (const m of MODEL_PRIORITIES[provider] ?? []) push(m);
  return out;
}

/* ── 호출 로테이션 ───────────────────────────────────── */
/**
 * 한 공급자에 대해 후보 모델을 순차 시도한다.
 * invoke(model, signal) → { status, value, error?, retryAfterMs? } (예외는 타임아웃으로 처리)
 */
export async function callWithModelRotation(options) {
  const {
    provider, apiKey, invoke, envModels = [], cachePath,
    timeoutMs = 20000, maxModelAttempts = 4, discoverOnMiss = true,
    fetchImpl = globalThis.fetch, retriesPerModel = 1,
  } = options ?? {};

  if (typeof invoke !== 'function') return { ok: false, provider, reason: 'NO_INVOKE', attempts: [] };
  if (!apiKey) return { ok: false, provider, reason: 'NO_API_KEY', attempts: [] };

  const file = resolveCachePath(cachePath);
  let cache = await readCache(file);
  const attempts = [];
  const limit = Math.min(Math.max(1, maxModelAttempts), 6);
  const tried = new Set();
  let candidates = orderCandidates(provider, { cache, envModels });
  let rediscovered = false;

  const attemptOnce = async (model) => {
    const started = Date.now();
    let status = 0; let value; let error; let retryAfterMs = null;
    try {
      const signal = AbortSignal.timeout(timeoutMs);
      const res = await invoke(model, signal);
      status = Number(res?.status ?? 0);
      value = res?.value;
      error = res?.error;
      retryAfterMs = res?.retryAfterMs ?? null;
    } catch (cause) {
      status = 0;
      error = sanitizeMessage(cause?.name === 'TimeoutError' ? 'TIMEOUT' : cause?.message);
    }
    return { model, status, value, error, retryAfterMs, ms: Date.now() - started };
  };

  let modelAttempts = 0;
  let onlyModelGone = true;

  const tryDiscover = async () => {
    if (rediscovered) return false;
    rediscovered = true;
    const found = await discoverModels(provider, apiKey, fetchImpl);
    attempts.push({ model: '(models.list)', status: found.status, reason: found.ok ? `DISCOVERED_${found.models.length}` : found.reason });
    if (found.ok) cache = registerDiscovered(cache, provider, found.detailed ?? []);
    candidates = orderCandidates(provider, { cache, envModels, discovered: found.ok ? found.models : [] });
    await writeCache(file, cache);
    return found.ok;
  };

  while (modelAttempts < limit) {
    const model = candidates.find((m) => !tried.has(m));
    if (!model) {
      // 후보 소진 → 모델 목록 재탐색 후 이어서 시도
      if (await tryDiscover()) continue;
      break;
    }
    tried.add(model);

    let outcome = await attemptOnce(model);
    let failure = classifyFailure(outcome.status, outcome.error);
    let retries = 0;
    // 5xx / 타임아웃만 같은 모델 1회 재시도(무의미한 순환 방지)
    while (outcome.status !== 200 && failure.retryable && retries < retriesPerModel) {
      retries += 1;
      await new Promise((r) => setTimeout(r, 150 * retries));
      outcome = await attemptOnce(model);
      failure = classifyFailure(outcome.status, outcome.error);
    }

    modelAttempts += 1;
    if (failure.type !== FAILURE_TYPES.MODEL_GONE) onlyModelGone = false;

    attempts.push({ model, status: outcome.status, reason: reasonForStatus(outcome.status), ms: outcome.ms, retries, failureType: failure.type, error: outcome.error ? sanitizeMessage(outcome.error) : undefined });

    if (outcome.status >= 200 && outcome.status < 300) {
      cache = await recordWorkingModel(file, cache, provider, model, { latencyMs: outcome.ms });
      return { ok: true, provider, model, value: outcome.value, status: outcome.status, attempts, cache: { file, providers: cache.providers } };
    }

    cache = await recordFailedModel(file, cache, provider, model, outcome.status, { retryAfterMs: outcome.retryAfterMs, errorText: outcome.error });
    if (failure.action === 'stop_provider') {
      return { ok: false, provider, model, status: outcome.status, reason: failure.type, attempts, terminal: true, cache: { file, providers: cache.providers } };
    }
    // 모든 시도가 404(폐기)라면 목록을 갱신해 새 모델을 찾는다(자동 복구).
    if (onlyModelGone && discoverOnMiss && !rediscovered) { await tryDiscover(); }
  }

  return { ok: false, provider, reason: 'ALL_MODELS_UNAVAILABLE', attempts, cache: { file, providers: cache.providers } };
}

/** 공급자 폴백: 지정 순서대로 시도. 모두 실패해도 throw 하지 않는다. */
export async function callWithProviderFallback(options) {
  const { providers = [], invoke, ...rest } = options ?? {};
  const attempts = [];
  for (const entry of providers) {
    if (!entry?.apiKey) { attempts.push({ provider: entry?.provider, status: 0, reason: 'NO_API_KEY' }); continue; }
    const result = await callWithModelRotation({
      ...rest, provider: entry.provider, apiKey: entry.apiKey,
      invoke: (model, signal) => invoke(entry.provider, model, signal),
    });
    attempts.push(...(result.attempts ?? []).map((a) => ({ ...a, provider: entry.provider })));
    if (result.ok) return { ok: true, provider: result.provider, model: result.model, value: result.value, attempts, degraded: false };
    // terminal(401/403 등)은 "그 공급자"만 중단한다. 다른 공급자의 유효한 키로는 계속 시도한다.
  }
  return { ok: false, degraded: true, reason: 'ALL_PROVIDERS_UNAVAILABLE', attempts, message: '무료 AI 공급자를 일시적으로 사용할 수 없습니다(쿼터/만료/네트워크). 결정론적 분석은 계속 진행됩니다.' };
}

/** 캐시된 정상 모델만 조회(네트워크 없음). */
export async function readCachedModel(provider, cachePath) {
  const cache = await readCache(cachePath);
  const selectable = selectableModels(cache, provider);
  const primary = cache.providers?.[provider];
  if (primary?.model && primary.status === 200 && selectable.includes(normalizeModel(primary.model))) {
    return { model: normalizeModel(primary.model), verifiedAt: primary.verifiedAt ?? null, status: 200 };
  }
  if (selectable.length) {
    const entry = cache.registry[provider].models[selectable[0]];
    return { model: selectable[0], verifiedAt: entry?.lastSuccessAt ?? null, status: 200 };
  }
  return null;
}

/** 레지스트리 스냅샷(보고/진단용, 시크릿 없음) */
export async function registrySnapshot(cachePath) {
  const cache = await readCache(cachePath);
  const out = { schemaVersion: cache.schemaVersion, updatedAt: cache.updatedAt, providers: {}, counts: {} };
  for (const provider of ['gemini', 'groq']) {
    const models = Object.values(cache.registry?.[provider]?.models ?? {});
    out.counts[provider] = {
      total: models.length,
      selectable: models.filter((m) => !m.excluded && m.freeStatus !== 'PAID_ONLY' && m.freeStatus !== 'FREE_STATUS_UNKNOWN' && !(m.rateLimitUntil && Date.parse(m.rateLimitUntil) > Date.now())).length,
      freeConfirmed: models.filter((m) => m.freeStatus === 'FREE_CONFIRMED').length,
      excluded: models.filter((m) => m.excluded).length,
      cooldown: models.filter((m) => m.rateLimitUntil && Date.parse(m.rateLimitUntil) > Date.now()).length,
      unknownFree: models.filter((m) => m.freeStatus === 'FREE_STATUS_UNKNOWN').length,
    };
    out.providers[provider] = {
      primary: cache.providers?.[provider]?.model ?? null,
      selectable: selectableModels(cache, provider),
      top: models
        .sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999))
        .slice(0, 8)
        .map((m) => ({
          modelId: m.modelId, freeStatus: m.freeStatus, excluded: m.excluded, rateLimitUntil: m.rateLimitUntil,
          lastSuccessAt: m.lastSuccessAt, lastFailureAt: m.lastFailureAt, lastFailureType: m.lastFailureType,
          lastLatencyMs: m.lastLatencyMs, priority: m.priority, contextWindow: m.contextWindow,
        })),
    };
  }
  return out;
}

export const __internal = { rankModels, withCacheLock, normalizeModel };
