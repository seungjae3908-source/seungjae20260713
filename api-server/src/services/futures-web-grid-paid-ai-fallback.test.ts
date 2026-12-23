import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  PAID_FALLBACK_DEFAULT_MODEL,
  callPaidAiFallback,
  paidAiFallbackDailyUsed,
  paidAiFallbackStatus,
} from './futures-web-grid-paid-ai-fallback';
import { createDefaultPipelineAiCaller } from './futures-web-grid-agent-pipeline';
import { callWebGridAi } from './futures-web-grid-ai.service';
import { webGridAiCooldown, loadWebGridAiCooldown } from './futures-web-grid-ai-cooldown';

function deepseekOk(text: string): Response {
  return new Response(JSON.stringify({ choices: [{ message: { content: text } }] }), {
    status: 200, headers: { 'content-type': 'application/json' },
  });
}

test('유료 폴백: 키가 없으면 호출하지 않는다(PAID_KEY_MISSING)', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'paid-ai-nokey-'));
  const prevDir = process.env.FUTURES_WEB_GRID_DIR;
  process.env.FUTURES_WEB_GRID_DIR = dir;
  try {
    let calls = 0;
    const fetchImpl = (async () => { calls += 1; return deepseekOk('{}'); }) as unknown as typeof fetch;
    const res = await callPaidAiFallback({ system: 's', user: 'u', maxTokens: 200, env: {}, fetchImpl });
    assert.equal(res.ok, false);
    assert.equal((res as { error: string }).error, 'PAID_KEY_MISSING');
    assert.equal(calls, 0);
    const status = paidAiFallbackStatus({});
    assert.equal(status.configured, false);
  } finally {
    if (prevDir === undefined) delete process.env.FUTURES_WEB_GRID_DIR; else process.env.FUTURES_WEB_GRID_DIR = prevDir;
    await rm(dir, { recursive: true, force: true });
  }
});

test('유료 폴백: 무료가 전부 쿨다운일 때만 DeepSeek 호출, 무료 쿨다운이 풀리면 자동으로 무료 우선 복귀', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'paid-ai-test-'));
  const prevDir = process.env.FUTURES_WEB_GRID_DIR;
  process.env.FUTURES_WEB_GRID_DIR = dir;
  try {
    const env = { GEMINI_API_KEY: 'gem-key', DEEPSEEK_API_KEY: 'ds-key', GROQ_API_KEY: '', OPENROUTER_API_KEY: '', CLOUDFLARE_API_TOKEN: '', CLOUDFLARE_ACCOUNT_ID: '', FUTURES_WEB_GRID_DIR: dir } as NodeJS.ProcessEnv;
    webGridAiCooldown.clear();
    loadWebGridAiCooldown();
    let geminiMode: 'limit' | 'ok' = 'limit';
    let deepseekCalls = 0;
    const fetchImpl = (async (url: string | URL) => {
      const target = String(url);
      if (target.includes('generativelanguage.googleapis.com')) {
        if (geminiMode === 'limit') {
          return new Response(JSON.stringify({ error: { message: 'Quota exceeded per day' } }), { status: 429 });
        }
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] }), { status: 200 });
      }
      if (target.includes('/chat/completions')) {
        deepseekCalls += 1;
        return deepseekOk('{"from":"deepseek"}');
      }
      throw new Error(`unexpected url ${target}`);
    }) as unknown as typeof fetch;
    const callAi = createDefaultPipelineAiCaller(env, fetchImpl);
    // 무료(Gemini) 일일 한도 소진 → 유료 최후 폴백.
    const first = await callAi({ agent: 'ace', system: 's', user: 'u', timeoutMs: 3_000 });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal((first as { provider: string }).provider, `deepseek:${PAID_FALLBACK_DEFAULT_MODEL}`);
    assert.equal(deepseekCalls, 1);
    assert.ok(paidAiFallbackDailyUsed() >= 1);
    // 잠시 뒤 무료 한도 리셋(쿨다운 해제) → 자동으로 무료(Gemini)가 다시 1순위. 유료는 더 호출되지 않는다.
    geminiMode = 'ok';
    for (const key of [...webGridAiCooldown.keys()]) {
      if (key.startsWith('gemini')) webGridAiCooldown.delete(key);
    }
    const second = await callAi({ agent: 'ace', system: 's', user: 'u', timeoutMs: 3_000 });
    assert.equal(second.ok, true);
    assert.ok((second as { provider: string }).provider.startsWith('gemini:'), JSON.stringify(second));
    assert.equal(deepseekCalls, 1);
    // 청산 AI(callWebGridAi)도 같은 폴백 규칙: 무료 키 없음 → 유료 성공.
    const manage = await callWebGridAi({ system: 's', user: 'u', env: { DEEPSEEK_API_KEY: 'ds-key', FUTURES_WEB_GRID_DIR: dir } as NodeJS.ProcessEnv, fetchImpl, timeoutMs: 3_000 });
    assert.equal(manage.ok, true);
    assert.ok((manage as { provider: string }).provider.startsWith('deepseek:'), JSON.stringify(manage));
  } finally {
    if (prevDir === undefined) delete process.env.FUTURES_WEB_GRID_DIR; else process.env.FUTURES_WEB_GRID_DIR = prevDir;
    await rm(dir, { recursive: true, force: true });
  }
});

