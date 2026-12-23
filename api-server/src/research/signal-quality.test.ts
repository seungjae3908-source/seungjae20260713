import test from 'node:test';
import assert from 'node:assert/strict';
import {
  aucScore, closedQualityCandles, costBreakdownFor, deflatedSharpeProbability,
  evaluateHtfAlignment, evaluateSignalNoise, maxDrawdownFromReturns, resampleHigherTimeframes,
  settleShadowTrade, shadowHorizonBars, type QualityCandle,
} from './signal-quality';
import { computeEdgeIndicators, evaluateSignalEdge } from './signal-edge-policy';

// 5분봉 400개(약 33시간)를 만들고, 상승 추세·거래량 급증·ATR 충분한 마지막 봉을 붙인다.
function buildCandles(count: number, stepMs: number, startMs: number, driftPct: number, lastVolumeBoost = 3): QualityCandle[] {
  const out: QualityCandle[] = [];
  let price = 100;
  for (let i = 0; i < count; i += 1) {
    const open = price;
    const drift = price * (driftPct / 100);
    const close = price + drift + Math.sin(i / 3) * 0.05;
    const high = Math.max(open, close) * 1.004;
    const low = Math.min(open, close) * 0.996;
    const volume = i === count - 1 ? 1000 * lastVolumeBoost : 1000 + (i % 5) * 20;
    out.push({ ts: new Date(startMs + i * stepMs).toISOString(), open, high, low, close, volume });
    price = close;
  }
  return out;
}

const NOW = Date.parse('2026-12-15T10:00:00Z');

test('비용 모델: 4시장 왕복비용에 수수료·세금·스프레드·슬리피지·펀딩·FX가 모두 있다', () => {
  const kr = costBreakdownFor('KR');
  assert.equal(kr.totalBps, 33);
  assert.equal(kr.feeBps + kr.taxBps + kr.spreadBps + kr.slippageBps + kr.fundingBps + kr.fxBps, kr.totalBps);
  const us = costBreakdownFor('US');
  assert.equal(us.totalBps, 7);
  assert.equal(us.fxBps, 1);
  const spot = costBreakdownFor('SPOT');
  assert.equal(spot.totalBps, 20);
  const futuresShort = costBreakdownFor('FUTURES', 2);
  assert.equal(futuresShort.totalBps, 12);
  const futuresLong = costBreakdownFor('FUTURES', 20);
  assert.ok(futuresLong.totalBps > futuresShort.totalBps);
  assert.equal(futuresLong.fundingBps, 3);
});

test('상위 시간봉 정렬: 1H·4H·1D 상승 추세면 롱 정렬 통과, 숏은 불일치', () => {
  const context = buildCandles(200, 900_000, NOW - 200 * 900_000, 0.05, 1); // 15분봉 상승
  const trends = resampleHigherTimeframes(context, NOW);
  assert.ok(trends.length >= 2);
  const long = evaluateHtfAlignment(trends, 'LONG');
  assert.equal(long.aligned, true);
  const short = evaluateHtfAlignment(trends, 'SHORT');
  assert.equal(short.aligned, false);
  assert.match(short.note, /불일치/);
});

test('노이즈 필터: 1·3분봉은 노이즈 시간봉으로 거절된다', () => {
  const candles = buildCandles(100, 60_000, NOW - 100 * 60_000, 0.05);
  const context = buildCandles(200, 900_000, NOW - 200 * 900_000, 0.05, 1);
  const result = evaluateSignalNoise({
    market: 'SPOT', timeframe: '1m', direction: 'LONG', nowMs: NOW,
    candles, contextCandles: context, price: candles.at(-1)!.close,
    targetPct: 3, tradingValue: 2_000_000_000, spreadPercent: 0.05,
  });
  assert.equal(result.pass, false);
  assert.ok(result.reasons.some((reason) => reason.includes('NOISE_TIMEFRAME')));
});

