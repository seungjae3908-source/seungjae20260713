import test from 'node:test';
import assert from 'node:assert/strict';
import type { ChartBoardSummary } from './chart-summary.ts';
import { buildExpertReads } from './chart-expert-read.ts';

function summary(over: Partial<ChartBoardSummary> = {}): ChartBoardSummary {
  return {
    trend: '상승',
    bias: 'bullish',
    signal: 'HOLD',
    latestClose: 100,
    changePercent: 1,
    support: 95,
    resistance: 105,
    targetReference: 110,
    invalidationReference: 95,
    rsi14: 55,
    macdHistogram: 0.4,
    volumeRatio20: 1.1,
    pattern: null,
    closedCandles: 120,
    ...over,
  };
}

function readsFor(input: ChartBoardSummary) {
  return buildExpertReads({
    summary: input,
    sma5: null,
    sma20: null,
    sma60: null,
    macdHistogram: null,
    macdHistogramPrev: null,
    atr14: null,
    market: 'KR',
    timeframeLabel: '1시간봉',
    direction: 'long',
  });
}

test('목표가가 현재가 위에 있으면 손익비를 계산한다', () => {
  const reads = readsFor(summary({ latestClose: 100, targetReference: 110, invalidationReference: 95 }));
  const rr = reads.find((read) => read.key === 'rr');
  assert.ok(rr, '손익비 항목이 있어야 한다');
  assert.equal(rr.value, '2.00 : 1');
});

test('음수 히스토그램이 0 쪽으로 줄면 하락 모멘텀이 약해졌다고 읽는다', () => {
  const reads = buildExpertReads({
    summary: summary({ trend: '하락', bias: 'bearish', signal: 'EXIT' }),
    sma5: null,
    sma20: null,
    sma60: null,
    macdHistogram: -0.7,
    macdHistogramPrev: -1.0,
    atr14: null,
    market: 'KR',
    timeframeLabel: '1시간봉',
    direction: 'long',
  });
  const macd = reads.find((read) => read.key === 'macd');
  assert.ok(macd);
  assert.match(macd.read, /하락 모멘텀이 약해지고/);
  assert.doesNotMatch(macd.read, /커지는 중/);
});

test('음수 히스토그램이 더 커지면 하락 모멘텀이 강해졌다고 읽는다', () => {
  const reads = buildExpertReads({
    summary: summary({ trend: '하락', bias: 'bearish', signal: 'EXIT' }),
    sma5: null,
    sma20: null,
    sma60: null,
    macdHistogram: -1.4,
    macdHistogramPrev: -1.0,
    atr14: null,
    market: 'KR',
    timeframeLabel: '1시간봉',
    direction: 'long',
  });
  const macd = reads.find((read) => read.key === 'macd');
  assert.ok(macd);
  assert.match(macd.read, /하락 모멘텀이 강해지고/);
});

test('이미 목표가를 넘어선 롱에서는 음수 거리로 만든 가짜 손익비를 표시하지 않는다', () => {
  // 현재가 108 > 목표 105 이면 목표 거리와 무효화 거리가 모두 음수다.
  // 이전 구현은 절댓값 비율(0.23:1)을 정상 손익비처럼 표시했다.
  const reads = readsFor(summary({ latestClose: 108, targetReference: 105, invalidationReference: 95 }));
  assert.equal(reads.some((read) => read.key === 'rr'), false);
});