test('유료 폴백 안전장치: 일일 상한 도달·하드 스위치 off 면 호출하지 않는다', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'paid-ai-limit-'));
  const prevDir = process.env.FUTURES_WEB_GRID_DIR;
  process.env.FUTURES_WEB_GRID_DIR = dir;
  try {
    let calls = 0;
    const fetchImpl = (async () => { calls += 1; return deepseekOk('{}'); }) as unknown as typeof fetch;
    const usedNow = paidAiFallbackDailyUsed();
    const limited = await callPaidAiFallback({
      system: 's', user: 'u', maxTokens: 200, fetchImpl,
      env: { DEEPSEEK_API_KEY: 'ds-key', WEB_GRID_PAID_DAILY_MAX_CALLS: String(usedNow) },
    });
    assert.equal(limited.ok, false);
    assert.equal((limited as { error: string }).error, 'PAID_DAILY_LIMIT');
    assert.equal(calls, 0);
    const off = await callPaidAiFallback({
      system: 's', user: 'u', maxTokens: 200, fetchImpl,
      env: { DEEPSEEK_API_KEY: 'ds-key', FUTURES_WEB_GRID_PAID_FALLBACK: 'false', WEB_GRID_PAID_DAILY_MAX_CALLS: '999' },
    });
    assert.equal(off.ok, false);
    assert.equal((off as { error: string }).error, 'PAID_FALLBACK_DISABLED');
    assert.equal(calls, 0);
    // 상한 여유가 있으면 정상 호출·기록.
    const ok = await callPaidAiFallback({
      system: 's', user: 'u', maxTokens: 200, fetchImpl,
      env: { DEEPSEEK_API_KEY: 'ds-key', WEB_GRID_PAID_DAILY_MAX_CALLS: String(usedNow + 5) },
    });
    assert.equal(ok.ok, true);
    assert.equal(calls, 1);
    assert.equal(paidAiFallbackDailyUsed(), usedNow + 1);
  } finally {
    if (prevDir === undefined) delete process.env.FUTURES_WEB_GRID_DIR; else process.env.FUTURES_WEB_GRID_DIR = prevDir;
    await rm(dir, { recursive: true, force: true });
  }
});