test('노이즈 필터: 상위 추세 정렬 + 거래량 + 목표폭(≥비용×3) 통과하면 ACTIONABLE', () => {
  const candles = buildCandles(120, 300_000, NOW - 120 * 300_000, 0.08);
  const context = buildCandles(300, 900_000, NOW - 300 * 900_000, 0.08, 1);
  const result = evaluateSignalNoise({
    market: 'SPOT', timeframe: '5m', direction: 'LONG', nowMs: NOW,
    candles, contextCandles: context, price: candles.at(-1)!.close,
    targetPct: 3, tradingValue: 2_000_000_000, spreadPercent: 0.05,
  });
  // nowMs 는 02~05시 KST(19:00 KST?) — 세션 규칙 때문에 실패할 수 있으므로 시간을 명시적으로 옮긴다.
  const daytime = Date.parse('2026-12-15T04:00:00Z'); // 13:00 KST
  const candles2 = buildCandles(120, 300_000, daytime - 120 * 300_000, 0.08);
  const context2 = buildCandles(300, 900_000, daytime - 300 * 900_000, 0.08, 1);
  const ok = evaluateSignalNoise({
    market: 'FUTURES', timeframe: '5m', direction: 'LONG', nowMs: daytime,
    candles: candles2, contextCandles: context2, price: candles2.at(-1)!.close,
    targetPct: 3, tradingValue: 2_000_000_000, spreadPercent: 0.05,
  });
  assert.equal(ok.edge.confirmed, true, ok.edge.note);
  assert.equal(ok.pass, true, ok.reasons.join(' | '));
  assert.equal(ok.action, 'ACTIONABLE');
  assert.ok(ok.costMultiple != null && ok.costMultiple >= 3);
  assert.ok(result.minTargetPct > 0);
});

test('노이즈 필터: 목표 폭이 왕복비용×3 미만이면 COST_FLOOR 로 거절', () => {
  const daytime = Date.parse('2026-12-15T04:00:00Z');
  const candles = buildCandles(120, 300_000, daytime - 120 * 300_000, 0.08);
  const context = buildCandles(300, 900_000, daytime - 300 * 900_000, 0.08, 1);
  const result = evaluateSignalNoise({
    market: 'FUTURES', timeframe: '5m', direction: 'LONG', nowMs: daytime,
    candles, contextCandles: context, price: candles.at(-1)!.close,
    targetPct: 0.25, tradingValue: 10_000_000, spreadPercent: 0.02,
  });
  assert.equal(result.pass, false);
  assert.ok(result.reasons.some((reason) => reason.includes('COST_FLOOR')));
});

test('노이즈 필터: 주식 정규장 밖이면 SESSION_CLOSED', () => {
  const middayKst = Date.parse('2026-12-15T06:00:00Z'); // 15:00 KST 화요일 → 장중
  const afterClose = Date.parse('2026-12-15T08:00:00Z'); // 17:00 KST → 장 마감
  const krOpen = evaluateSignalNoise({
    market: 'KR', timeframe: '15m', direction: 'LONG', nowMs: middayKst,
    candles: buildCandles(120, 900_000, middayKst - 120 * 900_000, 0.05),
    contextCandles: buildCandles(300, 900_000, middayKst - 300 * 900_000, 0.05, 1),
    price: 100, targetPct: 3, tradingValue: 5_000_000_000, spreadPercent: 0.1,
  });
  assert.ok(!krOpen.reasons.some((reason) => reason.includes('SESSION_CLOSED')), krOpen.reasons.join(' | '));
  const krClosed = evaluateSignalNoise({
    market: 'KR', timeframe: '15m', direction: 'LONG', nowMs: afterClose,
    candles: buildCandles(120, 900_000, afterClose - 120 * 900_000, 0.05),
    contextCandles: buildCandles(300, 900_000, afterClose - 300 * 900_000, 0.05, 1),
    price: 100, targetPct: 3, tradingValue: 5_000_000_000, spreadPercent: 0.1,
  });
  assert.ok(krClosed.reasons.some((reason) => reason.includes('SESSION_CLOSED')));
});

