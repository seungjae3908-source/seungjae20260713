import test from 'node:test';
import assert from 'node:assert/strict';
import {
  aucScore, closedQualityCandles, costBreakdownFor, deflatedSharpeProbability,
  evaluateHtfAlignment, evaluateSignalNoise, maxDrawdownFromReturns, resampleHigherTimeframes,
  settleShadowTrade, shadowHorizonBars, type QualityCandle,
} from './signal-quality';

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
    market: 'SPOT', timeframe: '5m', direction: 'LONG', nowMs: daytime,
    candles: candles2, contextCandles: context2, price: candles2.at(-1)!.close,
    targetPct: 3, tradingValue: 2_000_000_000, spreadPercent: 0.05,
  });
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
