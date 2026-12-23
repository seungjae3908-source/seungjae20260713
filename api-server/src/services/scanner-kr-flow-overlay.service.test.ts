import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyKrFlowOverlay,
  applyUsVolumeFlowOverlay,
  buildKrFlowSnapshot,
  krFlowDelta,
  usVolumeFlowFromCandles,
  type KrFlowSnapshot,
} from './scanner-kr-flow-overlay.service';
import type { Candle } from '../sample/types';
import type { ScannerSignalCard } from './scanner-signal.types';

function card(overrides: Partial<ScannerSignalCard> = {}): ScannerSignalCard {
  return {
    signalId: 'sig-1',
    assetClass: 'stock',
    market: 'KR',
    exchange: 'KRX',
    symbol: '005930',
    name: '삼성전자',
    currency: 'KRW',
    assetType: 'KR_STOCK',
    listingStatus: 'LISTED',
    price: 70000,
    changePercent: 1.2,
    direction: 'LONG',
    signalState: 'DETECTED',
    score: 72,
    confidence: 70,
    dataCompleteness: 90,
    riskScore: 20,
    riskLevel: 'LOW',
    liquidity: 1_000_000_000,
    volume: 10_000_000,
    tradingValue: 700_000_000_000,
    spreadPercent: 0.1,
    volatilityPercent: 2,
    matched: [],
    notMatched: [],
    unverified: [],
    evidence: [],
    pricePlan: { entryZone: null, invalidation: null, stopLoss: null, targets: [], riskReward: null },
    dataState: 'complete',
    dataSources: [],
    observedAt: '2026-12-18T06:30:00.000Z',
    expiresAt: '2026-12-18T07:00:00.000Z',
    strongSignalEligible: false,
    warnings: [],
    ...overrides,
  };
}

function flowLine(dt: string, inst: number, foreign: number, volume = 1000): string {
  return JSON.stringify({ dt, volume, instNetDaily: inst, foreignNetDaily: foreign });
}

test('KR 수급 스냅샷은 오늘(KST)·미완성(거래량 0) 행을 버리고 최신 완료일만 쓴다', () => {
  const lines = [
    flowLine('20261210', -10, -20),
    flowLine('20261211', 10, 20),
    flowLine('20261214', 30, 40),
    flowLine('20261215', 50, 60),
    flowLine('20261216', 70, 80),
    flowLine('20261217', 90, 100),
    flowLine('20261218', 110, 120),
    flowLine('20261218', 0, 0, 0), // 같은 날 미완성 행이 뒤에 와도 무시
    flowLine('20261221', 5, 5), // 오늘(KST) — 미래/미확정이므로 제외 (2026-12-21 09:00 KST 기준)
  ];
  const snapshot = buildKrFlowSnapshot('005930', lines, Date.parse('2026-12-21T00:00:00.000Z'));
  assert.ok(snapshot);
  assert.equal(snapshot.asOf, '20261218');
  assert.equal(snapshot.instNetDaily, 110);
  assert.equal(snapshot.foreignNetDaily, 120);
  assert.ok(snapshot.foreignZ20 != null && snapshot.foreignZ20 > 0);
  assert.equal(snapshot.foreignStreak, 6);
});

test('KR 수급 보정: 동반 순매수는 점수를 올리고 동반 순매도는 내린다', () => {
  const base: KrFlowSnapshot = {
    symbol: '005930', asOf: '20261218', instNetDaily: 120_000, foreignNetDaily: 340_000,
    instZ20: 1.4, foreignZ20: 1.8, instStreak: 3, foreignStreak: 4,
  };
  const buyDelta = krFlowDelta(base);
  assert.ok(buyDelta.delta > 0);
  assert.equal(buyDelta.status, 'matched');
  assert.ok(buyDelta.reasons.some((line) => line.includes('동반 순매수')));

  const upgraded = applyKrFlowOverlay({ card: card(), snapshot: base, nowMs: Date.parse('2026-12-18T06:30:00.000Z') });
  assert.equal(upgraded.score, 72 + buyDelta.delta);
  assert.ok(upgraded.matched.includes('수급(기관·외국인)'));
  assert.ok(upgraded.evidence.some((item) => item.key === 'flow' && item.source === 'kiwoom-ka10045'));

  const selling: KrFlowSnapshot = {
    symbol: '005930', asOf: '20261218', instNetDaily: -120_000, foreignNetDaily: -340_000,
    instZ20: -1.4, foreignZ20: -1.8, instStreak: -3, foreignStreak: -4,
  };
  const sellDelta = krFlowDelta(selling);
  assert.ok(sellDelta.delta < 0);
  assert.equal(sellDelta.status, 'not_matched');
  const penalized = applyKrFlowOverlay({ card: card(), snapshot: selling, nowMs: Date.parse('2026-12-18T06:30:00.000Z') });
  assert.equal(penalized.score, 72 + sellDelta.delta);
  assert.ok(penalized.notMatched.includes('수급(기관·외국인)'));
});

test('KR 수급 데이터가 없으면 점수를 바꾸지 않고 unverified 근거만 남긴다', () => {
  const result = applyKrFlowOverlay({ card: card(), snapshot: null, nowMs: Date.parse('2026-12-18T06:30:00.000Z') });
  assert.equal(result.score, 72);
  const evidence = result.evidence.find((item) => item.key === 'flow');
  assert.equal(evidence?.status, 'unverified');
  assert.ok(result.unverified.includes('수급(기관·외국인)'));
});

function candle(open: number, close: number, volume: number): Candle {
  return { time: '2026-12-18T00:00:00.000Z', open, high: Math.max(open, close), low: Math.min(open, close), close, volume };
}

test('US 거래량 방향 프록시: 상승봉 거래량 우위는 가점, 하락봉 우위는 감점, 봉 부족은 미확인', () => {
  const upCandles = [...Array.from({ length: 20 }, () => candle(100, 101, 100)), candle(100, 100, 1)];
  const up = usVolumeFlowFromCandles(upCandles);
  assert.ok(up);
  assert.equal(up.ratio, 1);
  const upCard = applyUsVolumeFlowOverlay({ card: card({ market: 'US' }), candles: upCandles, nowMs: Date.now() });
  assert.equal(upCard.score, 76);
  assert.ok(upCard.evidence.some((item) => item.key === 'volume-flow' && item.status === 'matched'));

  const downCandles = [...Array.from({ length: 20 }, () => candle(101, 100, 100)), candle(100, 100, 1)];
  const downCard = applyUsVolumeFlowOverlay({ card: card({ market: 'US' }), candles: downCandles, nowMs: Date.now() });
  assert.equal(downCard.score, 68);
  assert.ok(downCard.notMatched.includes('수급(거래량 방향)'));

  const shortCard = applyUsVolumeFlowOverlay({ card: card({ market: 'US' }), candles: upCandles.slice(0, 5), nowMs: Date.now() });
  assert.equal(shortCard.score, 72);
  assert.equal(shortCard.evidence.find((item) => item.key === 'volume-flow')?.status, 'unverified');
});