test('진행 중 봉 제외와 그림자 결산: 진입은 다음 봉 시가, 비용 차감 후 순손익', () => {
  const base = Date.parse('2026-12-15T01:00:00Z');
  const candles: QualityCandle[] = [
    { ts: '2026-12-15T01:00:00Z', open: 100, high: 100.5, low: 99.5, close: 100, volume: 10 },
    { ts: '2026-12-15T01:05:00Z', open: 100, high: 103.5, low: 99.8, close: 103, volume: 30 }, // 진입봉: 다음 봉 시가 100
    { ts: '2026-12-15T01:10:00Z', open: 100, high: 100.2, low: 99.9, close: 100, volume: 10 }, // (신호봉 다음 봉)
    { ts: '2026-12-15T01:15:00Z', open: 100, high: 102.5, low: 99.8, close: 102, volume: 12 }, // +2.5% 목표(2%) 도달
  ];
  const closed = closedQualityCandles(candles, '5m', base + 20 * 60_000);
  assert.equal(closed.length, 4);
  const settled = settleShadowTrade({
    candles, signalBarTs: '2026-12-15T01:00:00Z', direction: 'LONG',
    targetPct: 2, stopPct: 1, costBps: 20, maxBars: 4, nowMs: base + 20 * 60_000,
  });
  assert.equal(settled.outcome, 'TAKE');
  assert.equal(settled.grossPct, 2);
  assert.equal(settled.netPct, 1.8);
});

test('그림자 결산: 숏 방향은 하락 목표를 TAKE 로 계산한다', () => {
  const base = Date.parse('2026-12-15T01:00:00Z');
  const candles: QualityCandle[] = [
    { ts: '2026-12-15T01:00:00Z', open: 100, high: 100.2, low: 99.8, close: 100, volume: 10 },
    { ts: '2026-12-15T01:05:00Z', open: 100, high: 100.2, low: 97.5, close: 98, volume: 10 },
  ];
  const settled = settleShadowTrade({
    candles, signalBarTs: '2026-12-15T01:00:00Z', direction: 'SHORT',
    targetPct: 2, stopPct: 1, costBps: 12, maxBars: 2, nowMs: base + 10 * 60_000,
  });
  assert.equal(settled.outcome, 'TAKE');
  assert.equal(settled.netPct, 1.88);
});

test('검증 지표: AUC·낙폭·Deflated Sharpe 가 결정적으로 계산된다', () => {
  assert.equal(aucScore([1, 0], [0.9, 0.1]), 1);
  assert.equal(aucScore([1, 1], [0.9, 0.1]), null);
  assert.equal(maxDrawdownFromReturns([1, 1, -3, 1]), 3);
  const strong = Array.from({ length: 200 }, (_, i) => (i % 10 === 0 ? -0.8 : 0.5));
  const dsrStrong = deflatedSharpeProbability(strong, 7);
  assert.ok(dsrStrong != null && dsrStrong.dsr > 0.95);
  const noise = Array.from({ length: 200 }, (_, i) => (i % 2 === 0 ? 1 : -1));
  const dsrNoise = deflatedSharpeProbability(noise, 7);
  assert.ok(dsrNoise != null && dsrNoise.dsr < 0.95);
});

test('지평: 5분봉 2시간, 15분봉 4시간, 1시간봉 6시간', () => {
  assert.equal(shadowHorizonBars('5m'), 24);
  assert.equal(shadowHorizonBars('15m'), 16);
  assert.equal(shadowHorizonBars('1H'), 6);
  assert.equal(shadowHorizonBars('1D'), 5); // 일봉은 5일 지평
});

test('키움 압축 시각(20261201094500, KST)을 완료봉 판정에 사용할 수 있다', async () => {
  const { candleTimestampMs } = await import('./signal-quality');
  const ms = candleTimestampMs('20261201094500');
  assert.equal(new Date(ms!).toISOString(), '2026-12-01T00:45:00.000Z');
  assert.equal(candleTimestampMs('20261201'), Date.parse('2026-12-01T00:00:00+09:00'));
  const candles = [{ ts: '20261201094500', open: 1, high: 1, low: 1, close: 1, volume: 1 }];
  const now = Date.parse('2026-12-01T01:00:00Z');
  assert.equal(closedQualityCandles(candles, '15m', now).length, 1);
});

