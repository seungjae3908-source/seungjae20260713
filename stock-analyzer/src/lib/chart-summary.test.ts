import test from 'node:test';
import assert from 'node:assert/strict';
import type { NormalizedChartCandle } from './chart-candle-normalizer.ts';
import { resolveChartBoardSignal, summarizeChartForBoard } from './chart-summary.ts';

function candles(count = 140, options: { openLast?: boolean } = {}): NormalizedChartCandle[] {
  return Array.from({ length: count }, (_, index) => {
    const base = 100 + index * 0.4 + Math.sin(index / 4) * 3;
    const open = base - Math.cos(index / 3) * 0.7;
    const close = base + Math.sin(index / 5) * 0.8;
    return {
      time: 1_700_000_000 + index * 300,
      sourceTime: String(1_700_000_000 + index * 300),
      open,
      high: Math.max(open, close) + 1.2,
      low: Math.min(open, close) - 1.1,
      close,
      volume: 1_000 + index * 7 + (index % 5) * 100,
      isClosed: !(options.openLast && index === count - 1),
      closeStateSource: 'provider' as const,
    };
  });
}

test('캔들이 2개 미만이면 분석을 만들지 않는다', () => {
  assert.equal(summarizeChartForBoard([]), null);
  assert.equal(summarizeChartForBoard(candles(1)), null);
});

test('지표를 계산할 봉이 모자라면(30봉 미만) 판정을 만들지 않는다', () => {
  assert.equal(summarizeChartForBoard(candles(10)), null);
  assert.equal(summarizeChartForBoard(candles(29)), null);
  assert.ok(summarizeChartForBoard(candles(30)) != null);
});

test('직전 봉 종가가 0 이면 등락률을 만들지 않는다', () => {
  const rows = candles(30);
  rows[rows.length - 2].close = 0;
  assert.equal(summarizeChartForBoard(rows), null);
});

test('정상 캔들이면 추세·신호·참고 가격을 모두 숫자로 돌려준다', () => {
  const rows = candles();
  const summary = summarizeChartForBoard(rows);
  assert.ok(summary, '요약이 있어야 한다');
  assert.ok(['상승', '하락', '중립'].includes(summary.trend));
  assert.ok(['bullish', 'bearish', 'neutral'].includes(summary.bias));
  assert.ok(['WATCH', 'HOLD', 'EXIT'].includes(summary.signal));
  for (const value of [
    summary.latestClose,
    summary.support,
    summary.resistance,
    summary.targetReference,
    summary.invalidationReference,
  ]) {
    assert.ok(Number.isFinite(value), '참고 가격은 유한한 숫자여야 한다');
  }
  assert.ok(summary.support <= summary.resistance, '지지는 저항보다 낮아야 한다');
  assert.equal(summary.closedCandles, rows.length);
});

test('등락률은 마지막 두 봉 종가로 계산한다', () => {
  const rows = candles(40);
  const latest = rows[rows.length - 1];
  const previous = rows[rows.length - 2];
  const summary = summarizeChartForBoard(rows);
  assert.ok(summary);
  const expected = ((latest.close - previous.close) / previous.close) * 100;
  assert.ok(summary.changePercent != null);
  assert.ok(Math.abs(summary.changePercent - expected) < 1e-9);
});

test('진행 중(미완료) 봉은 완료 봉 수에서 제외한다', () => {
  const rows = candles(60, { openLast: true });
  const summary = summarizeChartForBoard(rows);
  assert.ok(summary);
  assert.equal(summary.closedCandles, rows.length - 1);
});

test('invalidated patterns do not freeze the board signal', () => {
  // 라이브 실례: 하락 추세 + 무효화된 W자(불리시) → HOLD 고정 버그
  assert.equal(
    resolveChartBoardSignal({
      trend: '하락',
      macdHistogram: -1,
      pattern: { status: 'invalidated', bias: 'bullish' },
    }),
    'EXIT',
  );
  // 라이브 실례: 상승 추세 + 무효화된 M자(베어리시) → EXIT 고정 버그
  assert.equal(
    resolveChartBoardSignal({
      trend: '상승',
      macdHistogram: 1,
      pattern: { status: 'invalidated', bias: 'bearish' },
    }),
    'HOLD',
  );
  assert.equal(
    resolveChartBoardSignal({
      trend: '상승',
      macdHistogram: -1,
      pattern: { status: 'invalidated', bias: 'bearish' },
    }),
    'WATCH',
  );
});

test('candidate and confirmed patterns keep their intended signal mapping', () => {
  assert.equal(resolveChartBoardSignal({ trend: '상승', macdHistogram: 1, pattern: { status: 'candidate', bias: 'bearish' } }), 'WATCH');
  assert.equal(resolveChartBoardSignal({ trend: '하락', macdHistogram: -1, pattern: { status: 'confirmed', bias: 'bullish' } }), 'HOLD');
  assert.equal(resolveChartBoardSignal({ trend: '상승', macdHistogram: 1, pattern: { status: 'confirmed', bias: 'bearish' } }), 'EXIT');
  assert.equal(resolveChartBoardSignal({ trend: '중립', macdHistogram: 0, pattern: null }), 'WATCH');
});
