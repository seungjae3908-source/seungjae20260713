import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createBitgetWebGridExecutor,
  emergencyStopFuturesWebGrid,
  liveExecutorFromEnv,
  readWebGridStatus,
  runFuturesWebGridTick,
  setFuturesWebGridPaused,
  type WebGridMarketSnapshot,
} from './futures-web-grid-runtime.service';
import { readPositions, readTrades, writePositions, writeEngineState } from './futures-web-grid-store';
import { DEFAULT_WEB_GRID_CONFIG, openGridPosition } from './futures-web-grid-engine';

const NOW = Date.parse('2026-12-18T05:00:00.000Z');

function candles(): WebGridMarketSnapshot['candles'] {
  const rows = [];
  for (let i = 0; i < 100; i += 1) {
    const base = 100 + i * 0.05 + (i % 4 === 0 ? -0.1 : 0.05);
    rows.push({ openTimeMs: NOW - (100 - i) * 5 * 60_000, open: base, high: base + 0.2, low: base - 0.2, close: base, volume: 10 });
  }
  return rows;
}

function market(price = 100): WebGridMarketSnapshot {
  return { symbol: 'BTCUSDT', price, atrPct: 0.75, change24hPct: 0.5, candles: candles() };
}

const signal = {
  side: 'long' as const,
  atMs: NOW,
  signalId: 'pipe-1',
  source: 'pipeline:ai13',
  decision: 'BUY',
  confidence: 82,
  pipelineStatus: 'signal',
};

async function withTempDir(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(tmpdir(), 'web-grid-test-'));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('실거래 실행기는 명시 승인 전 기본 차단(fail-closed)', () => {
  assert.equal(liveExecutorFromEnv({}).executor, null);
  assert.equal(liveExecutorFromEnv({}).reason, 'LIVE_NOT_APPROVED');
  assert.equal(liveExecutorFromEnv({ BITGET_API_KEY: 'a', BITGET_SECRET_KEY: 'b', BITGET_PASSPHRASE: 'c' }).reason, 'LIVE_NOT_APPROVED');
  assert.equal(liveExecutorFromEnv({ FUTURES_WEB_GRID_LIVE: 'true', BITGET_API_KEY: 'a', BITGET_SECRET_KEY: 'b', BITGET_PASSPHRASE: 'c' }).reason, 'FUTURES_LIVE_ORDER_DISABLED');
  const live = liveExecutorFromEnv({
    FUTURES_WEB_GRID_LIVE: 'true', BITGET_FUTURES_LIVE_ORDER_ENABLED: 'true',
    BITGET_API_KEY: 'a', BITGET_SECRET_KEY: 'b', BITGET_PASSPHRASE: 'c',
  });
  assert.ok(live.executor);
  assert.equal(live.reason, null);
});

test('실거래 실행기는 레버리지 상한을 넘는 주문을 보내지 않는다', async () => {
  let called = 0;
  const executor = createBitgetWebGridExecutor({
    apiKey: 'a', apiSecret: 'b', passphrase: 'c', maxLeverage: 10,
    fetchImpl: (async () => { called += 1; return new Response('{}'); }) as typeof fetch,
  });
  const result = await executor({ symbol: 'BTCUSDT', side: 'long', action: 'open', quantity: 1, leverage: 40, reduceOnly: false });
  assert.equal(result.ok, false);
  assert.ok(String(result.error).startsWith('LEVERAGE_LIMIT'));
  assert.equal(called, 0);
});

