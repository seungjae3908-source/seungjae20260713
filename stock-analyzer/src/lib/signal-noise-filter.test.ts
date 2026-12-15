import test from 'node:test';
import assert from 'node:assert/strict';
import type { ChartBoardSummary } from './chart-summary.ts';
import type { TimeframeKey, TimeframeRow } from './timeframe-verdict.ts';
import { aggregateTimeframeVerdict, higherTimeframeVerdict } from './timeframe-verdict.ts';
import { buildComprehensiveOpinion } from './chart-comprehensive-opinion.ts';

function summary(over: Partial<ChartBoardSummary> = {}): ChartBoardSummary {
  return {
    trend: '상승', bias: 'bullish', signal: 'HOLD', latestClose: 100, changePercent: 1,
    support: 95, resistance: 108, targetReference: 108, invalidationReference: 95,
    rsi14: 55, macdHistogram: 0.4, volumeRatio20: 1.3, pattern: null, closedCandles: 120, ...over,
  };
}

function rows(map: Record<string, '상승' | '하락' | '중립'>): TimeframeRow[] {
  return Object.entries(map).map(([key, trend]) => ({
    key: key as TimeframeKey,
    label: key,
    summary: summary({
      trend,
      bias: trend === '상승' ? 'bullish' : trend === '하락' ? 'bearish' : 'neutral',
      signal: trend === '상승' ? 'HOLD' : trend === '하락' ? 'EXIT' : 'WATCH',
    }),
    status: 'ok',
  }));
}

function opinion(over: Partial<Parameters<typeof buildComprehensiveOpinion>[0]>) {
  const input = {
    market: 'KR' as const,
    timeframe: '5m',
    timeframeLabel: '5분봉',
    summary: summary(),
    rows: rows({ '1m': '상승', '5m': '상승', '15m': '상승', '1H': '상승', '4H': '상승', '1D': '상승' }),
    verdict: undefined as ReturnType<typeof aggregateTimeframeVerdict> | undefined,
    currentPrice: 100,
    ...over,
  };
  return buildComprehensiveOpinion({ ...input, verdict: aggregateTimeframeVerdict(input.rows) });
}

test('상위 시간봉(1H·4H·1D)이 모두 상승이면 5분봉 매수 검토가 통과한다', () => {
  const result = opinion({});
  assert.equal(result.action, 'buy');
  assert.ok(result.lines.some((line) => line.key === 'noise' && line.value === '통과'));
});

test('분봉(1분)만 상승이고 1H·4H·1D가 하락이면 신규 매수를 하지 않는다(노이즈 필터)', () => {
  const result = opinion({
    timeframe: '1m',
    timeframeLabel: '1분봉',
    rows: rows({ '1m': '상승', '5m': '상승', '15m': '상승', '1H': '하락', '4H': '하락', '1D': '하락' }),
    summary: summary({ trend: '상승' }),
  });
  assert.equal(result.action, 'wait');
  const noise = result.lines.find((line) => line.key === 'noise');
  assert.ok(noise && noise.value === '관찰');
  assert.match(noise!.read, /노이즈 시간봉/);
  assert.match(noise!.read, /불일치/);
});

test('1분봉 화면에서는 상위 추세가 같아도 신규 진입을 보류한다', () => {
  const result = opinion({ timeframe: '1m', timeframeLabel: '1분봉' });
  assert.equal(result.action, 'wait');
});

test('목표 여지가 왕복비용×3 미만이면 신규 매수를 보류한다(비용 하한)', () => {
  const result = opinion({
    summary: summary({ support: 99.5, resistance: 100.4 }),
    currentPrice: 100,
  });
  assert.equal(result.action, 'wait');
  const noise = result.lines.find((line) => line.key === 'noise');
  assert.match(noise!.read, /왕복비용×3/);
});

test('higherTimeframeVerdict 는 분봉을 제외하고 1H·4H·1D만 집계한다', () => {
  const htf = higherTimeframeVerdict(rows({ '1m': '하락', '5m': '하락', '1H': '상승', '4H': '상승', '1D': '상승' }));
  assert.equal(htf.verdict, '상승 우위');
  assert.equal(htf.used, 3);
  const missing = higherTimeframeVerdict(rows({ '1m': '상승', '5m': '상승' }));
  assert.equal(missing.verdict, '판정 불가');
  assert.equal(missing.used, 0);
});