test('유료 폴백 실패 쿨다운: 429(일일 15분/분당 2분), 401·402·403(12시간), 404(24시간), 5xx(1분), 타임아웃(2분)', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'paid-ai-fail-'));
  const prevDir = process.env.FUTURES_WEB_GRID_DIR;
  process.env.FUTURES_WEB_GRID_DIR = dir;
  const resetPaidCooldown = () => {
    for (const key of [...webGridAiCooldown.keys()]) {
      if (key.startsWith('deepseek')) webGridAiCooldown.delete(key);
    }
  };
  const env = { DEEPSEEK_API_KEY: 'ds-key', WEB_GRID_PAID_DAILY_MAX_CALLS: '999', FUTURES_WEB_GRID_DIR: dir } as NodeJS.ProcessEnv;
  try {
    resetPaidCooldown();
    const expectCooldown = async (
      respond: (url: string, init?: RequestInit) => Promise<Response> | Response,
      expected: { error: string; ms: number; rateLimited?: boolean; timedOut?: boolean },
      opts: { timeoutMs?: number } = {},
    ) => {
      resetPaidCooldown();
      let calls = 0;
      const fetchImpl = (async (url: string | URL, init?: RequestInit) => { calls += 1; return respond(String(url), init); }) as unknown as typeof fetch;
      const before = Date.now();
      const res = await callPaidAiFallback({ system: 's', user: 'u', maxTokens: 200, env, fetchImpl, timeoutMs: opts.timeoutMs ?? 2_000 });
      assert.equal(res.ok, false);
      const fail = res as { error: string; rateLimited?: boolean; timedOut?: boolean };
      assert.equal(fail.error, expected.error);
      if (expected.rateLimited !== undefined) assert.equal(fail.rateLimited, expected.rateLimited);
      if (expected.timedOut !== undefined) assert.equal(fail.timedOut, expected.timedOut);
      const until = webGridAiCooldown.get(`deepseek:${PAID_FALLBACK_DEFAULT_MODEL}`) ?? 0;
      const delta = until - before;
      assert.ok(delta >= expected.ms - 1_500 && delta <= expected.ms + 1_500, `cooldown ${delta} ~ ${expected.ms}`);
      // 쿨다운 중 재호출은 네트워크 호출 없이 PAID_COOLDOWN.
      const again = await callPaidAiFallback({ system: 's', user: 'u', maxTokens: 200, env, fetchImpl });
      assert.equal(again.ok, false);
      assert.equal((again as { error: string }).error, 'PAID_COOLDOWN');
      assert.equal(calls, 1);
    };
    await expectCooldown(
      () => new Response(JSON.stringify({ error: { message: 'Rate limit exceeded per day' } }), { status: 429 }),
      { error: 'RATE_LIMITED_DAILY', ms: 15 * 60_000, rateLimited: true },
    );
    await expectCooldown(
      () => new Response(JSON.stringify({ error: { message: 'Too many requests per minute' } }), { status: 429 }),
      { error: 'RATE_LIMITED', ms: 2 * 60_000, rateLimited: true },
    );
    for (const status of [401, 402, 403]) {
      await expectCooldown(
        () => new Response(JSON.stringify({ error: { message: 'auth' } }), { status }),
        { error: `HTTP_${status}`, ms: 12 * 60 * 60_000 },
      );
    }
    await expectCooldown(
      () => new Response(JSON.stringify({ error: { message: 'not found' } }), { status: 404 }),
      { error: 'HTTP_404', ms: 24 * 60 * 60_000 },
    );
    await expectCooldown(
      () => new Response(JSON.stringify({ error: { message: 'boom' } }), { status: 503 }),
      { error: 'HTTP_503', ms: 60_000 },
    );
    await expectCooldown(
      (_url, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      }),
      { error: 'TIMEOUT', ms: 2 * 60_000, timedOut: true },
      { timeoutMs: 150 },
    );
  } finally {
    resetPaidCooldown();
    if (prevDir === undefined) delete process.env.FUTURES_WEB_GRID_DIR; else process.env.FUTURES_WEB_GRID_DIR = prevDir;
    await rm(dir, { recursive: true, force: true });
  }
});
