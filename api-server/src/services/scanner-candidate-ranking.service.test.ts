import './forward-calibration-gross-edge.service.test';
import './forward-recommendation-observer-runtime.service.test';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  finalizeScannerCandidateOrder,
  passesMinimumBacktestQuality,
  rankScannerCandidates,
} from './scanner-candidate-ranking.service';
import { buildScannerDiscoveryView } from './scanner-discovery-view.service';
import type { ScannerBacktestQualitySummary, ScannerSignalCard } from './scanner-signal.types';

function card(symbol: string, score = 80): ScannerSignalCard {
  return {
    signalId: `signal:${symbol}`,
    assetClass: 'stock',
    market: 'KR',
    exchange: 'KRX',
    symbol,
    name: symbol,
    currency: 'KRW',
    assetType: 'stock',
    listingStatus: 'LISTED',
    price: 100,
    changePercent: 1,
    direction: 'LONG',
    signalState: 'DETECTED',
    score,
    confidence: 82,
    dataCompleteness: 90,
    riskScore: 30,
    riskLevel: 'LOW',
    liquidity: 1_000_000,
    volume: 10_000,
    tradingValue: 1_000_000,
    spreadPercent: 0.1,
    volatilityPercent: 2,
    matched: ['추세'],
    notMatched: ['거래량'],
    unverified: [],
    evidence: [],
    pricePlan: {
      entryZone: { from: 99, to: 100 },
      invalidation: 95,
      stopLoss: 95,
      targets: [108],
      riskReward: 1.6,
    },
    dataState: 'complete',
    dataSources: ['test'],
    observedAt: '2026-08-10T00:00:00.000Z',
    expiresAt: '2026-08-11T00:00:00.000Z',
    strongSignalEligible: true,
    warnings: [],
    strategyMode: 'swing',
    signalGrade: 'A',
    dataQuality: { state: 'TRUSTED', score: 95, strongSignalAllowed: true, issues: [] },
    quantScore: {
      technical: score,
      trend: score,
      momentum: score,
      volume: score,
      liquidity: score,
      volatility: score,
      marketRegime: score,
      risk: 80,
    },
  };
}

function verified(overrides: Partial<ScannerBacktestQualitySummary> = {}): ScannerBacktestQualitySummary {
  return {
    status: 'verified',
    oosWinRate: 55,
    walkForwardWinRate: 54,
    expectancyPercent: 0.8,
    profitFactor: 1.5,
    maxDrawdownPercent: -12,
    tradeCount: 120,
    minimumTradeCount: 40,
    netReturnPercent: 18,
    regimeScore: 75,
    oosStabilityScore: 72,
    costsIncluded: true,
    slippageIncluded: true,
    lookaheadGuarded: true,
    survivorshipGuarded: true,
    oos: true,
    walkForward: true,
    ...overrides,
  };
}

test('high win rate cannot pass when profit factor is below one', () => {
  assert.equal(passesMinimumBacktestQuality(verified({ oosWinRate: 75, profitFactor: 0.9 })), false);
});

test('lower win rate can pass with positive expectancy and strong profit factor', () => {
  assert.equal(passesMinimumBacktestQuality(verified({
    oosWinRate: 48,
    walkForwardWinRate: 49,
    profitFactor: 1.8,
    expectancyPercent: 0.7,
  })), true);
});

test('lookahead and survivorship guards are mandatory', () => {
  assert.equal(passesMinimumBacktestQuality(verified({ lookaheadGuarded: false })), false);
  assert.equal(passesMinimumBacktestQuality(verified({ survivorshipGuarded: false })), false);
});

test('missing OOS/WF metrics fail closed to B watch candidate', () => {
  const result = rankScannerCandidates({ cards: [card('005930')], market: 'KR', strategy: 'swing' });
  assert.equal(result.cards.length, 1);
  assert.equal(result.cards[0].signalGrade, 'B');
  assert.ok(result.cards[0].candidateRanking?.watchReasons.includes('OOS/Walk-forward 검증 데이터 필요'));
  assert.equal(result.diagnostics.backtestMissingCount, 1);
});