test('틱: AI 신호로 모의 포지션만 열고 실거래 표는 건드리지 않는다', async () => {
  await withTempDir(async (dir) => {
    const result = await runFuturesWebGridTick({
      nowMs: NOW, config: { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT' },
      readMarket: async () => market(100),
      liveExecutor: null,
      liveBlockReason: 'LIVE_NOT_APPROVED',
      dataDir: dir,
      pipelineSignal: signal,
    });
    assert.equal(result.status, 'OK');
    assert.ok(result.actions.some((action) => action.startsWith('paper:open:long@100')));
    const paper = readPositions('paper', dir);
    const live = readPositions('live', dir);
    assert.equal(paper.length, 1);
    assert.equal(paper[0].status, 'open');
    assert.equal(paper[0].leverage, 40);
    // 실행기가 없으면 실거래 표는 건드리지 않는다(가상 진입 금지).
    assert.equal(live.length, 0);
    assert.ok(result.live.liveEnabled === false);
    assert.equal(result.live.liveBlockReason, 'LIVE_NOT_APPROVED');
    assert.ok(readTrades('paper', dir).length >= 1);
  });
});

test('일시정지 중에는 신규 진입을 막고 재개하면 다시 연다', async () => {
  await withTempDir(async (dir) => {
    setFuturesWebGridPaused(true, { dir, nowMs: NOW, reason: 'MANUAL_PAUSE' });
    const paused = await runFuturesWebGridTick({
      nowMs: NOW, readMarket: async () => market(100), dataDir: dir, pipelineSignal: signal,
    });
    assert.equal(readPositions('paper', dir).length, 0);
    assert.ok(paused.actions.some((action) => action.includes('entries_halted')));
    setFuturesWebGridPaused(false, { dir, nowMs: NOW });
    const resumed = await runFuturesWebGridTick({
      nowMs: NOW, readMarket: async () => market(100), dataDir: dir, pipelineSignal: signal,
    });
    assert.ok(resumed.actions.some((action) => action.startsWith('paper:open')));
    assert.equal(readPositions('paper', dir).length, 1);
  });
});

test('긴급정지: 엔진이 연 모의 포지션을 청산하고 진입을 막는다', async () => {
  await withTempDir(async (dir) => {
    const opened = openGridPosition({
      mode: 'paper', symbol: 'BTCUSDT', side: 'long', price: 100, leverage: 40,
      config: DEFAULT_WEB_GRID_CONFIG, nowMs: NOW, signalId: 's', signalAt: new Date(NOW).toISOString(),
    });
    assert.ok(opened.position);
    writePositions('paper', [opened.position!], dir);
    const stop = await emergencyStopFuturesWebGrid({
      dir, nowMs: NOW + 60_000, readMarket: async () => market(99.9),
    });
    assert.equal(stop.ok, true);
    assert.equal(stop.closed.paper, 1);
    assert.equal(stop.state.paused, true);
    assert.ok(stop.state.emergencyStoppedAt);
    assert.equal(readPositions('paper', dir).filter((row) => row.status === 'open').length, 0);
    assert.ok(readTrades('paper', dir).some((trade) => trade.reason === 'EMERGENCY_STOP'));
    const after = await runFuturesWebGridTick({
      nowMs: NOW + 120_000, readMarket: async () => market(100), dataDir: dir, pipelineSignal: { ...signal, atMs: NOW + 120_000 },
    });
    assert.equal(readPositions('paper', dir).filter((row) => row.status === 'open').length, 0);
    assert.ok(after.actions.some((action) => action.includes('EMERGENCY_STOP')));
  });
});

test('상태 조회: 일시정지·모의/실거래 요약을 정직하게 반환', async () => {
  await withTempDir(async (dir) => {
    writeEngineState({ paused: true, pausedAt: new Date(NOW).toISOString(), emergencyStoppedAt: null, emergencyReason: null }, dir);
    const status = readWebGridStatus({ price: 100, nowMs: NOW, dataDir: dir });
    assert.equal(status.engine.paused, true);
    assert.equal(status.live.enabled, false);
    assert.ok(typeof status.live.blockReason === 'string' && status.live.blockReason.length > 0);
    assert.equal(status.modes.paper.summary.openPositions, 0);
    assert.equal(status.modes.live.summary.openPositions, 0);
  });
});