test('시장별 노이즈 임계값: 코인은 목표 미확인·낮은 거래대금을 차단하지 않고 KR/US는 목표 미확인을 차단한다', () => {
  const daytime = Date.parse('2026-12-15T04:00:00Z'); // 13:00 KST
  const candles = buildCandles(120, 300_000, daytime - 120 * 300_000, 0.08);
  const context = buildCandles(300, 900_000, daytime - 300 * 900_000, 0.08, 1);
  const futures = evaluateSignalNoise({
    market: 'FUTURES', timeframe: '15m', direction: 'LONG', nowMs: daytime,
    candles, contextCandles: context, price: candles.at(-1)!.close,
    targetPct: null, volumeRatio: 0.6, atrPct: 2, tradingValue: 500_000, spreadPercent: 0.1,
  });
  assert.ok(!futures.reasons.some((reason) => reason.includes('TARGET_UNVERIFIED')), futures.reasons.join(' | '));
  assert.ok(!futures.reasons.some((reason) => reason.includes('VOLUME_WEAK')), futures.reasons.join(' | '));
  assert.ok(!futures.reasons.some((reason) => reason.includes('LIQUIDITY_LOW')), futures.reasons.join(' | '));
  const futuresHighAtr = evaluateSignalNoise({
    market: 'FUTURES', timeframe: '15m', direction: 'LONG', nowMs: daytime,
    candles, contextCandles: context, price: candles.at(-1)!.close,
    targetPct: 3, volumeRatio: 1.2, atrPct: 5, tradingValue: 5_000_000, spreadPercent: 0.1,
  });
  assert.ok(futuresHighAtr.reasons.some((reason) => reason.includes('ATR_TOO_HIGH')), futuresHighAtr.reasons.join(' | '));
  const kr = evaluateSignalNoise({
    market: 'KR', timeframe: '15m', direction: 'LONG', nowMs: Date.parse('2026-12-15T06:00:00Z'),
    candles, contextCandles: context, price: candles.at(-1)!.close,
    targetPct: null, volumeRatio: 1.2, atrPct: 2, tradingValue: 5_000_000_000, spreadPercent: 0.1,
  });
  assert.ok(kr.reasons.some((reason) => reason.includes('TARGET_UNVERIFIED')), kr.reasons.join(' | '));
});

test('실증 우위 게이트: 관측 표본에서 두 반기 모두 양수인 조합만 통과한다', () => {
  assert.equal(evaluateSignalEdge({ lane: 'US', timeframe: '4H', direction: 'LONG', htfScore: 0.85, atrPct: 1.2, volumeRatio: 0.5 }).confirmed, true);
  assert.equal(evaluateSignalEdge({ lane: 'US', timeframe: '5m', direction: 'LONG', htfScore: 0.85, atrPct: 1.2, volumeRatio: 2 }).confirmed, false);
  assert.equal(evaluateSignalEdge({ lane: 'US', timeframe: '4H', direction: 'LONG', htfScore: 0.5, atrPct: 1.2, volumeRatio: 2 }).confirmed, false);
  assert.equal(evaluateSignalEdge({ lane: 'FUTURES', timeframe: '5m', direction: 'LONG', htfScore: 0.8, atrPct: 2, volumeRatio: 1.5 }).confirmed, true);
  assert.equal(evaluateSignalEdge({ lane: 'FUTURES', timeframe: '5m', direction: 'LONG', htfScore: 0.8, atrPct: 2, volumeRatio: 1.1 }).confirmed, false);
  assert.equal(evaluateSignalEdge({ lane: 'FUTURES', timeframe: '5m', direction: 'LONG', htfScore: 0.8, atrPct: 3, volumeRatio: 1.5 }).confirmed, false);
  assert.equal(evaluateSignalEdge({ lane: 'FUTURES', timeframe: '60m', direction: 'SHORT', htfScore: 0.9, atrPct: 1, volumeRatio: 2 }).confirmed, false);
  assert.equal(evaluateSignalEdge({ lane: 'FUTURES', timeframe: '15m', direction: 'LONG', htfScore: 0.9, atrPct: 1, volumeRatio: 2 }).confirmed, false);
  assert.equal(evaluateSignalEdge({ lane: 'SPOT', timeframe: '60m', direction: 'LONG', htfScore: 0.9, atrPct: 1, volumeRatio: 2 }).confirmed, false);
  assert.equal(evaluateSignalEdge({ lane: 'KR', timeframe: '4H', direction: 'LONG', htfScore: 0.9, atrPct: 1, volumeRatio: 2 }).confirmed, false);
});

