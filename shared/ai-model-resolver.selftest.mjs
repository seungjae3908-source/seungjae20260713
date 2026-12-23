#!/usr/bin/env node
/**
 * 무료 AI 모델 레지스트리 자가검증 (모의 응답 기반 · 실제 쿼터 소모 없음)
 *
 * 실행: node /root/seungjae20260713/shared/ai-model-resolver.selftest.mjs
 * 실제 호출 검증은 ai-model-healthcheck.mjs / ai-research-task-probe.mjs 가 담당한다.
 */
import assert from 'node:assert/strict';
import { rm, readFile, writeFile, readdir, stat } from 'node:fs/promises';
import {
  callWithModelRotation, callWithProviderFallback, readCache, writeCache, registrySnapshot,
  classifyFailure, FAILURE_TYPES, parseRetryAfterMs, selectableModels, upsertModel,
  orderCandidates, emptyCache, CACHE_SCHEMA_VERSION,
} from './ai-model-resolver.js';

const DIR = '/tmp/ai-resolver-selftest';
const cacheAt = (n) => `${DIR}/c${n}.json`;

const results = [];
function check(name, fn) {
  return (async () => {
    await fn();
    results.push({ name, ok: true });
    console.log(`  ok  ${name}`);
  })().catch((error) => {
    results.push({ name, ok: false, error: error?.message });
    console.log(`  FAIL ${name}: ${error?.message}`);
  });
}

await rm(DIR, { recursive: true, force: true });
const { mkdir } = await import('node:fs/promises');
await mkdir(DIR, { recursive: true });

/* 1. Gemini 정상 호출 */
await check('1) Gemini 정상 호출 → FREE_CONFIRMED', async () => {
  const r = await callWithModelRotation({
    provider: 'gemini', apiKey: 'x', cachePath: cacheAt(1),
    invoke: async (m) => ({ status: m === 'bad-model' ? 404 : 200, value: 'OK' }),
  });
  assert.equal(r.ok, true);
  const cache = await readCache(cacheAt(1));
  assert.equal(cache.providers.gemini.model, r.model);
  assert.equal(cache.registry.gemini.models[r.model].freeStatus, 'FREE_CONFIRMED');
  assert.ok(cache.registry.gemini.models[r.model].lastSuccessAt);
  assert.ok(Number.isFinite(cache.registry.gemini.models[r.model].lastLatencyMs));
});

/* 2. Groq 정상 호출 */
await check('2) Groq 정상 호출 → 캐시 기록', async () => {
  const r = await callWithModelRotation({ provider: 'groq', apiKey: 'x', cachePath: cacheAt(2), invoke: async () => ({ status: 200, value: 'OK' }) });
  assert.equal(r.ok, true);
  assert.equal(r.model, 'openai/gpt-oss-20b');
  const cache = await readCache(cacheAt(2));
  assert.equal(cache.providers.groq.model, 'openai/gpt-oss-20b');
});

/* 3. Gemini 404 → 자동 전환 + 모델 제외 */
await check('3) Gemini 404 → 자동 전환 및 영구 제외', async () => {
  const seen = [];
  const r = await callWithModelRotation({
    provider: 'gemini', apiKey: 'x', cachePath: cacheAt(3), envModels: ['gemini-3.6-flash'],
    invoke: async (m) => { seen.push(m); return m === 'gemini-3.6-flash' ? { status: 404 } : { status: 200, value: 'OK' }; },
  });
  assert.equal(r.ok, true);
  assert.notEqual(r.model, 'gemini-3.6-flash');
  const cache = await readCache(cacheAt(3));
  assert.equal(cache.registry.gemini.models['gemini-3.6-flash'].excluded, true);
  assert.equal(cache.registry.gemini.models['gemini-3.6-flash'].excludeReason, FAILURE_TYPES.MODEL_GONE);
});

/* 4. Groq 404 → 자동 전환 */
await check('4) Groq 404 → 자동 전환 및 영구 제외', async () => {
  const r = await callWithModelRotation({
    provider: 'groq', apiKey: 'x', cachePath: cacheAt(4),
    invoke: async (m) => (m === 'openai/gpt-oss-20b' ? { status: 404 } : { status: 200, value: 'OK' }),
  });
  assert.equal(r.ok, true);
  const cache = await readCache(cacheAt(4));
  assert.equal(cache.registry.groq.models['openai/gpt-oss-20b'].excluded, true);
});

/* 5. Gemini 429 → Groq 전환 (+쿨다운) */
await check('5) Gemini 429 → Groq 폴백 + 쿨다운 기록', async () => {
  const r = await callWithProviderFallback({
    providers: [{ provider: 'gemini', apiKey: 'x' }, { provider: 'groq', apiKey: 'y' }],
    cachePath: cacheAt(5), maxModelAttempts: 2,
    invoke: async (provider) => (provider === 'gemini' ? { status: 429, retryAfterMs: 5000 } : { status: 200, value: 'OK' }),
  });
  assert.equal(r.ok, true);
  assert.equal(r.provider, 'groq');
  const cache = await readCache(cacheAt(5));
  const gem = Object.values(cache.registry.gemini.models);
  assert.ok(gem.some((m) => m.rateLimitUntil), 'gemini 모델에 rateLimitUntil 기록');
  assert.equal(gem.some((m) => m.excluded), false, '429 는 영구 제외하지 않는다');
});

