import assert from 'node:assert/strict';
import test from 'node:test';
import { callWebGridAi, decideWebGridPositionWithAi, isWebGridTrendBreakConfirmed, parseWebGridAiDecision } from './futures-web-grid-ai.service';

test('AI 관리 판단 JSON 검증: 잘못된 side/action/confidence는 null', () => {
  assert.deepEqual(parseWebGridAiDecision('{"side":"short","action":"ADD","confidence":80,"reason":"추세 유지"}'), { side: 'short', action: 'ADD', confidence: 80, reason: '추세 유지' });
  assert.equal(parseWebGridAiDecision('{"side":"up","action":"ADD","confidence":80,"reason":"x"}'), null);
  assert.equal(parseWebGridAiDecision('{"side":"long","action":"BUY","confidence":80,"reason":"x"}'), null);
  assert.equal(parseWebGridAiDecision('{"side":"long","action":"HOLD","confidence":120,"reason":"x"}'), null);
  assert.equal(parseWebGridAiDecision('not json'), null);
  // 출력 토큰 한도로 reason 이 잘려 JSON 이 닫히지 않아도 핵심 필드가 유효하면 복구한다.
  const truncated = parseWebGridAiDecision('{"side":"short","action":"HOLD","confidence":0,"reason":"보유 시간이 최소보유(60분)보다 짧');
  assert.equal(truncated?.side, 'short');
  assert.equal(truncated?.action, 'HOLD');
  assert.equal(truncated?.confidence, 0);
  assert.ok(truncated?.reason.includes('보유 시간'));
  // 복구 시에도 값 검증 규칙은 그대로다.
  assert.equal(parseWebGridAiDecision('{"side":"short","action":"BUY","confidence":80,"reason":"x'), null);
  assert.equal(parseWebGridAiDecision('{"side":"short","action":"HOLD","confidence":120,"reason":"x'), null);
});

test('제공자 체인: Groq 실패 시 OpenRouter 폴백', async () => {
  const calls: string[] = [];
  const fetchImpl = (async (url: string) => {
    calls.push(url);
    if (url.includes('groq')) return new Response(JSON.stringify({ error: 'x' }), { status: 429 });
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"side":"long","action":"HOLD","confidence":70,"reason":"ok"}' } }] }), { status: 200 });
  }) as unknown as typeof fetch;
  const res = await callWebGridAi({ system: 's', user: 'u', env: { OPENROUTER_API_KEY: 'or', GROQ_API_KEY: 'g' }, fetchImpl });
  assert.equal(res.ok, true);
  if (res.ok) assert.ok(res.provider.startsWith('openrouter:'));
  assert.ok(calls.some((u) => u.includes('groq')));
  assert.ok(calls.some((u) => u.includes('openrouter')));
});

