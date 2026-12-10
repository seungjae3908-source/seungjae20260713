import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createBacktestsRouter, resetBacktestRouteStateForTests } from '../routes/backtests';
import type { BacktestResult } from '../services/backtest-engine.service';
import type { NormalizedCandle } from '../services/futures-market-data.service';
import {
  API_CONTRACT_VERSION,
  compareResponseContract,
  isIsoTimestamp,
  validateErrorResponse,
  validateTimestamps,
} from '../services/api-response-contract.service';

const START = Date.UTC(2026, 0, 1);
const STEP = 15 * 60_000;

function baseline(): Record<string, unknown> {
  const candidates = [
    path.resolve(process.cwd(), 'api-server/src/contracts/api-response-baselines.json'),
    path.resolve(process.cwd(), 'src/contracts/api-response-baselines.json'),
  ];
  const file = candidates.find((candidate) => {
    try { readFileSync(candidate); return true; } catch { return false; }
  });
  assert.ok(file, 'api-response-baselines.json 을 찾지 못했습니다.');
  return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
}

const candles: NormalizedCandle[] = Array.from({ length: 80 }, (_, index) => ({
  timestamp: START + index * STEP,
  open: 100,
  high: index === 60 ? 105 : 101,
  low: 99,
  close: index === 60 ? 104 : 100,
  volume: index === 60 ? 1_000 : 100,
  quoteVolume: 10_000,
  timeframe: '15m',
  symbol: 'BTCUSDT',
  market: 'crypto-futures',
  source: 'fixture',
  isClosed: true,
  isDelayed: false,
  updatedAt: new Date(START + index * STEP).toISOString(),
}));

const requestBody = {
  market: 'crypto-futures',
  symbol: 'BTCUSDT',
  timeframe: '15m',
  startTime: START,
  endTime: START + 79 * STEP,
  initialCapital: 10_000,
  strategy: 'breakout',
  side: 'both',
  parameters: { lookback: 20, volumePeriod: 20, volumeMultiplier: 1.2 },
  riskPercent: 0.5,
  leverage: 2,
  entryFeeRate: 0.0006,
  exitFeeRate: 0.0006,
  slippageRate: 0.0005,
  fundingRatePerInterval: 0,
  fundingIntervalHours: 8,
  stopLossMode: 'percent',
  stopLossValue: 1,
  takeProfitMode: 'risk_multiple',
  takeProfitValue: 2,
  maximumConcurrentPositions: 1,
  maximumTradesPerDay: 10,
  intrabarPriority: 'stop_first',
};

function stubResult(): BacktestResult {
  return {
    ok: true, mode: 'backtest-only', orderSubmitted: false,
    market: 'crypto-futures', symbol: 'BTCUSDT', timeframe: '15m', strategy: 'breakout',
    startTime: START, endTime: START + 79 * STEP, initialCapital: 10_000, finalCapital: 10_050,
    totalReturnPercent: 0.5, annualizedReturnPercent: null, totalTrades: 0, winningTrades: 0, losingTrades: 0,
    winRate: 0, averageWin: 0, averageLoss: 0, averageRMultiple: 0, expectancy: 0, profitFactor: null,
    maximumDrawdown: 0, maximumDrawdownPercent: 0, maximumConsecutiveWins: 0, maximumConsecutiveLosses: 0,
    sharpeRatio: null, sortinoRatio: null, calmarRatio: null,
    totalFees: 12, totalSlippage: 5, totalFunding: 1,
    longPerformance: { trades: 0, wins: 0, losses: 0, winRate: 0, netPnl: 0, averageRMultiple: 0, expectancy: 0, profitFactor: null },
    shortPerformance: { trades: 0, wins: 0, losses: 0, winRate: 0, netPnl: 0, averageRMultiple: 0, expectancy: 0, profitFactor: null },
    monthlyPerformance: [], regimePerformance: [], validationPerformance: [], walkForward: [],
    equityCurve: [], drawdownCurve: [], trades: [], warnings: [], calculatedAt: new Date(START + 80 * STEP).toISOString(),
  } as BacktestResult;
}

