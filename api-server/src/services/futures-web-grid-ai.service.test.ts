import assert from 'node:assert/strict';
import test from 'node:test';
import { callWebGridAi, decideWebGridPositionWithAi, parseWebGridAiDecision } from './futures-web-grid-ai.service';

test('AI 관리 판단 JSON 검증: 잘못된 side/action/confidence는 null', () => {
  assert.deepEqual(parseWebGridAiDecision('{"side":"short","action":"ADD","confidence":80,"reason":"추세 유지"}'), { side: 'short', action: 'ADD', confidence: 80, reason: '추세 유지' });
  assert.equal(parseWebGridAiDecision('{"side":"up","action":"ADD","confidence":80,"reason":"x"}'), null);
  assert.equal(parseWebGridAiDecision('{"side":"long","action":"BUY","confidence":80,"reason":"x"}'), null);
  assert.equal(parseWebGridAiDecision('{"side":"long","action":"HOLD","confidence":120,"reason":"x"}'), null);
  assert.equal(parseWebGridAiDecision('not json'), null);
});

test('제공자 체인: OpenRouter 실패 시 Groq 폴백', async () => {
  const calls: string[] = [];
  const fetchImpl = (async (url: string) => {
    calls.push(url);
    if (url.includes('openrouter')) return new Response(JSON.stringify({ error: 'x' }), { status: 429 });
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"side":"long","action":"HOLD","confidence":70,"reason":"ok"}' } }] }), { status: 200 });
  }) as unknown as typeof fetch;
  const res = await callWebGridAi({ system: 's', user: 'u', env: { OPENROUTER_API_KEY: 'or', GROQ_API_KEY: 'g' }, fetchImpl });
  assert.equal(res.ok, true);
  if (res.ok) assert.ok(res.provider.startsWith('groq:'));
  assert.ok(calls.some((u) => u.includes('openrouter')));
  assert.ok(calls.some((u) => u.includes('groq')));
});

test('보유 포지션 AI 판단: 응답 파싱 후 atMs/source 기록', async () => {
  const fetchImpl = (async () => new Response(JSON.stringify({ choices: [{ message: { content: '{"side":"short","action":"CLOSE","confidence":75,"reason":"추세 반전"}' } }] }), { status: 200 })) as unknown as typeof fetch;
  const decision = await decideWebGridPositionWithAi({
    symbol: 'ETHUSDT',
    position: { side: 'short', averageEntryPrice: 3000, price: 3010, pnlPercent: -2, leverage: 10, slots: 1, maxSlots: 6, ageMinutes: 15 },
    atrPct: 0.8, change24hPct: 1.2,
    indicators: { ema20: 3005, ema60: 2990, rsi14: 58, macdHistogram: 1.2, trend: 'up' },
    nowMs: 1000, env: { OPENROUTER_API_KEY: 'or' }, fetchImpl,
  });
  assert.ok(decision);
  assert.equal(decision?.action, 'CLOSE');
  assert.equal(decision?.side, 'short');
  assert.equal(decision?.atMs, 1000);
});
