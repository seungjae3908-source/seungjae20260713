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
  webGridConfigWithStoredCapital,
  type WebGridMarketSnapshot,
} from './futures-web-grid-runtime.service';
import { readPositions, readTrades, writePositions, writeEngineConfig, writeEngineState } from './futures-web-grid-store';
import { DEFAULT_WEB_GRID_CONFIG, openGridPosition } from './futures-web-grid-engine';
import { formatWebGridPaperTradeMessage, resolveWebGridTelegramChatId, sendWebGridPaperTradeTelegram } from './futures-web-grid-telegram.service';
import type { WebGridTickEvent } from './futures-web-grid-runtime.service';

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

test('정책 변경: 실거래 50배 허용, 51배 거부·주문 전 레버리지 설정 호출', async () => {
  const calls: Array<{ url: string; body: string }> = [];
  const executor = createBitgetWebGridExecutor({
    apiKey: 'a', apiSecret: 'b', passphrase: 'c', maxLeverage: 50,
    fetchImpl: (async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), body: String(init?.body ?? '') });
      if (String(url).includes('set-leverage')) return new Response(JSON.stringify({ code: '00000' }), { status: 200 });
      return new Response(JSON.stringify({ code: '00000', data: { orderId: 'ord-1' } }), { status: 200 });
    }) as typeof fetch,
  });
  const tooHigh = await executor({ symbol: 'BTCUSDT', side: 'long', action: 'open', quantity: 1, leverage: 51, reduceOnly: false });
  assert.equal(tooHigh.ok, false);
  assert.ok(String(tooHigh.error).startsWith('LEVERAGE_LIMIT'));
  assert.equal(calls.length, 0);

  const ok = await executor({ symbol: 'BTCUSDT', side: 'long', action: 'open', quantity: 1, leverage: 50, reduceOnly: false });
  assert.equal(ok.ok, true);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].url.includes('set-leverage'));
  assert.ok(calls[0].body.includes('"leverage":"50"'));
  assert.ok(calls[1].url.includes('place-order'));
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
    assert.equal(paper[0].leverage, 10);
    assert.equal(result.events.length, 1);
    assert.equal(result.events[0].mode, 'paper');
    assert.equal(result.events[0].action, 'open');
    assert.equal(result.events[0].side, 'long');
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
      mode: 'paper', symbol: 'BTCUSDT', side: 'long', price: 100, leverage: 10,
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

