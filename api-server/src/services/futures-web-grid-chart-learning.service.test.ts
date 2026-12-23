import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  deriveWebGridChartCalibration,
  readWebGridChartCalibration,
  readWebGridChartPolicyChanges,
  syncWebGridChartPolicyLedger,
  type ChartCalibrationDimensionName,
} from './futures-web-grid-chart-learning.service';
import type { WebGridLearningRecord } from './futures-web-grid-learning.service';

function mkRec(
  i: number,
  mode: 'live' | 'paper',
  pnl: number,
  opts: { trend?: string | null; rsiZone?: 'overbought' | 'neutral' | 'oversold' | null; regime?: string | null; side?: 'long' | 'short' } = {},
): WebGridLearningRecord {
  return {
    id: `${mode}-${i}`, mode, symbol: 'BTCUSDT', side: opts.side ?? 'long', gridType: 'up', status: 'closed',
    openedAt: '2026-12-19T00:00:00.000Z', closedAt: '2026-12-19T01:00:00.000Z', holdMinutes: 60,
    leverage: 5, slotCount: 1, marginUsdt: 100, averageEntryPrice: 100, exitPrice: pnl > 0 ? 101 : 99,
    exitReason: 'ai_close', pnlUsdt: pnl, pnlPctMargin: pnl,
    signal: {
      id: `s-${i}`, source: 'pipeline:ai13', decision: 'BUY', confidence: 85, gridType: 'up', side: 'long',
      rationale: null, entryPrice: null, stopLoss: null, takeProfit: null,
    },
    market: opts.trend === undefined ? null : {
      price: 100, atrPct: 1, change24hPct: 0, btcChange24hPct: 0, ema20: 99, ema60: 98,
      rsi14: 50, macdHistogram: 0, trend: opts.trend, high52w: null, low52w: null, fearGreedIndex: null, newsCount: null,
    },
    exitAi: null,
    features: {
      lane: 'crypto_futures', kstHour: 10, ema20DistPct: 1, ema60DistPct: 2,
      rsiZone: opts.rsiZone ?? null, trend: opts.trend ?? null, atrPct: 1, change24hPct: 0,
      btcChange24hPct: 0, gridType: 'up', marketRegime: opts.regime ?? null,
    },
    updatedAt: '2026-12-19T01:00:00.000Z',
  };
}

function entryOf(calibration: ReturnType<typeof deriveWebGridChartCalibration>, dimension: ChartCalibrationDimensionName, value: string) {
  return calibration.dimensions.find((dim) => dim.dimension === dimension)?.entries.find((entry) => entry.value === value);
}

test('차트 학습: live 표본 8건 이상에서 승률 25% 미만·손실이면 PENALIZE(가중 0.5) 필터를 만든다', () => {
  const records = [
    ...Array.from({ length: 8 }, (_, i) => mkRec(i, 'live', -1, { trend: 'up', rsiZone: 'overbought', regime: 'risk_off' })),
    ...Array.from({ length: 8 }, (_, i) => mkRec(100 + i, 'live', 1, { trend: 'down', rsiZone: 'neutral', regime: 'risk_on' })),
  ];
  const calibration = deriveWebGridChartCalibration(records);
  assert.equal(calibration.liveSamples, 16);
  const up = entryOf(calibration, 'trend', 'up');
  assert.ok(up);
  assert.equal(up!.action, 'PENALIZE');
  assert.equal(up!.weight, 0.5);
  assert.equal(up!.live.count, 8);
  assert.equal(up!.live.winRatePct, 0);
  assert.ok(calibration.filters.some((filter) => filter.dimension === 'trend' && filter.value === 'up' && filter.weight === 0.5));
  assert.ok(calibration.filters.some((filter) => filter.dimension === 'rsiZone' && filter.value === 'overbought'));
  assert.ok(calibration.filters.some((filter) => filter.dimension === 'marketRegime' && filter.value === 'risk_off'));
  const down = entryOf(calibration, 'trend', 'down');
  assert.equal(down!.action, 'BOOST');
  assert.equal(down!.weight, 1.2);
  assert.ok(calibration.note.includes('가중 0.5'));
});