test('보조지표 우위 게이트: 선물 4H 롱 고변동 되돌림(EMA20>EMA60·종가≤EMA20·RSI 40~55·ATR>4%)은 다른 조건 없이도 통과한다', () => {
  const base = { lane: 'FUTURES' as const, timeframe: '4H', direction: 'LONG' as const, htfScore: 0.3, atrPct: 5, volumeRatio: 0.8 };
  const hit = evaluateSignalEdge({ ...base, indicators: { close: 100, ema20: 101, ema60: 95, ema120: 90, rsi14: 45, closePos: 0.5 } });
  assert.equal(hit.confirmed, true);
  assert.equal(hit.rule, 'FUTURES_4H_PULLBACK');
  // ATR<=4%(검증 표본에서 우위 없음) 또는 거래량<0.5배는 이 규칙으로 통과하지 못한다
  assert.equal(evaluateSignalEdge({ ...base, atrPct: 3.5, indicators: { close: 100, ema20: 101, ema60: 95, ema120: 90, rsi14: 45, closePos: 0.5 } }).confirmed, false);
  assert.equal(evaluateSignalEdge({ ...base, volumeRatio: 0.4, indicators: { close: 100, ema20: 101, ema60: 95, ema120: 90, rsi14: 45, closePos: 0.5 } }).confirmed, false);
  assert.equal(evaluateSignalEdge({ ...base, indicators: { close: 100, ema20: 101, ema60: 95, ema120: 90, rsi14: 40, closePos: 0.5 } }).confirmed, true);
  assert.equal(evaluateSignalEdge({ ...base, indicators: { close: 100, ema20: 101, ema60: 95, ema120: 90, rsi14: 55, closePos: 0.5 } }).confirmed, true);
  // RSI 범위 밖
  assert.equal(evaluateSignalEdge({ ...base, indicators: { close: 100, ema20: 101, ema60: 95, ema120: 90, rsi14: 65, closePos: 0.5 } }).confirmed, false);
  assert.equal(evaluateSignalEdge({ ...base, indicators: { close: 100, ema20: 101, ema60: 95, ema120: 90, rsi14: 35, closePos: 0.5 } }).confirmed, false);
  // 하락 추세(EMA20<EMA60) 또는 되돌림 아님(종가>EMA20)
  assert.equal(evaluateSignalEdge({ ...base, indicators: { close: 100, ema20: 90, ema60: 95, ema120: 97, rsi14: 45, closePos: 0.5 } }).confirmed, false);
  assert.equal(evaluateSignalEdge({ ...base, indicators: { close: 102, ema20: 101, ema60: 95, ema120: 90, rsi14: 45, closePos: 0.5 } }).confirmed, false);
  // 지표 미확인·다른 시간봉·숏
  // 되돌림봉이 봉 하단 30%에서 마감하면(낙폭 지속 추격) 불통과
  assert.equal(evaluateSignalEdge({ ...base, indicators: { close: 100, ema20: 101, ema60: 95, ema120: 90, rsi14: 45, closePos: 0.1 } }).confirmed, false);
  assert.equal(evaluateSignalEdge({ ...base, indicators: null }).confirmed, false);
  assert.equal(evaluateSignalEdge({ ...base, timeframe: '60m', indicators: { close: 100, ema20: 101, ema60: 95, ema120: 90, rsi14: 45, closePos: 0.5 } }).confirmed, false);
  assert.equal(evaluateSignalEdge({ ...base, direction: 'SHORT', indicators: { close: 100, ema20: 101, ema60: 95, ema120: 90, rsi14: 45, closePos: 0.5 } }).confirmed, false);
});