test('soft minimum score never removes an otherwise safe watch candidate', () => {
  const result = rankScannerCandidates({
    cards: [card('LOW', 42)],
    market: 'KR',
    strategy: 'swing',
    softMinimumScore: 80,
  });
  assert.equal(result.cards.length, 1);
  assert.equal(result.cards[0].symbol, 'LOW');
  assert.equal(result.cards[0].signalGrade, 'B');
});

test('hard data-quality failure is never relaxed to fill top ten', () => {
  const blocked = card('BLOCKED');
  blocked.dataState = 'stale';
  blocked.dataQuality = {
    state: 'DATA_UNTRUSTED',
    score: 20,
    strongSignalAllowed: false,
    issues: [{ code: 'STALE_TIMESTAMP', severity: 'blocking', message: 'stale' }],
  };
  const result = rankScannerCandidates({
    cards: [blocked, card('SAFE')],
    market: 'KR',
    strategy: 'swing',
    backtests: { SAFE: verified() },
    limit: 10,
  });
  assert.deepEqual(result.cards.map((item) => item.symbol), ['SAFE']);
  assert.equal(result.diagnostics.hardFilterRejectedCount, 1);
});

test('futures quality is selected by symbol and direction without cross-credit', () => {
  const long = card('BTCUSDT', 90);
  long.assetClass = 'coin_futures'; long.action = 'LONG'; long.direction = 'LONG';
  const short = { ...long, signalId: 'btc-short', action: 'SHORT' as const, direction: 'SHORT' as const };
  const result = rankScannerCandidates({
    cards: [long, short], market: 'futures', strategy: 'swing',
    backtests: { 'BTCUSDT|LONG': verified() },
  });
  assert.equal(result.cards.find((item) => item.direction === 'LONG')?.signalGrade, 'S');
  assert.equal(result.cards.find((item) => item.direction === 'SHORT')?.signalGrade, 'B');
  assert.equal(result.diagnostics.backtestMissingCount, 1);
});

test('top ten is a maximum and does not synthesize extra candidates', () => {
  const cards = Array.from({ length: 13 }, (_, index) => card(`S${index}`, 70 + index));
  const result = rankScannerCandidates({ cards, market: 'KR', strategy: 'swing', limit: 10 });
  assert.equal(result.cards.length, 10);
  assert.equal(result.diagnostics.finalDisplayedCount, 10);
});

test('discovery keeps broad safe candidates while trade review remains capped at ten', () => {
  const cards = Array.from({ length: 14 }, (_, index) => card(`D${index}`, 60 + index));
  const strict = rankScannerCandidates({ cards, market: 'KR', strategy: 'swing', limit: 10 });
  const discovery = buildScannerDiscoveryView(cards, { tradeReviewCount: strict.cards.length, limit: 100 });
  assert.equal(strict.cards.length, 10);
  assert.equal(discovery.candidateCount, 14);
  assert.equal(discovery.returnedCount, 14);
  assert.equal(discovery.tradeReviewCount, 10);
  assert.equal(discovery.truncated, false);
  assert.equal(discovery.executionAuthority, 'NONE');
  assert.ok(discovery.cards.every((item) => item.discoveryOnly && !item.paperEligible && !item.autoTradeEligible));
  assert.ok(discovery.cards.every((item) => item.tradingBlockers.includes('PROFITABILITY_EVIDENCE_NOT_ATTESTED')));
});

test('discovery accepts futures shorts but rejects stock shorts neutral and stale data', () => {
  const futuresShort = card('FUTURES_SHORT');
  futuresShort.assetClass = 'coin_futures';
  futuresShort.market = 'BITGET';
  futuresShort.exchange = 'BITGET';
  futuresShort.currency = 'USDT';
  futuresShort.assetType = 'futures';
  futuresShort.direction = 'SHORT';

  const stockShort = card('STOCK_SHORT');
  stockShort.direction = 'SHORT';
  const neutral = card('NEUTRAL');
  neutral.direction = 'NEUTRAL';
  const stale = card('STALE');
  stale.dataState = 'stale';

  const discovery = buildScannerDiscoveryView(
    [futuresShort, stockShort, neutral, stale],
    { tradeReviewCount: 0, limit: 100 },
  );
  assert.deepEqual(discovery.cards.map((item) => item.symbol), ['FUTURES_SHORT']);
  assert.equal(discovery.cards[0].direction, 'SHORT');
});