test('모의매매 텔레그램: 지정 방(-1004426070567)으로 진입 결과를 보낸다', async () => {
  assert.equal(resolveWebGridTelegramChatId({}), '-1004426070567');
  const event: WebGridTickEvent = {
    mode: 'paper', action: 'open', symbol: 'BTCUSDT', side: 'short', price: 44765.7,
    quantity: 0.00258, marginUsdt: 23.08, leverage: 50, slot: 1,
    reason: 'pipeline:ai13 (SELL 70%)', pnlUsdt: null,
  };
  const text = formatWebGridPaperTradeMessage(event, '2026-12-18T06:00:00.000Z');
  assert.ok(text.includes('모의매매'));
  assert.ok(text.includes('실주문 없음'));
  assert.ok(text.includes('BTCUSDT'));
  assert.ok(text.includes('50배'));
  const sentBodies: Array<Record<string, unknown>> = [];
  const result = await sendWebGridPaperTradeTelegram([event], {
    env: { TELEGRAM_BOT_TOKEN: 'test-token' },
    atIso: '2026-12-18T06:00:00.000Z',
    fetchImpl: (async (_url: string, init?: RequestInit) => {
      sentBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(result.ok, true);
  assert.equal(result.sent, 1);
  assert.equal(sentBodies.length, 1);
  assert.equal(sentBodies[0].chat_id, '-1004426070567');
  assert.ok(String(sentBodies[0].text).includes('모의매매'));

  const liveOnly = await sendWebGridPaperTradeTelegram([{ ...event, mode: 'live' }], { env: { TELEGRAM_BOT_TOKEN: 'test-token' } });
  assert.equal(liveOnly.sent, 0);
  assert.equal(liveOnly.skipped, 'NO_EVENTS');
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

test('AI 기반: AI ADD 승인 없이는 추가칸을 넣지 않고, ADD 승인일 때만 추가한다', async () => {
  await withTempDir(async (dir) => {
    await runFuturesWebGridTick({ nowMs: NOW, config: { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT' }, readMarket: async () => market(100), dataDir: dir, pipelineSignal: signal });
    const later = NOW + 61 * 60_000;
    // AI 판단 없음 → 추가칸 금지
    const noAi = await runFuturesWebGridTick({ nowMs: later, config: { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT' }, readMarket: async () => market(99.9), dataDir: dir });
    assert.ok(!noAi.actions.some((a) => a.includes(':add:')));
    assert.equal(readPositions('paper', dir)[0].entries.length, 1);
    // HOLD → 추가칸 금지
    const hold = await runFuturesWebGridTick({ nowMs: later, config: { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT' }, readMarket: async () => market(99.9), dataDir: dir,
      aiManage: { side: 'long', action: 'HOLD', confidence: 90, reason: '대기', atMs: later, source: 'test' } });
    assert.ok(!hold.actions.some((a) => a.includes(':add:')));
    // ADD 확신도 80 → 추가칸
    const add = await runFuturesWebGridTick({ nowMs: later, config: { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT' }, readMarket: async () => market(99.9), dataDir: dir,
      aiManage: { side: 'long', action: 'ADD', confidence: 80, reason: '추세 유지', atMs: later, source: 'test' } });
    assert.ok(add.actions.some((a) => a.includes(':add:2/4')));
    assert.equal(readPositions('paper', dir)[0].entries.length, 2);
    assert.ok(readTrades('paper', dir).some((t) => t.action === 'add' && String(t.reason).startsWith('AI_GRID_ADD')));
  });
});

test('AI 기반: AI CLOSE(확신도 70+) 또는 반대 방향이면 조기 청산한다', async () => {
  await withTempDir(async (dir) => {
    await runFuturesWebGridTick({ nowMs: NOW, config: { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT' }, readMarket: async () => market(100), dataDir: dir, pipelineSignal: signal });
    const later = NOW + 60_000;
    const res = await runFuturesWebGridTick({ nowMs: later, config: { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT' }, readMarket: async () => market(100), dataDir: dir,
      aiManage: { side: 'long', action: 'CLOSE', confidence: 82, reason: '추세 훼손', atMs: later, source: 'test' } });
    assert.ok(res.actions.some((a) => a.includes('close:ai_close')));
    assert.equal(readPositions('paper', dir)[0].status, 'closed');
    assert.ok(readTrades('paper', dir).some((t) => t.action === 'close' && t.reason === 'ai_close'));
  });
});

test('변동성 필터: ATR%가 0.5 미만이면 신규 진입을 보류한다', async () => {
  await withTempDir(async (dir) => {
    const res = await runFuturesWebGridTick({
      nowMs: NOW, config: { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT' },
      readMarket: async () => ({ ...market(100), atrPct: 0.2 }),
      dataDir: dir, pipelineSignal: signal,
    });
    assert.equal(readPositions('paper', dir).length, 0);
    assert.ok(res.actions.some((a) => a.includes('paper:entry_blocked:ATR_BELOW_MIN')));
  });
});

test('AI 기반: 규칙 지표만으로는 신규 진입하지 않는다(AI 신호 필수)', async () => {
  await withTempDir(async (dir) => {
    const res = await runFuturesWebGridTick({ nowMs: NOW, config: { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT' }, readMarket: async () => market(100), dataDir: dir });
    assert.equal(readPositions('paper', dir).length, 0);
    assert.ok(!res.actions.some((a) => a.includes(':open:')));
  });
});


test('환경설정 금액 연동: engine_config.capitalUsdt 가 있으면 엔진 운용자본을 덮어쓴다', async () => {
  await withTempDir(async (dir) => {
    writeEngineConfig({
      capitalKrw: 150_000, capitalUsdt: 105, fxRate: 1428.5, fxSource: 'UPBIT:KRW-USDT',
      updatedAt: new Date(NOW).toISOString(),
    }, dir);
    const config = webGridConfigWithStoredCapital({ FUTURES_WEB_GRID_CAPITAL_USDT: '100' } as NodeJS.ProcessEnv, dir);
    assert.equal(config.capitalUsdt, 105);
    assert.equal(readWebGridStatus({ dataDir: dir, nowMs: NOW, price: 100 }).config.capitalUsdt, 105);
    // 환율을 못 읽어 capitalUsdt 가 비면 env 기본값으로 폴백한다(0 으로 지어내지 않음).
    writeEngineConfig({ capitalKrw: 150_000, capitalUsdt: null, fxRate: null, fxSource: null, updatedAt: new Date(NOW).toISOString() }, dir);
    const fallback = webGridConfigWithStoredCapital({ FUTURES_WEB_GRID_CAPITAL_USDT: '100' } as NodeJS.ProcessEnv, dir);
    assert.equal(fallback.capitalUsdt, 100);
  });
});