test('보조지표 계산: 완료봉 60개 미만이면 null, 상승 추세면 EMA20>EMA60·RSI 100', () => {
  assert.equal(computeEdgeIndicators(Array.from({ length: 59 }, (_, i) => ({ close: 100 + i }))), null);
  const rising = Array.from({ length: 120 }, (_, i) => ({ close: 100 + i }));
  const ind = computeEdgeIndicators(rising)!;
  assert.ok(ind.ema20 > ind.ema60);
  assert.equal(ind.rsi14, 100);
  assert.equal(ind.close, 219);
  assert.ok(Number.isFinite(ind.ema120) && ind.ema120 < ind.ema60);
  assert.ok(Number.isNaN(computeEdgeIndicators(Array.from({ length: 100 }, (_, i) => ({ close: 100 + i })))!.ema120));
  const mixed = computeEdgeIndicators(Array.from({ length: 120 }, (_, i) => ({ close: 200 - (i % 2) })))!;
  assert.ok(ind.ema20 > mixed.ema20);
});

test('보조지표 되돌림 규칙이면 HTF 비정렬·ATR>4% 여도 노이즈 필터를 통과한다', () => {
  const step = 4 * 3600_000;
  const now = Date.parse('2026-12-23T00:00:00Z');
  const candles: Array<{ time: number; open: number; high: number; low: number; close: number; volume: number }> = [];
  let p = 100;
  for (let i = 0; i < 200; i += 1) {
    const drift = i >= 193 ? -0.005 : 0.004;
    const o = p; p *= 1 + drift; const c = p;
    candles.push({ time: now - (200 - i) * step, open: o, high: Math.max(o, c) * 1.004, low: Math.min(o, c) * 0.996, close: c, volume: 1000 });
  }
  const r = evaluateSignalNoise({
    market: 'FUTURES', timeframe: '4H', direction: 'LONG', nowMs: now,
    candles, contextCandles: candles, price: candles.at(-1)!.close,
    targetPct: 3, volumeRatio: 0.8, atrPct: 5, tradingValue: 5_000_000, spreadPercent: 0.05,
  });
  assert.equal(r.edge?.rule, 'FUTURES_4H_PULLBACK', r.edge?.note);
  assert.equal(r.edge?.confirmed, true, r.edge?.note);
  assert.ok(!r.reasons.some((reason) => reason.includes('HTF_NOT_ALIGNED')), r.reasons.join(' | '));
  assert.ok(!r.reasons.some((reason) => reason.includes('ATR_TOO_HIGH')), r.reasons.join(' | '));
  assert.ok(!r.reasons.some((reason) => reason.includes('EDGE_UNCONFIRMED')), r.reasons.join(' | '));
  assert.equal(r.pass, true, r.reasons.join(' | '));
  assert.ok(r.qualityScore >= 65, `qualityScore=${r.qualityScore}`);
});

test('보조지표 SHORT 게이트: 선물 4H 숏 EMA20<EMA60<EMA120 + 거래량≥1.2배면 통과한다', () => {
  const base = { lane: 'FUTURES' as const, timeframe: '4H', direction: 'SHORT' as const, htfScore: -0.5, atrPct: 2.5, volumeRatio: 1.3 };
  const hit = evaluateSignalEdge({ ...base, indicators: { close: 95, ema20: 96, ema60: 100, ema120: 105, rsi14: 40, prevClose: 95 } });
  assert.equal(hit.confirmed, true);
  assert.equal(hit.rule, 'FUTURES_4H_BEAR_TREND_SHORT');
  // 진입 타이밍 가드: RSI<40(이미 과매도) 또는 EMA20 아래 1.5 ATR 초과(급락 추격)는 불통과
  assert.equal(evaluateSignalEdge({ ...base, indicators: { close: 95, ema20: 96, ema60: 100, ema120: 105, rsi14: 35 } }).confirmed, false);
  assert.equal(evaluateSignalEdge({ ...base, indicators: { close: 88, ema20: 96, ema60: 100, ema120: 105, rsi14: 45, prevClose: 95 } }).confirmed, false);
  // 거래량 부족·역배열 아님·EMA120 미확인·롱 방향은 불통과
  assert.equal(evaluateSignalEdge({ ...base, volumeRatio: 1.1, indicators: { close: 95, ema20: 96, ema60: 100, ema120: 105, rsi14: 40, prevClose: 95 } }).confirmed, false);
  assert.equal(evaluateSignalEdge({ ...base, indicators: { close: 95, ema20: 96, ema60: 100, ema120: 97, rsi14: 40, prevClose: 95 } }).confirmed, false);
  assert.equal(evaluateSignalEdge({ ...base, indicators: { close: 95, ema20: 96, ema60: 100, ema120: Number.NaN, rsi14: 40, prevClose: 95 } }).confirmed, false);
  assert.equal(evaluateSignalEdge({ ...base, direction: 'LONG', indicators: { close: 95, ema20: 96, ema60: 100, ema120: 105, rsi14: 40, prevClose: 95 } }).confirmed, false);
  // 신호봉이 +2% 초과 반등봉이면(저점 반등 직후 숏 추격) 불통과
  assert.equal(evaluateSignalEdge({ ...base, indicators: { close: 95, ema20: 96, ema60: 100, ema120: 105, rsi14: 45, prevClose: 90 } }).confirmed, false);
});