async function withServer() {
  resetBacktestRouteStateForTests();
  const app = express();
  app.use(express.json({ limit: '128kb' }));
  app.use('/api', createBacktestsRouter({
    loadCandles: async () => ({ candles, warnings: [], requestCount: 1 }),
    loadContractRules: async () => ({
      symbol: 'BTCUSDT', source: 'bitget', quantityStep: 0.001, minimumQuantity: 0.001, minimumNotional: 5,
      quantityPrecision: 3, pricePrecision: 1, priceStep: 0.1, minimumLeverage: 1, maximumLeverage: 125,
      maintenanceMarginRate: null, contractSize: null, status: 'live', updatedAt: new Date().toISOString(), warnings: [],
    }),
    execute: () => stubResult(),
    researchCodeSha: () => '',
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

test('계약 가드: 필드 제거·타입 변경·null↔0 뒤집힘을 잡아낸다', () => {
  const base = { ok: true, count: 0, note: null, nested: { a: 'x' }, rows: [{ id: 'A', value: 1 }] };
  const clean = compareResponseContract(base, { ...structuredClone(base), extra: 1 });
  assert.equal(clean.version, API_CONTRACT_VERSION);
  assert.equal(clean.ok, true);
  assert.deepEqual(clean.violations, []);
  assert.deepEqual(clean.addedFields, ['extra']);

  const removed = compareResponseContract(base, { ok: true, count: 0, note: null, nested: {}, rows: [] });
  assert.equal(removed.ok, false);
  assert.deepEqual(removed.violations.map((v) => `${v.path}:${v.rule}`), ['nested.a:FIELD_REMOVED']);

  const flipped = compareResponseContract(base, {
    ok: true, count: null, note: 0, nested: { a: 'x' }, rows: [{ id: 'A', value: 1 }],
  });
  assert.equal(flipped.ok, false);
  assert.deepEqual(flipped.violations.map((v) => `${v.path}:${v.rule}`), [
    'count:ZERO_TO_NULL',
    'note:NULL_TO_ZERO',
  ]);

  const retyped = compareResponseContract(base, {
    ok: 'true', count: 0, note: null, nested: { a: 'x' }, rows: [{ id: 'A', value: 1 }],
  });
  assert.equal(retyped.ok, false);
  assert.equal(retyped.violations[0]!.rule, 'TYPE_CHANGED');
});

test('계약 가드: 빈 배열은 실패가 아니라 경고로 남긴다(실패 vs 0건 구분)', () => {
  const base = { rows: [{ id: 'A' }] };
  const result = compareResponseContract(base, { rows: [] });
  assert.equal(result.ok, true);
  assert.equal(result.warnings.length, 1);
  assert.match(String(result.warnings[0]), /EMPTY/u);
});

test('에러 응답 형태는 { ok:false, code, message } 로 고정된다', () => {
  assert.deepEqual(validateErrorResponse({ ok: false, code: 'BACKTEST_BUSY', message: '잠시 후 다시 시도하세요.' }), []);
  const violations = validateErrorResponse({ ok: false, code: 'busy', message: '' });
  assert.deepEqual(violations.map((v) => v.path), ['code', 'message']);
  const missing = validateErrorResponse({ ok: true, code: 500, message: 42 });
  assert.deepEqual(missing.map((v) => v.path), ['ok', 'code', 'message']);
});

test('시간 표기는 타임존이 있는 ISO 8601 만 허용한다(KST/UTC 오표기 차단)', () => {
  assert.equal(isIsoTimestamp('2026-12-07T10:36:00+09:00'), true);
  assert.equal(isIsoTimestamp('2026-12-07T01:36:00Z'), true);
  assert.equal(isIsoTimestamp('2026-12-07T10:36:00'), false);
  assert.equal(isIsoTimestamp('2026-12-07 10:36'), false);
  assert.equal(isIsoTimestamp(1780000000000), false);
  const violations = validateTimestamps({ checkedAt: '2026-12-07T10:36:00', updatedAt: '2026-12-07T01:36:00Z' });
  assert.deepEqual(violations.map((v) => v.path), ['checkedAt']);
});

test('실제 /backtests/run 응답은 고정된 기준선과 계약을 유지한다', async () => {
  const { server, baseUrl } = await withServer();
  try {
    const response = await fetch(`${baseUrl}/api/backtests/run`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(requestBody),
    });
    assert.equal(response.status, 200);
    const body = await response.json() as Record<string, unknown>;
    const comparison = compareResponseContract(baseline()['backtests.run'], body);
    assert.deepEqual(comparison.violations, []);
    assert.equal(comparison.ok, true);
    // 비용 출처는 항상 응답에 남는다(추가 필드가 사라지면 위반으로 잡힌다).
    const provenance = body.costProvenance as Record<string, unknown>;
    assert.equal(typeof provenance.status, 'string');
    assert.equal(typeof body.afterTaxPnl, 'object');
    // 응답 안의 타임스탬프는 타임존을 가진 ISO 8601 이어야 한다.
    assert.deepEqual(validateTimestamps(provenance), []);
  } finally {
    server.close();
  }
});

test('계약 가드는 실제 응답에서 필드가 사라지면 실패한다(회귀 감지 증명)', async () => {
  const { server, baseUrl } = await withServer();
  try {
    const response = await fetch(`${baseUrl}/api/backtests/run`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(requestBody),
    });
    const body = await response.json() as Record<string, unknown>;
    const withoutProvenance = { ...body };
    delete withoutProvenance.costProvenance;
    const comparison = compareResponseContract(baseline()['backtests.run'], withoutProvenance);
    assert.equal(comparison.ok, false);
    assert.ok(comparison.violations.some((v) => v.path === 'costProvenance' && v.rule === 'FIELD_REMOVED'));
  } finally {
    server.close();
  }
});
