import test from 'node:test';
import assert from 'node:assert/strict';
import type { ChartBoardSummary } from './chart-summary.ts';
import type { TimeframeKey, TimeframeRow } from './timeframe-verdict.ts';
import { aggregateTimeframeVerdict } from './timeframe-verdict.ts';
import { buildComprehensiveOpinion } from './chart-comprehensive-opinion.ts';

function makeSummary(over: Partial<ChartBoardSummary> = {}): ChartBoardSummary {
  return {
    trend: '상승',
    bias: 'bullish',
    signal: 'HOLD',
    latestClose: 100,
    changePercent: 1.2,
    support: 95,
    resistance: 108,
    targetReference: 108,
    invalidationReference: 95,
    rsi14: 57,
    macdHistogram: 0.4,
    volumeRatio20: 1.3,
    pattern: null,
    closedCandles: 120,
    ...over,
  };
}

function makeRows(trend: '상승' | '하락' | '중립', keys: TimeframeKey[] = ['1m', '5m', '30m', '1H', '4H', '1D']): TimeframeRow[] {
  return keys.map((key) => ({
    key,
    label: key,
    summary: makeSummary({
      trend,
      bias: trend === '상승' ? 'bullish' : trend === '하락' ? 'bearish' : 'neutral',
      signal: trend === '상승' ? 'HOLD' : trend === '하락' ? 'EXIT' : 'WATCH',
    }),
    status: 'ok',
  }));
}

function opinionFor(over: Parameters<typeof buildComprehensiveOpinion>[0]) {
  return buildComprehensiveOpinion({
    market: 'KR',
    timeframe: '1H',
    timeframeLabel: '1시간봉',
    summary: over.summary,
    rows: over.rows,
    verdict: over.verdict ?? aggregateTimeframeVerdict(over.rows),
    ...over,
  });
}

test('상승 우위 + 미보유 → 분할 매수 검토와 근거·면책 문구를 만든다', () => {
  const rows = makeRows('상승');
  const opinion = opinionFor({ summary: makeSummary(), rows, currentPrice: 100 });
  assert.equal(opinion.action, 'buy');
  assert.equal(opinion.actionLabel, '분할 매수 검토');
  assert.match(opinion.headline, /상승 우위/);
  assert.ok(opinion.lines.some((line) => line.key === 'timeframe'));
  assert.ok(opinion.lines.some((line) => line.key === 'current'));
  assert.ok(opinion.lines.some((line) => line.key === 'range'));
  assert.equal(opinion.holdingLines.length, 0);
  assert.match(opinion.disclaimer, /수익을 보장하지/);
});

test('하락 우위 + 보유 평단 → 비중 축소·손절 검토와 평단 응대(추가매수·손절 기준)', () => {
  const rows = makeRows('하락');
  const summary = makeSummary({ trend: '하락', bias: 'bearish', signal: 'EXIT', rsi14: 38, macdHistogram: -0.5 });
  const opinion = opinionFor({
    summary,
    rows,
    currentPrice: 97,
    holding: { averageEntryPrice: 110, quantity: 10 },
  });
  assert.equal(opinion.action, 'reduce');
  assert.equal(opinion.actionLabel, '비중 축소·손절 검토');
  assert.match(opinion.headline, /평단/);
  const keys = opinion.holdingLines.map((line) => line.key);
  assert.deepEqual(keys, ['avg', 'add', 'stop', 'target']);
  assert.match(opinion.holdingLines.find((line) => line.key === 'avg')!.value, /-11\.82%/);
  const stop = opinion.holdingLines.find((line) => line.key === 'stop')!;
  assert.match(stop.value, /종가 < 95/);
});

test('상승 우위 + 평단 아래(평가손실) → 추가매수 검토', () => {
  const rows = makeRows('상승');
  const opinion = opinionFor({
    summary: makeSummary(),
    rows,
    currentPrice: 100,
    holding: { averageEntryPrice: 120, quantity: 5 },
  });
  assert.equal(opinion.action, 'buy');
  assert.match(opinion.actionLabel, /추가매수/);
  assert.match(opinion.headline, /평단/);
});