/* 6. Groq 429 → Gemini 전환 */
await check('6) Groq 429 → Gemini 폴백', async () => {
  const r = await callWithProviderFallback({
    providers: [{ provider: 'groq', apiKey: 'x' }, { provider: 'gemini', apiKey: 'y' }],
    cachePath: cacheAt(6), maxModelAttempts: 2,
    invoke: async (provider) => (provider === 'groq' ? { status: 429 } : { status: 200, value: 'OK' }),
  });
  assert.equal(r.ok, true);
  assert.equal(r.provider, 'gemini');
});

/* 7. 양쪽 모두 제한 → deterministic fallback */
await check('7) 양쪽 429 → degraded(중단 없음)', async () => {
  const r = await callWithProviderFallback({
    providers: [{ provider: 'gemini', apiKey: 'x' }, { provider: 'groq', apiKey: 'y' }],
    cachePath: cacheAt(7), maxModelAttempts: 2,
    invoke: async () => ({ status: 429 }),
  });
  assert.equal(r.ok, false);
  assert.equal(r.degraded, true);
  assert.match(r.message, /결정론적/);
});

/* 8. 모델 목록 API 장애 */
await check('8) 목록 API 장애 → 크래시 없이 다음 단계', async () => {
  const r = await callWithModelRotation({
    provider: 'gemini', apiKey: 'x', cachePath: cacheAt(8), maxModelAttempts: 1,
    invoke: async () => ({ status: 404 }),
    fetchImpl: async () => { throw new Error('ECONNRESET'); },
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'ALL_MODELS_UNAVAILABLE');
  assert.ok(r.attempts.some((a) => a.model === '(models.list)'));
});

/* 9. 캐시 만료·갱신(재탐색으로 레지스트리 갱신) */
await check('9) 목록 재탐색 → 레지스트리 갱신', async () => {
  const r = await callWithModelRotation({
    provider: 'gemini', apiKey: 'x', cachePath: cacheAt(9), envModels: ['gemini-dead-x'], maxModelAttempts: 2,
    invoke: async (m) => (m === 'gemini-dead-x' ? { status: 404 } : { status: 200, value: 'OK' }),
    fetchImpl: async () => ({
      ok: true, status: 200,
      json: async () => ({ models: [
        { name: 'models/gemini-3.9-flash', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-3.9-pro', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
      ] }),
    }),
  });
  assert.equal(r.ok, true);
  const cache = await readCache(cacheAt(9));
  const models = cache.registry.gemini.models;
  assert.ok(models['gemini-3.9-flash'], '탐색 모델 등록');
  assert.equal(models['gemini-3.9-pro'].freeStatus, 'PAID_ONLY', 'pro 계열은 유료로 분류');
  assert.equal(models['text-embedding-004'], undefined, '텍스트 생성 미지원 모델 제외');
});

/* 10. 캐시 손상 복구 */
await check('10) 캐시 손상 → .corrupt 백업 후 복구', async () => {
  await writeFile(cacheAt(10), '{BROKEN JSON', 'utf8');
  const cache = await readCache(cacheAt(10));
  assert.equal(cache.schemaVersion, CACHE_SCHEMA_VERSION);
  const files = await readdir(DIR);
  assert.ok(files.some((f) => f.startsWith('c10.json.corrupt.')), '손상 원본 보존');
});

/* 11. 재시작 후 상태 복구(404 제외 유지) */
await check('11) 재시작 후 레지스트리 상태 복구', async () => {
  const cache = await readCache(cacheAt(3));
  assert.equal(cache.registry.gemini.models['gemini-3.6-flash'].excluded, true);
  const selectable = selectableModels(cache, 'gemini');
  assert.equal(selectable.includes('gemini-3.6-flash'), false);
});

/* 12. 잘못된 API 키(401) → 즉시 중단 */
await check('12) 401 → 1회 시도 후 중단(무한 재시도 없음)', async () => {
  let calls = 0;
  const r = await callWithModelRotation({
    provider: 'gemini', apiKey: 'x', cachePath: cacheAt(12),
    invoke: async () => { calls += 1; return { status: 401 }; },
  });
  assert.equal(r.ok, false);
  assert.equal(r.terminal, true);
  assert.equal(calls, 1);
  assert.equal(r.reason, FAILURE_TYPES.AUTH);
});

/* 13. 타임아웃 → 1회 재시도 후 다음 모델 */
await check('13) 타임아웃 → 재시도 후 다음 모델', async () => {
  const attempts = [];
  const r = await callWithModelRotation({
    provider: 'groq', apiKey: 'x', cachePath: cacheAt(13), envModels: ['timeout-model'],
    invoke: async (m) => {
      attempts.push(m);
      if (m === 'timeout-model') { const e = new Error('aborted'); e.name = 'TimeoutError'; throw e; }
      return { status: 200, value: 'OK' };
    },
  });
  assert.equal(r.ok, true);
  assert.equal(attempts.filter((m) => m === 'timeout-model').length, 2, '같은 모델 1회 재시도');
  assert.ok(r.attempts.some((a) => a.failureType === FAILURE_TYPES.TIMEOUT && a.retries === 1));
});

/* 14. 동시 요청 → 잠금/원자적 저장 */
await check('14) 동시 캐시 갱신 → 파일 손상 없음', async () => {
  const path = cacheAt(14);
  const seed = emptyCache();
  upsertModel(seed, 'groq', 'openai/gpt-oss-20b', { freeStatus: 'FREE_CONFIRMED', lastSuccessAt: new Date().toISOString() });
  await writeCache(path, seed);
  await Promise.all(Array.from({ length: 8 }, (_, i) => writeCache(path, seed.history.push({ i }) && seed)));
  const parsed = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(parsed.schemaVersion, CACHE_SCHEMA_VERSION);
  const leftovers = (await readdir(DIR)).filter((f) => f.endsWith('.tmp'));
  assert.deepEqual(leftovers, [], 'tmp 파일 잔여 없음');
  const lockExists = (await readdir(DIR)).filter((f) => f.endsWith('.lock'));
  assert.deepEqual(lockExists, [], 'lock 파일 잔여 없음');
});

/* 15. 오류 분류표 · Retry-After · 무료 여부 규칙 */
await check('15) 오류 분류·무료여부·우선순위 규칙', async () => {
  assert.equal(classifyFailure(404).action, 'exclude_model');
  assert.equal(classifyFailure(429).action, 'cooldown_and_rotate');
  assert.equal(classifyFailure(500).action, 'retry_then_rotate');
  assert.equal(classifyFailure(0).type, FAILURE_TYPES.TIMEOUT);
  assert.equal(classifyFailure(401).action, 'stop_provider');
  assert.equal(classifyFailure(400).action, 'stop_provider');
  assert.equal(classifyFailure(400, 'model not found').action, 'exclude_model');
  assert.equal(classifyFailure(413).type, FAILURE_TYPES.TOKEN_LIMIT);
  const hdrs = new Map([['retry-after', '2']]);
  assert.equal(parseRetryAfterMs({ get: (k) => hdrs.get(k) }), 2000);

  const cache = emptyCache();
  upsertModel(cache, 'gemini', 'gemini-unknown-model-x', { freeStatus: 'FREE_STATUS_UNKNOWN' });
  upsertModel(cache, 'gemini', 'gemini-9.9-pro', { freeStatus: 'PAID_ONLY' });
  upsertModel(cache, 'gemini', 'gemini-3.5-flash-lite', { freeStatus: 'FREE_LIKELY' });
  const sel = selectableModels(cache, 'gemini');
  assert.equal(sel.includes('gemini-unknown-model-x'), false, '무료 불명 모델은 선택 금지');
  assert.equal(sel.includes('gemini-9.9-pro'), false, '유료 모델 제외');
  assert.equal(sel.includes('gemini-3.5-flash-lite'), true);
  const ordered = orderCandidates('gemini', { cache });
  assert.equal(ordered[0], 'gemini-3.5-flash-lite');
});

/* 16. v2 캐시 호환(기존 ai-working-models.json 승계) */
await check('16) v2 캐시 마이그레이션', async () => {
  const legacy = { schemaVersion: 2, updatedAt: '2026-12-01T11:32:56.066Z', providers: { gemini: { model: 'gemini-3.5-flash-lite', status: 200, verifiedAt: '2026-12-01T11:32:55.593Z' }, groq: { model: 'openai/gpt-oss-20b', status: 200 } }, history: [] };
  await writeFile(cacheAt(16), JSON.stringify(legacy), 'utf8');
  const cache = await readCache(cacheAt(16));
  assert.equal(cache.schemaVersion, CACHE_SCHEMA_VERSION);
  assert.equal(cache.providers.gemini.model, 'gemini-3.5-flash-lite');
  assert.equal(cache.registry.gemini.models['gemini-3.5-flash-lite'].freeStatus, 'FREE_CONFIRMED');
  const snapshot = await registrySnapshot(cacheAt(16));
  assert.equal(snapshot.counts.gemini.freeConfirmed >= 1, true);
});

const failed = results.filter((r) => !r.ok);
console.log(`\n[ai-resolver-selftest] passed=${results.length - failed.length} failed=${failed.length}`);
if (failed.length) {
  for (const f of failed) console.log(`  - ${f.name}: ${f.error}`);
  process.exit(1);
}
console.log('[ai-resolver-selftest] ALL OK');