test('without backtests ranking score stays on a 0-100 scale and follows live signal score', () => {
  const result = rankScannerCandidates({
    cards: [card('LOW', 60), card('HIGH', 88), card('MID', 75)],
    market: 'KR',
    strategy: 'swing',
  });
  assert.deepEqual(result.cards.map((item) => item.symbol), ['HIGH', 'MID', 'LOW']);
  assert.deepEqual(result.cards.map((item) => item.candidateRanking?.rank), [1, 2, 3]);
  for (const item of result.cards) {
    const score = item.candidateRanking?.score ?? 0;
    assert.ok(score > 40 && score <= 100, `ranking score must be on 0-100 scale, got ${score}`);
  }
});

test('final order keeps ranking score order and contiguous ranks even if an enricher re-sorted by card score', () => {
  const ranked = rankScannerCandidates({
    cards: [card('LOW', 60), card('HIGH', 88), card('MID', 75)],
    market: 'KR',
    strategy: 'swing',
  }).cards;
  const shuffled = [...ranked].reverse().map((item) => ({ ...item, score: item.symbol === 'LOW' ? 99 : item.score }));
  const out = finalizeScannerCandidateOrder(shuffled);
  assert.deepEqual(out.map((item) => item.symbol), ['HIGH', 'MID', 'LOW']);
  assert.deepEqual(out.map((item) => item.candidateRanking?.rank), [1, 2, 3]);
});

function round2(value: number): number { return Math.round(value * 100) / 100; }

test('learning score adjustments shift ranking score by confidence bucket and are additive-only', () => {
  const low = { ...card('LOW', 80), confidence: 72 };
  const high = { ...card('HIGH', 80), confidence: 90 };
  const baseline = rankScannerCandidates({ cards: [low, high], market: 'futures', strategy: 'swing' });
  const adjusted = rankScannerCandidates({
    cards: [low, high],
    market: 'futures',
    strategy: 'swing',
    learningScoreAdjustments: { '70-74': -10, '85-100': 5 },
  });
  const baseLow = baseline.cards.find((item) => item.symbol === 'LOW')?.candidateRanking;
  const adjLow = adjusted.cards.find((item) => item.symbol === 'LOW')?.candidateRanking;
  const baseHigh = baseline.cards.find((item) => item.symbol === 'HIGH')?.candidateRanking;
  const adjHigh = adjusted.cards.find((item) => item.symbol === 'HIGH')?.candidateRanking;
  assert.ok(baseLow && adjLow && baseHigh && adjHigh);
  assert.equal(adjLow!.learningAdjustment, -10);
  assert.equal(adjHigh!.learningAdjustment, 5);
  assert.equal(round2(adjLow!.score), round2(Math.max(0, baseLow!.score - 10)));
  assert.equal(round2(adjHigh!.score), round2(Math.min(100, baseHigh!.score + 5)));
  assert.equal(baseLow!.learningAdjustment, undefined);
  assert.deepEqual(adjusted.cards.map((item) => item.symbol), ['HIGH', 'LOW']);
});

function withShadowContext(
  target: ScannerSignalCard,
  input: { qualityScore: number; volumeRatio: number | null; observedAt: string },
): ScannerSignalCard {
  const base = withQualityScore(target, input.qualityScore);
  return {
    ...base,
    observedAt: input.observedAt,
    signalQuality: { ...base.signalQuality!, volumeRatio: input.volumeRatio },
  };
}