test('혼조면 미보유는 관망, 보유는 보유 유지·관망', () => {
  const rows = [
    ...makeRows('상승', ['1m', '5m', '30m', '1H']),
    ...makeRows('하락', ['4H', '1D']),
  ];
  const verdict = aggregateTimeframeVerdict(rows);
  assert.equal(verdict.verdict, '혼조');
  const flat = opinionFor({ summary: makeSummary({ trend: '중립', bias: 'neutral', signal: 'WATCH' }), rows, verdict, currentPrice: 100 });
  assert.equal(flat.action, 'wait');
  assert.equal(flat.actionLabel, '관망');
  const held = opinionFor({
    summary: makeSummary({ trend: '중립', bias: 'neutral', signal: 'WATCH' }),
    rows,
    verdict,
    currentPrice: 100,
    holding: { averageEntryPrice: 99, quantity: 2 },
  });
  assert.equal(held.action, 'hold');
  assert.match(held.actionLabel, /관망/);
});

test('숏 모드: 하락 우위는 숏에 유리, 평단 응대·청산 기준이 뒤집힌다', () => {
  const rows = makeRows('하락');
  const summary = makeSummary({ trend: '하락', bias: 'bearish', signal: 'EXIT', rsi14: 42, macdHistogram: -0.4 });
  const opinion = opinionFor({
    summary,
    rows,
    currentPrice: 100,
    direction: 'short',
    holding: { averageEntryPrice: 96, quantity: 3 },
  });
  assert.equal(opinion.action, 'buy');
  assert.match(opinion.actionLabel, /추가 숏/);
  const stop = opinion.holdingLines.find((line) => line.key === 'stop')!;
  assert.match(stop.value, /종가 > 108/);
  const avg = opinion.holdingLines.find((line) => line.key === 'avg')!;
  assert.match(avg.value, /-4\.17%/); // 숏 포지션: 96 → 100 상승은 손실
});

test('하락 우위라도 현재가가 지지 위면 "지지 아래로 내려간 흐름"이라고 쓰지 않는다', () => {
  const rows = makeRows('하락');
  const summary = makeSummary({ trend: '하락', bias: 'bearish', signal: 'EXIT', rsi14: 38, macdHistogram: -0.5 });
  const above = opinionFor({ summary, rows, currentPrice: 100 });
  assert.equal(above.action, 'wait');
  assert.match(above.headline, /지지 95원 위에 있지만/);
  assert.doesNotMatch(above.headline, /지지 95원 아래/);
  const below = opinionFor({ summary, rows, currentPrice: 90 });
  assert.equal(below.action, 'wait');
  assert.match(below.headline, /지지 95원 아래에 있어/);
});

test('평단 미확인이면 손익을 계산하지 않고 추가매수·손절을 만들지 않는다', () => {
  const rows = makeRows('상승');
  const opinion = opinionFor({
    summary: makeSummary(),
    rows,
    currentPrice: 100,
    holding: { averageEntryPrice: null, quantity: 7 },
  });
  assert.ok(opinion.headline.includes('평단 미확인'));
  const avg = opinion.holdingLines.find((line) => line.key === 'avg')!;
  assert.equal(avg.value, '평단 미확인');
  assert.equal(opinion.holdingLines.some((line) => line.key === 'add'), false);
});