test('제공자 체인: 앞 제공자 전부 한도 소진 시 Cloudflare Workers AI로 폴백한다', async () => {
  const calls: string[] = [];
  const fetchImpl = (async (url: string) => {
    calls.push(url);
    if (url.includes('cloudflare.com')) {
      return new Response(JSON.stringify({ result: { choices: [{ message: { content: '{"side":"long","action":"HOLD","confidence":72,"reason":"ok"}' } }] }, success: true }), { status: 200 });
    }
    // 400/404 는 모델별 실패로 처리되어 공유 쿨다운에 남지 않는다(다른 테스트 오염 방지).
    return new Response(JSON.stringify({ error: 'unsupported' }), { status: 404 });
  }) as unknown as typeof fetch;
  const res = await callWebGridAi({
    system: 's', user: 'u',
    env: { OPENROUTER_API_KEY: 'or', GROQ_API_KEY: 'g', CLOUDFLARE_API_TOKEN: 'cf', CLOUDFLARE_ACCOUNT_ID: 'acc123' },
    fetchImpl,
  });
  assert.equal(res.ok, true);
  if (res.ok) assert.ok(res.provider.startsWith('cloudflare:@cf/'));
  assert.ok(calls.some((u) => u.includes('/accounts/acc123/ai/run/@cf/meta/llama-3.1-8b-instruct')));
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

test('AI 손절 가드: 근거 없는 CLOSE(추세 미훼손·최소보유 미달·확신도 미달)는 HOLD로 강등한다', async () => {
  const closeResponse = (confidence = 85) => (async () => new Response(JSON.stringify({ choices: [{ message: { content: `{"side":"long","action":"CLOSE","confidence":${confidence},"reason":"RSI 과매수"}` } }] }), { status: 200 })) as unknown as typeof fetch;
  // 롱인데 현재가가 EMA20·EMA60 위 → 추세 훼손 근거 없음 → HOLD
  const noTrend = await decideWebGridPositionWithAi({
    symbol: 'BTCUSDT',
    position: { side: 'long', averageEntryPrice: 100, price: 101, pnlPercent: 0.5, leverage: 5, slots: 1, maxSlots: 1, ageMinutes: 30 },
    atrPct: 0.8, change24hPct: 1.2,
    indicators: { ema20: 99, ema60: 98, rsi14: 75, macdHistogram: 0.4, trend: 'up' },
    nowMs: 1000, env: { OPENROUTER_API_KEY: 'or' }, fetchImpl: closeResponse(85),
  });
  assert.equal(noTrend?.action, 'HOLD');
  assert.equal(noTrend?.downgradedFrom, 'CLOSE');
  assert.equal(noTrend?.guard, 'TREND_NOT_BROKEN');

  // 추세는 훼손됐지만 보유 2분 < 최소보유 5분 → HOLD
  const tooYoung = await decideWebGridPositionWithAi({
    symbol: 'BTCUSDT',
    position: { side: 'long', averageEntryPrice: 100, price: 97, pnlPercent: -1.5, leverage: 5, slots: 1, maxSlots: 1, ageMinutes: 2 },
    atrPct: 0.8, change24hPct: -1.2,
    indicators: { ema20: 99, ema60: 98, rsi14: 40, macdHistogram: -0.4, trend: 'up' },
    nowMs: 1000, env: { OPENROUTER_API_KEY: 'or' }, fetchImpl: closeResponse(85),
  });
  assert.equal(tooYoung?.action, 'HOLD');
  assert.equal(tooYoung?.guard, 'MIN_HOLD');

  // 정책 확신도(80) 미달(75) → HOLD
  const lowConfidence = await decideWebGridPositionWithAi({
    symbol: 'BTCUSDT',
    position: { side: 'long', averageEntryPrice: 100, price: 97, pnlPercent: -1.5, leverage: 5, slots: 1, maxSlots: 1, ageMinutes: 30 },
    atrPct: 0.8, change24hPct: -1.2,
    indicators: { ema20: 99, ema60: 98, rsi14: 40, macdHistogram: -0.4, trend: 'up' },
    policy: { minCloseConfidence: 80, minHoldMinutes: 5 },
    nowMs: 1000, env: { OPENROUTER_API_KEY: 'or' }, fetchImpl: closeResponse(75),
  });
  assert.equal(lowConfidence?.action, 'HOLD');
  assert.equal(lowConfidence?.guard, 'CONFIDENCE_BELOW_POLICY');

  assert.equal(isWebGridTrendBreakConfirmed({ side: 'long', price: 97, indicators: { ema20: 99, ema60: 98, macdHistogram: 0.1 } }), true);
  assert.equal(isWebGridTrendBreakConfirmed({ side: 'long', price: 101, indicators: { ema20: 99, ema60: 98, macdHistogram: 0.4 } }), false);
});

test('추세 훼손 가드: EMA를 스치는 미세 이탈(노이즈 버퍼 이내)은 CLOSE 근거로 인정하지 않는다', async () => {
  const { webGridTrendBreakBufferPct } = await import('./futures-web-grid-ai.service');
  // ATR 0.8% → 버퍼 0.4%: EMA60 98 대비 0.4% 아래(97.608)보다 위면 이탈 아님
  assert.equal(webGridTrendBreakBufferPct(0.8, 0.16), 0.4);
  // EMA20·EMA60 을 0.05~0.15% 스치는 정도(실제 조기청산 사례) → 이탈 아님
  assert.equal(isWebGridTrendBreakConfirmed({ side: 'long', price: 97.9, indicators: { ema20: 98, ema60: 97.95, macdHistogram: -0.1 }, atrPct: 0.8, feeRoundTripPct: 0.16 }), false);
  // 버퍼(0.4%)를 넘는 이탈 → 추세 훼손 인정
  assert.equal(isWebGridTrendBreakConfirmed({ side: 'long', price: 97.5, indicators: { ema20: 98, ema60: 98, macdHistogram: -0.1 }, atrPct: 0.8, feeRoundTripPct: 0.16 }), true);
  assert.equal(isWebGridTrendBreakConfirmed({ side: 'short', price: 97.1, indicators: { ema20: 97, ema60: 97.05, macdHistogram: 0.1 }, atrPct: 0.8, feeRoundTripPct: 0.16 }), false);
});
