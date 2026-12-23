import assert from 'node:assert/strict';
import test from 'node:test';
import {
  aiChatContextTimeframe,
  deterministicTrendLine,
  explanationRefreshBucket,
  reconcileExplanationLines,
} from './agent-console-ai.ts';
import type { ChartBoardSummary } from './chart-summary.ts';

function summary(trend: ChartBoardSummary['trend'], signal: ChartBoardSummary['signal']): ChartBoardSummary {
  return {
    trend,
    bias: trend === '상승' ? 'bullish' : trend === '하락' ? 'bearish' : 'neutral',
    signal,
    latestClose: 100,
    changePercent: 1.2,
    support: 95,
    resistance: 105,
    targetReference: 110,
    invalidationReference: 90,
    rsi14: 42.1,
    macdHistogram: 139.67,
    volumeRatio20: 0.21,
    pattern: null,
    closedCandles: 600,
  };
}

test('aiChatContextTimeframe: 서버가 받는 시간봉만 보내고 월봉·전체는 비운다', () => {
  assert.equal(aiChatContextTimeframe('1H'), '1H');
  assert.equal(aiChatContextTimeframe('1D'), '1D');
  assert.equal(aiChatContextTimeframe('1M'), undefined);
  assert.equal(aiChatContextTimeframe('1W'), undefined);
  assert.equal(aiChatContextTimeframe('ALL'), undefined);
});

test('explanationRefreshBucket: 모든 시간봉이 1분마다 새 구간을 만든다', () => {
  const base = 1_800_000_000_000;
  assert.equal(explanationRefreshBucket('1m', base), explanationRefreshBucket('1D', base));
  assert.notEqual(explanationRefreshBucket('1H', base), explanationRefreshBucket('1H', base + 60_000));
});

test('deterministicTrendLine: 규칙 요약의 추세·신호를 그대로 인용한다', () => {
  const line = deterministicTrendLine(summary('하락', 'WATCH'), '1시간봉');
  assert.match(line, /1시간봉 하락 추세/);
  assert.match(line, /신호 관찰/);
});

test('reconcileExplanationLines: 하락 추세인데 AI가 상승 추세라고 하면 규칙 줄로 대체한다', () => {
  const lines = reconcileExplanationLines(
    [
      '추세: 1시간봉 기준 상승 추세입니다.',
      '리스크: 거래량이 줄고 있습니다.',
      '반대의견: 추가 하락 가능성도 있습니다.',
    ],
    summary('하락', 'WATCH'),
    '1시간봉',
  );
  assert.match(lines[0], /하락 추세/);
  assert.equal(lines.some((line) => /^추세:\s.*상승 추세/.test(line)), false);
  assert.ok(lines.length <= 3);
});

test('reconcileExplanationLines: 반대의견 줄은 반대 방향 언급을 허용한다', () => {
  const lines = reconcileExplanationLines(
    [
      '리스크: 지지선 이탈 위험이 있습니다.',
      '반대의견: 상승 전환 가능성도 남아 있습니다.',
    ],
    summary('하락', 'EXIT'),
    '5분봉',
  );
  assert.match(lines[0], /하락 추세/);
  assert.ok(lines.includes('반대의견: 상승 전환 가능성도 남아 있습니다.'));
});