test('외부 근거(재무·수급·뉴스/공시)는 값이 있을 때만 근거 줄이 된다', () => {
  const rows = makeRows('상승');
  const withoutEvidence = opinionFor({ summary: makeSummary(), rows });
  assert.equal(withoutEvidence.lines.some((line) => line.key === 'financials'), false);
  const opinion = opinionFor({
    summary: makeSummary(),
    rows,
    evidence: {
      financials: { period: '2025', revenueYoY: 10.2, operatingIncomeYoY: -3.4, netIncomeYoY: 5 },
      flow: { label: '선물 수급(공개)', value: '롱 71.3% · 숏 28.7%', read: '참고', tone: 'idle' },
      newsCount: 2,
      disclosureCount: 1,
      cautionKeywords: ['유상증자'],
    },
  });
  assert.ok(opinion.lines.some((line) => line.key === 'financials'));
  assert.ok(opinion.lines.some((line) => line.key === 'flow'));
  // 시장별 수급이 2개(선물 OI·펀딩 + 롱숏)면 flow, flow-2 로 따로 표시한다.
  const multi = opinionFor({
    summary: makeSummary(),
    rows,
    evidence: {
      flow: [
        { label: '선물 OI·펀딩', value: 'OI 185.0K · 펀딩 0.0120%', read: '참고', tone: 'idle' },
        { label: '선물 롱·숏 비중(공개)', value: '롱 71.3% · 숏 28.7%', read: '참고', tone: 'idle' },
      ],
    },
  });
  assert.ok(multi.lines.some((line) => line.key === 'flow' && line.label === '선물 OI·펀딩'));
  assert.ok(multi.lines.some((line) => line.key === 'flow-2' && line.label.includes('롱·숏')));
  const newsLine = opinion.lines.find((line) => line.key === 'newsDisclosure')!;
  assert.match(newsLine.read, /유상증자/);
  assert.equal(newsLine.tone, 'warn');
});

test('데이터가 부족하면 판단 보류', () => {
  const opinion = opinionFor({
    summary: null,
    rows: [],
    verdict: aggregateTimeframeVerdict([]),
  });
  assert.equal(opinion.action, 'insufficient');
  assert.equal(opinion.actionLabel, '판단 보류');
});

test('보유 side가 short이고 레버리지가 있으면 숏 평단·레버리지 반영 손익을 쓴다', () => {
  const rows = makeRows('상승');
  const opinion = opinionFor({
    market: 'FUTURES',
    summary: makeSummary({ latestClose: 100 }),
    rows,
    currentPrice: 90,
    direction: 'long',
    holding: { averageEntryPrice: 100, quantity: 1, side: 'short', leverage: 10 },
  });
  const avg = opinion.holdingLines.find((line) => line.key === 'avg');
  assert.ok(avg);
  assert.match(avg!.value, /숏 평단/);
  assert.match(avg!.value, /\+100\.00%/);
  assert.match(avg!.value, /×10/);
  assert.match(avg!.read, /레버리지 ×10 반영/);
});

test('보유 side가 long이면 분석 모드가 short여도 롱 평단 기준으로 계산한다', () => {
  const rows = makeRows('하락');
  const opinion = opinionFor({
    market: 'FUTURES',
    summary: makeSummary({ latestClose: 110, trend: '하락', bias: 'bearish', signal: 'EXIT' }),
    rows,
    currentPrice: 110,
    direction: 'short',
    holding: { averageEntryPrice: 100, quantity: 2, side: 'long', leverage: 2 },
  });
  const avg = opinion.holdingLines.find((line) => line.key === 'avg');
  assert.ok(avg);
  assert.match(avg!.value, /롱 평단/);
  assert.match(avg!.value, /\+20\.00%/);
});

test('레버리지·side가 없으면 기존처럼 모드 방향·원금 기준으로 계산한다', () => {
  const rows = makeRows('하락');
  const opinion = opinionFor({
    market: 'FUTURES',
    summary: makeSummary({ latestClose: 90, trend: '하락', bias: 'bearish', signal: 'EXIT' }),
    rows,
    currentPrice: 90,
    direction: 'short',
    holding: { averageEntryPrice: 100, quantity: 1 },
  });
  const avg = opinion.holdingLines.find((line) => line.key === 'avg');
  assert.ok(avg);
  assert.match(avg!.value, /숏 평단/);
  assert.match(avg!.value, /\+10\.00%/);
  assert.doesNotMatch(avg!.value, /×/);
});