test('보조지표 숏 규칙: 선물 4H 하락 배열+거래량이면 HTF 숏 정렬과 함께 노이즈 필터를 통과한다', () => {
  const step = 4 * 3600_000;
  const now = Date.parse('2026-12-23T00:00:00Z');
  const candles: Array<{ time: number; open: number; high: number; low: number; close: number; volume: number }> = [];
  let p = 200;
  for (let i = 0; i < 200; i += 1) {
    // 순하락(EMA 20<60<120)이지만 등락을 섞어 RSI 40~50(추세 지속 구간)이 되게 한다
    const drift = i % 2 === 0 ? -0.005 : 0.004;
    const o = p; p *= 1 + drift; const c = p;
    candles.push({ time: now - (200 - i) * step, open: o, high: Math.max(o, c) * 1.004, low: Math.min(o, c) * 0.996, close: c, volume: 1000 });
  }
  const r = evaluateSignalNoise({
    market: 'FUTURES', timeframe: '4H', direction: 'SHORT', nowMs: now,
    candles, contextCandles: candles, price: candles.at(-1)!.close,
    targetPct: 3, volumeRatio: 1.3, atrPct: 2.5, tradingValue: 5_000_000, spreadPercent: 0.05,
  });
  assert.equal(r.edge?.rule, 'FUTURES_4H_BEAR_TREND_SHORT', r.edge?.note);
  assert.equal(r.edge?.confirmed, true, r.edge?.note);
  assert.equal(r.pass, true, r.reasons.join(' | '));
  assert.ok(r.qualityScore >= 65, `qualityScore=${r.qualityScore}`);
});

test('보조지표 US 1D 게이트: RSI<30 과매도 반등과 EMA 20>60>120+거래량≥1.5배가 통과한다', () => {
  const base = { lane: 'US' as const, timeframe: '1D', direction: 'LONG' as const, htfScore: 0.1, atrPct: 1.5, volumeRatio: 0.8 };
  const oversold = evaluateSignalEdge({ ...base, indicators: { close: 90, ema20: 95, ema60: 100, ema120: 105, rsi14: 24 } });
  assert.equal(oversold.confirmed, true);
  assert.equal(oversold.rule, 'US_1D_OVERSOLD_BOUNCE');
  // RSI 25 경계(과매도지만 깊은 과매도 아님)·45는 하락 배열·거래량으로도 불통과
  assert.equal(evaluateSignalEdge({ ...base, indicators: { close: 90, ema20: 95, ema60: 100, ema120: 105, rsi14: 25 } }).confirmed, false);
  assert.equal(evaluateSignalEdge({ ...base, indicators: { close: 90, ema20: 95, ema60: 100, ema120: 105, rsi14: 45 } }).confirmed, false);
  const bullVol = evaluateSignalEdge({ ...base, volumeRatio: 1.6, indicators: { close: 110, ema20: 105, ema60: 100, ema120: 95, rsi14: 60 } });
  assert.equal(bullVol.confirmed, true);
  assert.equal(bullVol.rule, 'US_1D_BULL_VOLUME');
  assert.equal(evaluateSignalEdge({ ...base, volumeRatio: 1.2, indicators: { close: 110, ema20: 105, ema60: 100, ema120: 95, rsi14: 60 } }).confirmed, false);
  // EMA20 대비 4 ATR 이상 과열 추격(고점 매수)은 불통과 (atrPct 1.5% → 4 ATR ≈ 6% 이격)
  assert.equal(evaluateSignalEdge({ ...base, volumeRatio: 1.6, indicators: { close: 120, ema20: 105, ema60: 100, ema120: 95, rsi14: 60 } }).confirmed, false);
  // 다른 시간봉·숏은 US 1D 규칙 미적용
  assert.equal(evaluateSignalEdge({ ...base, timeframe: '60m', indicators: { close: 90, ema20: 95, ema60: 100, ema120: 105, rsi14: 24 } }).confirmed, false);
  assert.equal(evaluateSignalEdge({ ...base, direction: 'SHORT', indicators: { close: 90, ema20: 95, ema60: 100, ema120: 105, rsi14: 24 } }).confirmed, false);
});