test('shadow context adjustments shift ranking by timeframe/direction, KST session and volume band', () => {
  const morning = withShadowContext(card('MORNING', 80), {
    qualityScore: 50, volumeRatio: 1.5, observedAt: '2026-12-20T00:00:00.000Z', // 09:00 KST → 06-12
  });
  const afternoon = withShadowContext(card('AFTERNOON', 80), {
    qualityScore: 50, volumeRatio: 1.5, observedAt: '2026-12-20T06:00:00.000Z', // 15:00 KST → 12-18
  });
  const result = rankScannerCandidates({
    cards: [morning, afternoon],
    market: 'KR',
    strategy: 'swing',
    timeframe: '4H',
    shadowContextAdjustments: {
      timeframeDirection: { 'KR:4H:LONG': -6 },
      session: { 'KR:06-12': -4 },
      volume: { 'KR:>=1.2': -4 },
    },
  });
  const morningAdj = result.cards.find((item) => item.symbol === 'MORNING')?.candidateRanking?.learningAdjustment;
  const afternoonAdj = result.cards.find((item) => item.symbol === 'AFTERNOON')?.candidateRanking?.learningAdjustment;
  assert.equal(morningAdj, -14); // -6 시간봉+방향, -4 시간대, -4 거래량
  assert.equal(afternoonAdj, -10); // -6 시간봉+방향, -4 거래량 (시간대 보정 없음)
  assert.deepEqual(result.cards.map((item) => item.symbol), ['AFTERNOON', 'MORNING']);
});

test('shadow htf adjustment penalizes a signal against the higher-timeframe trend', () => {
  const aligned = withShadowContext(card('ALIGNED', 80), {
    qualityScore: 50, volumeRatio: 1.2, observedAt: '2026-12-20T00:00:00.000Z',
  });
  const opposed = { ...aligned, symbol: 'OPPOSED', signalQuality: { ...aligned.signalQuality!, htfScore: -0.4 } };
  const result = rankScannerCandidates({
    cards: [aligned, opposed],
    market: 'KR',
    strategy: 'swing',
    timeframe: '4H',
    shadowContextAdjustments: {
      timeframeDirection: {},
      session: {},
      volume: {},
      htfTimeframe: { 'KR:4H:<0': -6 },
      htf: {},
    },
  });
  assert.equal(result.cards.find((item) => item.symbol === 'OPPOSED')?.candidateRanking?.learningAdjustment, -6);
  assert.equal(result.cards.find((item) => item.symbol === 'ALIGNED')?.candidateRanking?.learningAdjustment, undefined);
});

function withQualityScore(target: ScannerSignalCard, qualityScore: number): ScannerSignalCard {
  return {
    ...target,
    signalQuality: {
      pass: false,
      action: 'WATCH',
      reasons: [],
      htfScore: 0,
      htfUsed: [],
      htfNote: '',
      costBps: 12,
      costComponents: [],
      minTargetPct: 0.36,
      targetPct: null,
      costMultiple: null,
      qualityScore,
      mlProbability: null,
      mlFilterActive: false,
      evaluatedAt: '2026-12-20T08:00:00.000Z',
    },
  };
}

test('shadow quality-score adjustments reorder same-score cards by band and never go negative', () => {
  const lowQuality = withQualityScore(card('LOWQ', 80), 30);
  const highQuality = withQualityScore(card('HIGHQ', 80), 70);
  const baseline = rankScannerCandidates({ cards: [lowQuality, highQuality], market: 'US', strategy: 'swing' });
  const adjusted = rankScannerCandidates({
    cards: [lowQuality, highQuality],
    market: 'US',
    strategy: 'swing',
    qualityScoreAdjustments: { '20-39': 6, '60-79': -6 },
  });
  const baseLow = baseline.cards.find((item) => item.symbol === 'LOWQ')?.candidateRanking;
  const adjLow = adjusted.cards.find((item) => item.symbol === 'LOWQ')?.candidateRanking;
  const adjHigh = adjusted.cards.find((item) => item.symbol === 'HIGHQ')?.candidateRanking;
  assert.ok(baseLow && adjLow && adjHigh);
  assert.equal(adjLow!.learningAdjustment, 6);
  assert.equal(adjHigh!.learningAdjustment, -6);
  assert.equal(round2(adjLow!.score), round2(Math.min(100, baseLow!.score + 6)));
  assert.deepEqual(adjusted.cards.map((item) => item.symbol), ['LOWQ', 'HIGHQ']);
});
