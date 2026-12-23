// 5번 항목(A안): 429/Retry-After 를 만나면 "기다리지 않고" 다음 모델/공급자로 즉시 넘어간다.
// - 상한 내 실제 대기(B안)는 채택하지 않았다: 무료 쿼터 보호·잡 지연 방지.
// - 대신 retryAfterMs 를 attempt 기록에 남겨 운영자가 레이트리밋을 추적할 수 있게 한다.
import assert from 'node:assert/strict';
import test from 'node:test';

import { routeDualAi } from '../scripts/lib/auto-dev/dual-ai-router.js';

const ENV = Object.freeze({
  GEMINI_API_KEY: 'test-gemini-key',
  GROQ_API_KEY: 'test-groq-key',
  GEMINI_MODEL: 'gemini-3.1-flash-lite',
  GROQ_MODEL: 'openai/gpt-oss-20b',
});

function rateLimited(retryAfter = '120') {
  return { ok: false, status: 429, headers: { get: () => retryAfter }, text: async () => '{"error":"rate limited"}' };
}

function geminiOk(text = 'GEMINI_ANSWER') {
  return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] }) };
}

function groqOk(text = 'GROQ_ANSWER') {
  return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ choices: [{ message: { content: text } }] }) };
}

function withFetch(handler, action) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(String(url));
    return handler(String(url), init);
  };
  return Promise.resolve()
    .then(action)
    .finally(() => { globalThis.fetch = original; })
    .then((result) => ({ result, calls }));
}

test('429 는 대기하지 않고 즉시 다음 공급자로 넘어간다(경과시간 < 2초)', async () => {
  const started = Date.now();
  const { result, calls } = await withFetch(
    (url) => (url.includes('generativelanguage') ? rateLimited('120') : groqOk()),
    () => routeDualAi({ envMap: ENV, prompt: 'p', system: 's' }),
  );
  const elapsed = Date.now() - started;

  assert.equal(result.ok, true);
  assert.equal(result.provider, 'groq');
  assert.equal(result.text, 'GROQ_ANSWER');
  assert.equal(result.fellBack, true);
  assert.ok(elapsed < 2_000, `Retry-After 120초를 실제로 기다리면 안 된다(경과 ${elapsed}ms)`);

  const geminiAttempts = result.attempts.filter((attempt) => attempt.provider === 'gemini');
  assert.ok(geminiAttempts.length >= 1);
  assert.equal(geminiAttempts[0].code, 'rate_limited');
  assert.equal(geminiAttempts[0].retryAfterMs, 120_000, 'Retry-After 는 기록으로 남긴다');
  assert.ok(geminiAttempts.length <= 2, '공급자당 시도 상한을 넘지 않는다');
  assert.ok(calls.length >= 2);
});

test('Retry-After 는 1시간 상한으로 자른다', async () => {
  const { result } = await withFetch(
    (url) => (url.includes('generativelanguage') ? rateLimited('999999') : groqOk()),
    () => routeDualAi({ envMap: ENV, prompt: 'p' }),
  );
  const first = result.attempts.find((attempt) => attempt.provider === 'gemini');
  assert.equal(first.retryAfterMs, 60 * 60 * 1000);
});

test('401 은 같은 공급자의 다음 모델을 시도하지 않고 즉시 넘어간다(키 문제)', async () => {
  const { result } = await withFetch(
    (url) => (url.includes('generativelanguage')
      ? { ok: false, status: 401, headers: { get: () => null }, text: async () => '{"error":"unauthorized"}' }
      : groqOk()),
    () => routeDualAi({ envMap: ENV, prompt: 'p' }),
  );
  const geminiAttempts = result.attempts.filter((attempt) => attempt.provider === 'gemini');
  assert.equal(geminiAttempts.length, 1, '401 에서 모델을 바꿔 재시도하면 안 된다');
  assert.equal(geminiAttempts[0].code, 'unauthorized');
  assert.equal(result.provider, 'groq');
});

test('5xx 는 같은 공급자의 다음 모델로 재시도한다', async () => {
  let geminiCalls = 0;
  const { result } = await withFetch(
    (url) => {
      if (!url.includes('generativelanguage')) return groqOk();
      geminiCalls += 1;
      return geminiCalls === 1
        ? { ok: false, status: 503, headers: { get: () => null }, text: async () => '{"error":"server"}' }
        : geminiOk('GEMINI_SECOND');
    },
    () => routeDualAi({ envMap: ENV, prompt: 'p' }),
  );
  assert.equal(result.ok, true);
  assert.equal(result.provider, 'gemini');
  assert.equal(result.text, 'GEMINI_SECOND');
  assert.equal(result.attempts.filter((attempt) => attempt.provider === 'gemini').length, 2);
});

test('공급자 키가 없으면 호출하지 않고 missing_api_key 로 기록한다', async () => {
  const { result, calls } = await withFetch(
    () => groqOk(),
    () => routeDualAi({ envMap: { GROQ_API_KEY: 'test-groq-key' }, prompt: 'p' }),
  );
  assert.equal(result.ok, true);
  assert.equal(result.provider, 'groq');
  assert.equal(result.summary.gemini, 'missing_api_key');
  assert.equal(calls.every((url) => !url.includes('generativelanguage')), true);
});