test('보조지표 US 1D 과매도 규칙이면 HTF 비정렬이어도 노이즈 필터를 통과한다', () => {
  const step = 24 * 3600_000;
  const now = Date.parse('2026-12-23T15:00:00Z'); // 수요일 10:00 ET(장중)
  const candles: Array<{ time: number; open: number; high: number; low: number; close: number; volume: number }> = [];
  let p = 200;
  for (let i = 0; i < 200; i += 1) {
    const drift = i >= 180 ? -0.012 : -0.001;
    const o = p; p *= 1 + drift; const c = p;
    candles.push({ time: now - (200 - i) * step, open: o, high: Math.max(o, c) * 1.004, low: Math.min(o, c) * 0.996, close: c, volume: 5_000_000 });
  }
  const r = evaluateSignalNoise({
    market: 'US', timeframe: '1D', direction: 'LONG', nowMs: now,
    candles, contextCandles: candles, price: candles.at(-1)!.close,
    targetPct: 3, volumeRatio: 0.8, atrPct: 1.5, tradingValue: 100_000_000, spreadPercent: 0.05,
  });
  assert.equal(r.edge?.rule, 'US_1D_OVERSOLD_BOUNCE', r.edge?.note);
  assert.equal(r.edge?.confirmed, true, r.edge?.note);
  assert.ok(!r.reasons.some((reason) => reason.includes('HTF_NOT_ALIGNED')), r.reasons.join(' | '));
  assert.ok(!r.reasons.some((reason) => reason.includes('EDGE_UNCONFIRMED')), r.reasons.join(' | '));
  assert.equal(r.pass, true, r.reasons.join(' | '));
  assert.ok(r.qualityScore >= 65, `qualityScore=${r.qualityScore}`);
});

test('실증 우위 게이트: 조건 미충족 신호는 합격하지 않고 EDGE_UNCONFIRMED 사유가 남는다', () => {
  const daytime = Date.parse('2026-12-15T04:00:00Z');
  const candles = buildCandles(120, 300_000, daytime - 120 * 300_000, 0.08);
  const context = buildCandles(300, 900_000, daytime - 300 * 900_000, 0.08, 1);
  const spot = evaluateSignalNoise({
    market: 'SPOT', timeframe: '5m', direction: 'LONG', nowMs: daytime,
    candles, contextCandles: context, price: candles.at(-1)!.close,
    targetPct: 3, tradingValue: 2_000_000_000, spreadPercent: 0.05,
  });
  assert.equal(spot.pass, false);
  assert.ok(spot.reasons.some((reason) => reason.includes('EDGE_UNCONFIRMED')));
  // 노이즈 필터 자체(거래량·유동성·목표폭·추세)는 통과했고 우위 조건만 빠진 경우다.
  assert.ok(!spot.reasons.some((reason) => /^(VOLUME_WEAK|LIQUIDITY_LOW|COST_FLOOR|HTF_NOT_ALIGNED)/.test(reason)), spot.reasons.join(' | '));
});