test('차트 학습: 표본 부족(live 8건 미만)은 중립 유지하고 paper 표본은 live 기준을 바꾸지 않는다', () => {
  const records = [
    ...Array.from({ length: 3 }, (_, i) => mkRec(i, 'live', -1, { trend: 'up' })),
    ...Array.from({ length: 25 }, (_, i) => mkRec(100 + i, 'paper', -1, { trend: 'up' })),
  ];
  const calibration = deriveWebGridChartCalibration(records);
  assert.equal(calibration.liveSamples, 3);
  assert.equal(calibration.paperSamples, 25);
  const up = entryOf(calibration, 'trend', 'up');
  assert.ok(up);
  assert.equal(up!.action, 'NEUTRAL');
  assert.equal(up!.weight, 1);
  assert.equal(up!.live.count, 3);
  assert.equal(up!.paper.count, 25);
  assert.ok(up!.reason?.includes('표본 부족'));
  assert.equal(calibration.filters.length, 0);
});

test('차트 학습: paper shadow 는 20건 미만이면 INSUFFICIENT, 20건 도달 시 판정을 남긴다', () => {
  const base = Array.from({ length: 8 }, (_, i) => mkRec(i, 'live', -1, { trend: 'up' }));
  const insufficient = deriveWebGridChartCalibration([
    ...base,
    ...Array.from({ length: 5 }, (_, i) => mkRec(100 + i, 'paper', -1, { trend: 'up' })),
  ]);
  const upInsufficient = entryOf(insufficient, 'trend', 'up');
  assert.equal(upInsufficient!.paperShadow.ready, false);
  assert.equal(upInsufficient!.paperShadow.verdict, 'INSUFFICIENT');
  assert.equal(upInsufficient!.paperShadow.samples, 5);

  const supports = deriveWebGridChartCalibration([
    ...base,
    ...Array.from({ length: 20 }, (_, i) => mkRec(100 + i, 'paper', -1, { trend: 'up' })),
  ]);
  const upSupports = entryOf(supports, 'trend', 'up');
  assert.equal(upSupports!.paperShadow.ready, true);
  assert.equal(upSupports!.paperShadow.verdict, 'SUPPORTS');

  const contradicts = deriveWebGridChartCalibration([
    ...base,
    ...Array.from({ length: 20 }, (_, i) => mkRec(100 + i, 'paper', 1, { trend: 'up' })),
  ]);
  const upContradicts = entryOf(contradicts, 'trend', 'up');
  assert.equal(upContradicts!.paperShadow.verdict, 'CONTRADICTS');
});

test('차트 정책 이력: 최초 1회 initial 을 append 하고 기준이 유지되면 기록하지 않는다', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'grid-chart-learning-'));
  try {
    const bad = Array.from({ length: 8 }, (_, i) => mkRec(i, 'live', -1, { trend: 'up' }));
    const first = syncWebGridChartPolicyLedger(bad, { dir, nowMs: Date.parse('2026-12-19T01:00:00.000Z') });
    assert.ok(first);
    assert.deepEqual(first!.changed, ['initial']);
    assert.equal(first!.weights['trend:up'], 0.5);
    const saved = readWebGridChartCalibration(dir);
    assert.ok(saved);
    assert.equal(saved!.filters.some((filter) => filter.value === 'up'), true);

    assert.equal(syncWebGridChartPolicyLedger(bad, { dir, nowMs: Date.parse('2026-12-19T02:00:00.000Z') }), null);

    const good = Array.from({ length: 8 }, (_, i) => mkRec(i, 'live', 1, { trend: 'up' }));
    const second = syncWebGridChartPolicyLedger(good, { dir, nowMs: Date.parse('2026-12-19T03:00:00.000Z') });
    assert.ok(second);
    assert.ok(second!.changed.includes('weight:trend:up'));
    assert.equal(second!.weights['trend:up'], 1.2);
    const history = readWebGridChartPolicyChanges(dir);
    assert.equal(history.length, 2);
    assert.equal(history[0]!.changed[0], 'initial');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
