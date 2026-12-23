import assert from 'node:assert/strict';
import test from 'node:test';
import { writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createBitgetWebGridExecutor,
  emergencyStopFuturesWebGrid,
  liveExecutorFromEnv,
  readBitgetWebGridContractRule,
  readBitgetWebGridTickers,
  orderflowFromWebGridTicker,
  bollingerFromCloses,
  indicatorsFromCandles,
  webGridRuleSignal,
  emaTrendFromClosedCandles,
  htfTrendBlockReason,
  webGridSwingSignalFromCandles,
  swingEntryLevels,
  readBitgetWebGridSwingSignal,
  type WebGridCandle,
  readWebGridStatus,
  runFuturesWebGridMultiTick,
  runFuturesWebGridTick,
  confirmWebGridAiClose,
  effectiveEntryMinConfidence,
  entryQualityBlock,
  paperShortValidationBlock,
  shortEntryAllowed,
  shortEntryConfig,
  shortExitPrices,
  summarizeWebGridPerformance,
  withHardTimeout,
  webGridRsiZone,
  webGridEntryFeatureBlockReason,
  setFuturesWebGridPaused,
  webGridConfigWithStoredCapital,
  type WebGridMarketSnapshot,
} from './futures-web-grid-runtime.service';
import { readPositions, readTrades, writePositions, writeEngineConfig, writeEngineState } from './futures-web-grid-store';
import { DEFAULT_WEB_GRID_CONFIG, evaluateExit, exitPrices, openGridPosition, slotMargins } from './futures-web-grid-engine';
import { formatWebGridPaperTradeMessage, notifyWebGridTradesWithBacklog, readWebGridTelegramPending, resolveWebGridPaperTelegramChatId, resolveWebGridTelegramChatId, sendWebGridPaperTradeTelegram, writeWebGridTelegramPending } from './futures-web-grid-telegram.service';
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
  // 계정 포지션 모드 조회(GET) → set-leverage(양방향이면 holdSide 포함) → place-order
  assert.equal(calls.length, 3);
  assert.ok(calls[0].url.includes('/account/account'));
  assert.ok(calls[1].url.includes('set-leverage'));
  assert.ok(calls[1].body.includes('"leverage":"50"'));
  assert.ok(calls[2].url.includes('place-order'));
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
    assert.equal(paper[0].leverage, 5);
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
      mode: 'paper', symbol: 'BTCUSDT', side: 'long', price: 100, leverage: 5,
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

test('거미줄 텔레그램: 모의매매는 모의매매 방(-1004426070567), 실거래는 자동매매 방(-1004468062565)으로 보낸다', async () => {
  assert.equal(resolveWebGridTelegramChatId({}), '-1004468062565');
  assert.equal(resolveWebGridTelegramChatId({ TELEGRAM_AUTO_TRADING_CHAT_ID: '-1004468062565', TELEGRAM_FUTURES_WEB_GRID_CHAT_ID: '-1004426070567' }), '-1004468062565');
  // 모의매매 방은 자동매매 방과 분리 — 설정이 없어도 지정 모의매매 방으로 간다.
  assert.equal(resolveWebGridPaperTelegramChatId({}), '-1004426070567');
  assert.equal(resolveWebGridPaperTelegramChatId({ TELEGRAM_AUTO_TRADING_CHAT_ID: '-1004468062565', TELEGRAM_FUTURES_WEB_GRID_CHAT_ID: '-1004426070567' }), '-1004426070567');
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

  const liveBodies: Array<Record<string, unknown>> = [];
  const liveOnly = await sendWebGridPaperTradeTelegram([{ ...event, mode: 'live' }], {
    env: { TELEGRAM_BOT_TOKEN: 'test-token', TELEGRAM_AUTO_TRADING_CHAT_ID: '-1004468062565', TELEGRAM_FUTURES_WEB_GRID_CHAT_ID: '-1004426070567' },
    atIso: '2026-12-18T06:00:00.000Z',
    fetchImpl: (async (_url: string, init?: RequestInit) => {
      liveBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 2 } }), { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(liveOnly.sent, 1);
  assert.equal(liveOnly.skipped, null);
  assert.equal(liveBodies.length, 1);
  assert.equal(liveBodies[0].chat_id, '-1004468062565');
  assert.ok(String(liveBodies[0].text).includes('실거래'));
  // 같은 env에서 모의·실거래가 섞여도 각자 방으로 간다.
  const mixedBodies: Array<Record<string, unknown>> = [];
  const mixed = await sendWebGridPaperTradeTelegram([event, { ...event, mode: 'live' }], {
    env: { TELEGRAM_BOT_TOKEN: 'test-token', TELEGRAM_AUTO_TRADING_CHAT_ID: '-1004468062565', TELEGRAM_FUTURES_WEB_GRID_CHAT_ID: '-1004426070567' },
    atIso: '2026-12-18T06:00:00.000Z',
    fetchImpl: (async (_url: string, init?: RequestInit) => {
      mixedBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 3 } }), { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(mixed.sent, 2);
  assert.deepEqual(mixedBodies.map((body) => body.chat_id), ['-1004426070567', '-1004468062565']);
  const none = await sendWebGridPaperTradeTelegram([], { env: { TELEGRAM_BOT_TOKEN: 'test-token' } });
  assert.equal(none.skipped, 'NO_EVENTS');
});

test('거미줄 텔레그램: 일시 네트워크 실패(fetch failed)는 재시도해 전달하고, 끝내 실패하면 횟수를 남긴다', async () => {
  const event: WebGridTickEvent = {
    mode: 'paper', action: 'close', symbol: 'AVAXUSDT', side: 'long', price: 24.1,
    quantity: 0.5, marginUsdt: 12, leverage: 5, slot: 1,
    reason: 'stop_loss', pnlUsdt: -39.32,
  };
  // 1회 fetch failed → 재시도 성공
  let attempts = 0;
  const retried = await sendWebGridPaperTradeTelegram([event], {
    env: { TELEGRAM_BOT_TOKEN: 'test-token' },
    retryDelaysMs: [0, 0],
    fetchImpl: (async () => {
      attempts += 1;
      if (attempts === 1) throw new TypeError('fetch failed');
      return new Response(JSON.stringify({ ok: true, result: { message_id: 4 } }), { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(attempts, 2);
  assert.equal(retried.ok, true);
  assert.equal(retried.sent, 1);
  assert.equal(retried.failed, 0);

  // 3회 모두 실패 → failed 1, 마지막 오류 보존
  let hardAttempts = 0;
  const exhausted = await sendWebGridPaperTradeTelegram([event], {
    env: { TELEGRAM_BOT_TOKEN: 'test-token' },
    retryDelaysMs: [0, 0],
    fetchImpl: (async () => { hardAttempts += 1; throw new TypeError('fetch failed'); }) as typeof fetch,
  });
  assert.equal(hardAttempts, 3);
  assert.equal(exhausted.ok, false);
  assert.equal(exhausted.sent, 0);
  assert.equal(exhausted.failed, 1);
  assert.equal(exhausted.error, 'fetch failed');

  // 400(영구 오류)은 재시도하지 않는다
  let badRequests = 0;
  const permanent = await sendWebGridPaperTradeTelegram([event], {
    env: { TELEGRAM_BOT_TOKEN: 'test-token' },
    retryDelaysMs: [0, 0],
    fetchImpl: (async () => { badRequests += 1; return new Response(JSON.stringify({ ok: false, description: 'Bad Request: chat not found' }), { status: 400 }); }) as typeof fetch,
  });
  assert.equal(badRequests, 1);
  assert.equal(permanent.ok, false);
  assert.equal(permanent.error, 'Bad Request: chat not found');
});

test('거미줄 텔레그램 큐: 실패한 알림은 원래 시각 그대로 보관했다가 다음 틱에 재전송한다', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'fwg-tg-queue-'));
  try {
    const pendingPath = path.join(dir, 'telegram_pending.json');
    const event: WebGridTickEvent = {
      mode: 'paper', action: 'close', symbol: 'AVAXUSDT', side: 'long', price: 5.729,
      quantity: 121.8, marginUsdt: 147.276, leverage: 5, slot: 1, reason: 'stop_loss', pnlUsdt: -39.32,
    };
    const env = { TELEGRAM_BOT_TOKEN: 'test-token' };
    // 1차: 텔레그램 완전 장애 → 3회 재시도 후 큐에 보관(원래 발생 시각 보존)
    const failed = await notifyWebGridTradesWithBacklog([event], {
      env, atIso: '2026-12-21T23:37:51.199Z', pendingPath, retryDelaysMs: [0, 0],
      fetchImpl: (async () => { throw new TypeError('fetch failed'); }) as typeof fetch,
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.sent, 0);
    assert.equal(failed.failed, 1);
    assert.equal(failed.pending, 1);
    const stored = readWebGridTelegramPending(pendingPath);
    assert.equal(stored.length, 1);
    assert.equal(stored[0].atIso, '2026-12-21T23:37:51.199Z');
    assert.equal(stored[0].attempts, 1);
    assert.equal(stored[0].event.symbol, 'AVAXUSDT');

    // 2차: 새 이벤트 없이 다음 틱 → 큐의 알림을 원래 시각으로 전송하고 큐를 비운다
    const bodies: Array<Record<string, unknown>> = [];
    const flushed = await notifyWebGridTradesWithBacklog([], {
      env, atIso: '2026-12-22T00:00:00.000Z', pendingPath, retryDelaysMs: [0, 0],
      fetchImpl: (async (_url: string, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true, result: { message_id: 9 } }), { status: 200 });
      }) as typeof fetch,
    });
    assert.equal(flushed.ok, true);
    assert.equal(flushed.sent, 1);
    assert.equal(flushed.pending, 0);
    assert.equal(flushed.flushedFromBacklog, 1);
    assert.equal(bodies.length, 1);
    assert.ok(String(bodies[0].text).includes('08:37'), '원래 발생 시각(KST 08:37)으로 발송');
    assert.ok(String(bodies[0].text).includes('-39.32'));
    assert.equal(readWebGridTelegramPending(pendingPath).length, 0);
    // 보관 큐가 없고 새 이벤트도 없으면 전송을 시도하지 않는다.
    const idle = await notifyWebGridTradesWithBacklog([], { env, pendingPath });
    assert.equal(idle.sent, 0);
    assert.equal(idle.pending, 0);
    // 큐 파일 쓰기/읽기 왕복
    assert.equal(writeWebGridTelegramPending(pendingPath, [{ event, atIso: event.mode === 'paper' ? '2026-12-21T23:37:51.199Z' : '', attempts: 2, firstFailedAt: '2026-12-21T23:37:52.000Z' }]), true);
    assert.equal(readWebGridTelegramPending(pendingPath)[0].attempts, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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

test('실행 규칙 전용: AI ADD 판단이 와도 추가칸을 넣지 않는다', async () => {
  await withTempDir(async (dir) => {
    await runFuturesWebGridTick({ nowMs: NOW, config: { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT' }, readMarket: async () => market(100), dataDir: dir, pipelineSignal: signal });
    const later = NOW + 61 * 60_000;
    const add = await runFuturesWebGridTick({ nowMs: later, config: { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT' }, readMarket: async () => market(99.9), dataDir: dir,
      aiManage: { side: 'long', action: 'ADD', confidence: 95, reason: '추세 유지', atMs: later, source: 'test' } });
    assert.ok(!add.actions.some((a) => a.includes(':add:')));
    assert.equal(readPositions('paper', dir)[0].entries.length, 1);
    assert.ok(!readTrades('paper', dir).some((t) => t.action === 'add'));
  });
});

test('실행 규칙 전용: AI CLOSE 판단이 와도 조기 청산하지 않는다', async () => {
  await withTempDir(async (dir) => {
    await runFuturesWebGridTick({ nowMs: NOW, config: { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT' }, readMarket: async () => market(100), dataDir: dir, pipelineSignal: signal });
    const later = NOW + 6 * 60_000;
    const res = await runFuturesWebGridTick({ nowMs: later, config: { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT' }, readMarket: async () => market(100), dataDir: dir,
      aiManage: { side: 'long', action: 'CLOSE', confidence: 99, reason: '추세 훼손', atMs: later, source: 'test' } });
    assert.ok(!res.actions.some((a) => a.includes(':close:')));
    assert.equal(readPositions('paper', dir)[0].status, 'open');
  });
});

test('실행 규칙 전용: AI 판단(옛 CLOSE·HOLD·CLOSE)은 청산 사유가 아니다', async () => {
  await withTempDir(async (dir) => {
    const config = { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT' };
    await runFuturesWebGridTick({ nowMs: NOW, config, readMarket: async () => market(100), dataDir: dir, pipelineSignal: signal });
    for (const [atMs, side, action] of [[NOW - 60_000, 'long', 'CLOSE'], [NOW + 7 * 60_000, 'short', 'HOLD'], [NOW + 8 * 60_000, 'long', 'CLOSE']] as const) {
      const res = await runFuturesWebGridTick({ nowMs: atMs > NOW ? atMs : NOW + 6 * 60_000, config, readMarket: async () => market(100), dataDir: dir,
        aiManage: { side, action, confidence: 99, reason: 'test', atMs, source: 'test' } });
      assert.ok(!res.actions.some((a) => a.includes(':close:')));
    }
    assert.equal(readPositions('paper', dir)[0].status, 'open');
  });
});

test('청산 후 30분 재진입 쿨다운: 같은 종목은 30분 동안 다시 진입하지 않는다', async () => {
  await withTempDir(async (dir) => {
    const config = { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT' };
    await runFuturesWebGridTick({ nowMs: NOW, config, readMarket: async () => market(100), dataDir: dir, pipelineSignal: signal });
    const closeAt = NOW + (DEFAULT_WEB_GRID_CONFIG.maxHoldMinutes + 1) * 60_000;
    const closed = await runFuturesWebGridTick({ nowMs: closeAt, config, readMarket: async () => market(100), dataDir: dir });
    assert.ok(closed.actions.some((a) => a.includes(':close:')), closed.actions.join(','));
    const cooldowns = new Map<string, number>([['BTCUSDT', closeAt]]);
    const retry = await runFuturesWebGridTick({
      nowMs: closeAt + 60_000, config, readMarket: async () => market(100), dataDir: dir,
      pipelineSignal: { ...signal, atMs: closeAt + 60_000 }, symbolCooldowns: cooldowns,
    });
    assert.ok(retry.actions.some((a) => a.includes('entry_blocked:BTCUSDT:REENTRY_COOLDOWN_30M')));
    assert.equal(readPositions('paper', dir).filter((row) => row.status === 'open').length, 0);
    const allowed = await runFuturesWebGridTick({
      nowMs: closeAt + 31 * 60_000, config, readMarket: async () => market(100), dataDir: dir,
      pipelineSignal: { ...signal, atMs: closeAt + 31 * 60_000 }, symbolCooldowns: cooldowns,
    });
    assert.ok(allowed.actions.some((a) => a.includes('paper:open')));
  });
});

test('학습 기준(aiPolicy): 확신도 기준이 높으면 그 미만의 AI CLOSE는 청산하지 않는다', async () => {
  await withTempDir(async (dir) => {
    const config = { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT' };
    await runFuturesWebGridTick({ nowMs: NOW, config, readMarket: async () => market(100), dataDir: dir, pipelineSignal: signal });
    const later = NOW + 10 * 60_000;
    const res = await runFuturesWebGridTick({ nowMs: later, config, readMarket: async () => market(100), dataDir: dir,
      aiManage: { side: 'long', action: 'CLOSE', confidence: 80, reason: '추세 훼손', atMs: later, source: 'test' },
      aiPolicy: { minCloseConfidence: 85, minHoldMinutes: 15, samples: 10, winRatePct: 20, avgPnlUsdt: -1.2, note: 'test' } });
    assert.ok(!res.actions.some((a) => a.includes(':close:')));
  });
});

test('변동성 필터: ATR%가 0.5 미만이면 신규 진입을 보류한다', async () => {
  await withTempDir(async (dir) => {
    const res = await runFuturesWebGridTick({
      nowMs: NOW, config: { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT', entryAtrMinPct: 0.5 },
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

test('양방향(hedge_mode) 계정: open/close 주문에 tradeSide 를 붙인다', async () => {
  const placed: Array<Record<string, unknown>> = [];
  const executor = createBitgetWebGridExecutor({
    apiKey: 'a', apiSecret: 'b', passphrase: 'c',
    fetchImpl: (async (url: string, init?: RequestInit) => {
      if (String(url).includes('/account/account')) {
        return new Response(JSON.stringify({ code: '00000', data: { posMode: 'hedge_mode' } }), { status: 200 });
      }
      if (String(url).includes('set-leverage')) return new Response(JSON.stringify({ code: '00000' }), { status: 200 });
      placed.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(JSON.stringify({ code: '00000', data: { orderId: 'ord-1' } }), { status: 200 });
    }) as typeof fetch,
  });
  const opened = await executor({ symbol: 'ETHUSDT', side: 'long', action: 'open', quantity: 0.08, leverage: 5, reduceOnly: false });
  assert.equal(opened.ok, true);
  assert.equal(placed[0].tradeSide, 'open');
  assert.equal(placed[0].side, 'buy');
  assert.equal(placed[0].size, '0.08');
  const closed = await executor({ symbol: 'ETHUSDT', side: 'long', action: 'close', quantity: 0.08, leverage: 5, reduceOnly: true });
  assert.equal(closed.ok, true);
  assert.equal(placed[1].tradeSide, 'close');
  // hedge_mode 에서 롱 청산은 side=buy + tradeSide=close (실계좌 확인).
  assert.equal(placed[1].side, 'buy');
});

test('수동 보유 보호: 거래소에 기존 포지션이 있으면 그리드 실거래 진입을 막는다', async () => {
  await withTempDir(async (dir) => {
    const liveOrders: unknown[] = [];
    const liveExecutor = async (order: unknown) => { liveOrders.push(order); return { ok: true, orderId: 'x' }; };
    const res = await runFuturesWebGridTick({
      nowMs: NOW, config: { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT' },
      readMarket: async () => market(100), liveExecutor, dataDir: dir,
      pipelineSignal: { ...signal, gridType: 'up' },
      livePositionCheck: async () => 3,
    });
    assert.ok(res.actions.some((a) => a.startsWith('live:open_blocked:EXCHANGE_POSITION_EXISTS')));
    assert.equal(liveOrders.length, 0);
    assert.ok(res.actions.some((a) => a.startsWith('paper:open:long@100')));
    assert.equal(readPositions('live', dir).length, 0);
  });
});

test('그리드 유형 신호: 상승형/횡보형/하락형이 포지션과 체결 기록에 남는다', async () => {
  await withTempDir(async (dir) => {
    const res = await runFuturesWebGridTick({
      nowMs: NOW, config: { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT' },
      readMarket: async () => market(100), dataDir: dir,
      pipelineSignal: { ...signal, side: 'long', decision: 'HOLD', gridType: 'sideways' },
    });
    const paper = readPositions('paper', dir);
    assert.equal(paper.length, 1);
    assert.equal(paper[0].gridType, 'sideways');
    assert.equal(paper[0].side, 'long');
    assert.equal(res.events[0].gridType, 'sideways');
    assert.ok(readTrades('paper', dir).some((t) => t.gridType === 'sideways'));
  });
});

test('환경설정 배율 연동: engine_config.leverage(5배)가 엔진 레버리지를 정한다', async () => {
  await withTempDir(async (dir) => {
    writeEngineConfig({
      capitalKrw: 816_600, capitalUsdt: 600, fxRate: 1361, fxSource: 'UPBIT:KRW-USDT',
      updatedAt: new Date(NOW).toISOString(), leverage: 5,
    }, dir);
    const config = webGridConfigWithStoredCapital({ FUTURES_WEB_GRID_LEVERAGE: '10' } as NodeJS.ProcessEnv, dir);
    assert.equal(config.capitalUsdt, 600);
    assert.equal(config.leverageMin, 5);
    assert.equal(config.leverageMax, 5);
  });
});


test('학습 기준(entryPolicy): paper 탐색 하한은 80 이고, 규칙 폴백은 정책이 막지 않으면 허용된다', async () => {
  await withTempDir(async (dir) => {
    const config = { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT' };
    const policy = { minEntryConfidence: 80, samples: 12, lowBucketWinRatePct: 10, lowBucketPnlUsdt: -20, note: 'test' };
    // 2026-12-22: paper 는 탐색 하한 80(가상 자금) — 80 미만 차단, 80 이상 paper 진입 허용(live 기준은 학습값 유지).
    const blocked = await runFuturesWebGridTick({
      nowMs: NOW, config, readMarket: async () => market(100), dataDir: dir,
      pipelineSignal: { ...signal, confidence: 65 }, entryPolicy: policy,
    });
    assert.ok(blocked.actions.some((a) => a.includes('entry_blocked:BTCUSDT:CONFIDENCE_BELOW_80')));
    assert.equal(readPositions('paper', dir).length, 0);
    const blockedLow = await runFuturesWebGridTick({
      nowMs: NOW, config, readMarket: async () => market(100), dataDir: dir,
      pipelineSignal: { ...signal, confidence: 75 }, entryPolicy: policy,
    });
    assert.ok(blockedLow.actions.some((a) => a.includes('entry_blocked:BTCUSDT:CONFIDENCE_BELOW_80')));
    const allowed = await runFuturesWebGridTick({
      nowMs: NOW, config, readMarket: async () => market(100), dataDir: dir,
      pipelineSignal: { ...signal, confidence: 80 }, entryPolicy: policy,
    });
    assert.ok(allowed.actions.some((a) => a.includes('paper:open')));
  });
  await withTempDir(async (dir) => {
    const config = { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT' };
    const policy = { minEntryConfidence: 80, samples: 12, lowBucketWinRatePct: 10, lowBucketPnlUsdt: -20, note: 'test' };
    const fallbackAllowed = await runFuturesWebGridTick({
      nowMs: NOW, config, readMarket: async () => market(100), dataDir: dir,
      pipelineSignal: { ...signal, confidence: 82, source: 'pipeline:rule_fallback' }, entryPolicy: policy,
    });
    assert.ok(fallbackAllowed.actions.some((a) => a.includes('paper:open')));
  });
});

test('실행 규칙 전용: 옛 AI 시절 entryPolicy.fallbackBlocked 플래그는 규칙 진입을 막지 않는다', async () => {
  await withTempDir(async (dir) => {
    const config = { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT' };
    const policy = {
      minEntryConfidence: 80, samples: 12, lowBucketWinRatePct: 10, lowBucketPnlUsdt: -20,
      fallbackSamples: 5, fallbackWinRatePct: 0, fallbackPnlUsdt: -5, fallbackBlocked: true, note: 'test',
    };
    const allowed = await runFuturesWebGridTick({
      nowMs: NOW, config, readMarket: async () => market(100), dataDir: dir,
      pipelineSignal: { ...signal, confidence: 70, source: 'pipeline:rule_fallback' }, entryPolicy: policy,
    });
    assert.ok(!allowed.actions.some((a) => a.includes('RULE_FALLBACK_POLICY_BLOCKED')));
    assert.ok(allowed.actions.some((a) => a.includes('paper:open')));
  });
});

test('규칙 편중 상한: 이미 규칙 포지션 5종목 보유 중이면 새 규칙 진입을 막고 AI 확인 신호는 허용한다', async () => {
  await withTempDir(async (dir) => {
    const config = { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT' };
    const openFallback = (symbol: string, mode: string) => ({
      id: `${mode}-${symbol}-1`, mode, symbol, side: 'long', gridType: 'up', status: 'open',
      openedAt: '2026-12-18T04:00:00.000Z', closedAt: null, holdMinutes: null, leverage: 5, slotCount: 1,
      marginUsdt: 100, averageEntryPrice: 100, exitPrice: null, exitReason: null, pnlUsdt: null, pnlPctMargin: null,
      signal: {
        id: 's', source: 'pipeline:rule_fallback', decision: 'BUY', confidence: 70, gridType: 'up',
        side: 'long', rationale: null, entryPrice: null, stopLoss: null, takeProfit: null,
      },
      market: null, exitAi: null, updatedAt: '2026-12-18T04:00:00.000Z',
    });
    writeFileSync(path.join(dir, 'learning_records.json'), JSON.stringify([
      openFallback('ETHUSDT', 'paper'), openFallback('SOLUSDT', 'live'), openFallback('XRPUSDT', 'paper'),
      openFallback('ADAUSDT', 'paper'), openFallback('DOGEUSDT', 'paper'),
    ]));
    const blocked = await runFuturesWebGridTick({
      nowMs: NOW, config, readMarket: async () => market(100), dataDir: dir,
      pipelineSignal: { ...signal, source: 'pipeline:rule_fallback', confidence: 70 },
    });
    assert.ok(blocked.actions.some((a) => a.includes('entry_blocked:BTCUSDT:RULE_FALLBACK_MAX_OPEN_5')));
    assert.equal(readPositions('paper', dir).length, 0);
    const aiAllowed = await runFuturesWebGridTick({
      nowMs: NOW, config, readMarket: async () => market(100), dataDir: dir,
      pipelineSignal: { ...signal, source: 'pipeline:ai13', confidence: 85 },
    });
    assert.ok(aiAllowed.actions.some((a) => a.includes('paper:open')));
  });
});

test('멀티틱 규칙 편중 상한: 규칙 포지션 5종목 보유 중이면 규칙 진입을 막고 AI 확인 신호는 허용한다', async () => {
  await withTempDir(async (dir) => {
    const config = { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT' };
    const openFallback = (symbol: string, mode: string) => ({
      id: `${mode}-${symbol}-1`, mode, symbol, side: 'long', gridType: 'up', status: 'open',
      openedAt: '2026-12-18T04:00:00.000Z', closedAt: null, holdMinutes: null, leverage: 5, slotCount: 1,
      marginUsdt: 100, averageEntryPrice: 100, exitPrice: null, exitReason: null, pnlUsdt: null, pnlPctMargin: null,
      signal: {
        id: 's', source: 'pipeline:rule_fallback', decision: 'BUY', confidence: 70, gridType: 'up',
        side: 'long', rationale: null, entryPrice: null, stopLoss: null, takeProfit: null,
      },
      market: null, exitAi: null, updatedAt: '2026-12-18T04:00:00.000Z',
    });
    writeFileSync(path.join(dir, 'learning_records.json'), JSON.stringify([
      openFallback('ETHUSDT', 'paper'), openFallback('SOLUSDT', 'live'), openFallback('XRPUSDT', 'paper'),
      openFallback('ADAUSDT', 'paper'), openFallback('DOGEUSDT', 'paper'),
    ]));
    const tickers = new Map([['BTCUSDT', { price: 100, change24hPct: 0.5 }]]);
    const blocked = await runFuturesWebGridMultiTick({
      nowMs: NOW, config, symbols: ['BTCUSDT'], tickers, dataDir: dir,
      pipelineSignals: new Map([['BTCUSDT', { ...signal, source: 'pipeline:rule_fallback', confidence: 70, gridType: 'up' }]]),
    });
    assert.ok(blocked.actions.some((a) => a.includes('entry_blocked:BTCUSDT:RULE_FALLBACK_MAX_OPEN_5')));
    assert.equal(readPositions('paper', dir).length, 0);
    const aiAllowed = await runFuturesWebGridMultiTick({
      nowMs: NOW, config, symbols: ['BTCUSDT'], tickers, dataDir: dir,
      pipelineSignals: new Map([['BTCUSDT', { ...signal, source: 'pipeline:ai13', confidence: 85, gridType: 'up' }]]),
    });
    assert.ok(aiAllowed.actions.some((a) => a.includes('paper:open')));
  });
});

test('레짐 risk_off: paper 는 진입해 표본을 쌓고, live 는 레짐 게이트를 유지한다', async () => {
  await withTempDir(async (dir) => {
    const config = { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT', trailArmMarginPct: 0, trailGapMarginPct: 0 };
    const tickers = new Map([['BTCUSDT', { price: 100, change24hPct: 0.5 }]]);
    const res = await runFuturesWebGridMultiTick({
      nowMs: NOW, config, symbols: ['BTCUSDT'], tickers, dataDir: dir,
      marketRegime: { at: new Date(NOW).toISOString(), regime: 'risk_off', score: -3, btcTrend: 'down', btcPrice: 100, btcChange24hPct: -1, breadthUpPct: 0, symbolsTracked: 10, reasons: ['TEST'] },
      pipelineSignals: new Map([['BTCUSDT', { ...signal, confidence: 85, gridType: 'up' as const, stopLoss: 97, takeProfit: 105, ema20: 100 }]]),
      liveExecutor: async () => ({ ok: true, orderId: 'x' }),
      livePositionCheck: async () => 0,
    });
    assert.ok(res.actions.some((a) => a.startsWith('paper:open:BTCUSDT')), res.actions.join(','));
    assert.ok(res.actions.some((a) => a === 'live:entry_blocked:BTCUSDT:MARKET_REGIME_RISK_OFF'), res.actions.join(','));
    assert.ok(!res.actions.some((a) => a.includes('paper:entry_blocked:BTCUSDT:MARKET_REGIME_RISK_OFF')));
  });
});

test('계약규칙 조회 실패는 60초 캐시되어 매 호출마다 재시도하지 않는다', async () => {
  let calls = 0;
  const failing = (async () => { calls += 1; throw new Error('network'); }) as unknown as typeof fetch;
  const first = await readBitgetWebGridContractRule('ZZZUSDT', failing);
  const second = await readBitgetWebGridContractRule('ZZZUSDT', failing);
  assert.equal(first, null);
  assert.equal(second, null);
  assert.equal(calls, 1);
});

test('틱 내 실거래 보유수량 조회는 캐시되어 같은 종목·방향을 한 번만 조회한다', async () => {
  await withTempDir(async (dir) => {
    const config = { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT' };
    const opened = openGridPosition({
      mode: 'live', symbol: 'BTCUSDT', side: 'long', price: 100, leverage: 5,
      config, nowMs: NOW, signalId: 's', signalAt: new Date(NOW).toISOString(),
    });
    assert.ok(opened.position);
    writePositions('live', [opened.position!], dir);
    let calls = 0;
    // 트레일링 스톱 도입 후에는 급등(+20%)이어도 고정 익절로 닫지 않고 추적한다 → 손절(-15% 증거금) 가격으로 청산 경로를 검증한다.
    const tickers = new Map([['BTCUSDT', { price: 97, change24hPct: 0.5 }]]);
    const res = await runFuturesWebGridMultiTick({
      nowMs: NOW + 60_000, config, symbols: ['BTCUSDT'], tickers, dataDir: dir,
      liveExecutor: async () => ({ ok: true, orderId: 'x' }),
      livePositionCheck: async () => { calls += 1; return 0.01; },
    });
    assert.equal(calls, 1);
    assert.ok(res.actions.some((a) => a.startsWith('live:close')), res.actions.join(','));
  });
});

test('AI CLOSE 2회 확인: 첫 CLOSE는 HOLD로 보류하고, 창 안의 두 번째 CLOSE만 통과한다', () => {
  const base = { side: 'long' as const, action: 'CLOSE' as const, confidence: 90, reason: '추세 훼손', atMs: 1_000, source: 'test' };
  const first = confirmWebGridAiClose({ decision: base, pendingCloseAt: null, nowMs: 1_000 });
  assert.equal(first.decision.action, 'HOLD');
  assert.equal(first.decision.guard, 'CLOSE_NEEDS_CONFIRM');
  assert.equal(first.pendingCloseAt, 1_000);
  // 10분 뒤 재확인 → 통과
  const second = confirmWebGridAiClose({ decision: base, pendingCloseAt: first.pendingCloseAt, nowMs: 1_000 + 10 * 60_000 });
  assert.equal(second.decision.action, 'CLOSE');
  assert.equal(second.pendingCloseAt, null);
  // 확인 창(25분)을 넘긴 뒤에는 다시 보류
  const stale = confirmWebGridAiClose({ decision: base, pendingCloseAt: first.pendingCloseAt, nowMs: 1_000 + 30 * 60_000 });
  assert.equal(stale.decision.action, 'HOLD');
  // HOLD가 오면 보류 해제
  const cleared = confirmWebGridAiClose({ decision: { ...base, action: 'HOLD' }, pendingCloseAt: first.pendingCloseAt, nowMs: 2_000 });
  assert.equal(cleared.pendingCloseAt, null);
  assert.equal(cleared.decision.action, 'HOLD');
});

test('하드 타임아웃: 응답이 끝나지 않는 fetch 프로미스도 제한 시간 안에 null 로 진행한다(틱 고착 방지)', async () => {
  const never = new Promise<null>(() => {});
  const started = Date.now();
  const value = await withHardTimeout(never, 30, null);
  assert.equal(value, null);
  assert.ok(Date.now() - started >= 20);
  // 정상 응답은 그대로 통과
  assert.equal(await withHardTimeout(Promise.resolve('ok'), 30, 'fallback'), 'ok');
});


test('모드별 진입 기준: paper 는 탐색 하한 80 으로 전진 증거를 수집하고 live 는 학습 기준(80/85)을 유지한다', () => {
  assert.equal(effectiveEntryMinConfidence('paper', { minEntryConfidence: 80 }), 80);
  assert.equal(effectiveEntryMinConfidence('paper', { minEntryConfidence: 85 }), 80);
  assert.equal(effectiveEntryMinConfidence('paper', null), 80);
  assert.equal(effectiveEntryMinConfidence('live', { minEntryConfidence: 80 }), 80);
  assert.equal(effectiveEntryMinConfidence('live', { minEntryConfidence: 85 }), 85);
  assert.equal(effectiveEntryMinConfidence('live', null), 70);
});


test('진입 품질 필터: EMA20 위 과대 이격(추격)과 손익비 1.5 미만 AI 신호를 차단하고 규칙 폴백은 통과시킨다', () => {
  const base = { source: 'pipeline:ai13', side: 'long' as const, stopLoss: 98, takeProfit: 104, ema20: 100 };
  // 현재가 101 대비 손절 3, 목표 3 → R/R 1.0 < 1.5
  assert.equal(entryQualityBlock(base, 101), 'RISK_REWARD_BELOW_1.5');
  // R/R 2.0 이상 + EMA20 대비 +0.5% 이격 → 통과
  assert.equal(entryQualityBlock({ ...base, takeProfit: 106 }, 101), null);
  // EMA20 대비 +1.5% 이격(추격) → 차단
  assert.equal(entryQualityBlock({ ...base, takeProfit: 110 }, 101.5), 'CHASE_EXTENDED_1PCT');
  // 숏은 EMA20 아래로 1% 이상 벌어지면 추격 차단
  assert.equal(entryQualityBlock({ source: 'pipeline:ai13', side: 'short', stopLoss: 102, takeProfit: 95, ema20: 100 }, 98.5), 'CHASE_EXTENDED_1PCT');
  // 레벨이 없으면 필터를 건너뛴다(지어내지 않음)
  assert.equal(entryQualityBlock({ source: 'pipeline:ai13', side: 'long', stopLoss: null, takeProfit: null, ema20: null }, 101), null);
  // 규칙 폴백은 품질 필터 예외
  assert.equal(entryQualityBlock({ ...base, source: 'pipeline:rule_fallback' }, 101), null);
});

test('성과 요약: 모드별 승률·합계·청산사유별 집계를 계산한다', () => {
  const summary = summarizeWebGridPerformance([
    { status: 'closed', mode: 'live', pnlUsdt: 3, exitReason: 'trailing_stop', holdMinutes: 120 },
    { status: 'closed', mode: 'live', pnlUsdt: -1, exitReason: 'stop_loss', holdMinutes: 60 },
    { status: 'closed', mode: 'paper', pnlUsdt: 2, exitReason: 'take_profit', holdMinutes: 30 },
    { status: 'open', mode: 'live', pnlUsdt: null },
  ]) as Record<string, any>;
  assert.equal(summary.live.closed, 2);
  assert.equal(summary.live.winRatePct, 50);
  assert.equal(summary.live.totalPnlUsdt, 2);
  assert.equal(summary.live.byExitReason.trailing_stop.count, 1);
  assert.equal(summary.paper.totalPnlUsdt, 2);
});


test('Bitget 티커에서 호가 잔량 불균형·펀딩·미결제약정을 수급 스냅샷으로 추출한다', async () => {
  const fetchImpl = (async () => new Response(JSON.stringify({ data: [
    { symbol: 'BTCUSDT', lastPr: '46000', change24h: '-0.01', bidSz: '3', askSz: '1', fundingRate: '0.0001', holdingAmount: '36000' },
    { symbol: 'ETHUSDT', lastPr: '1500', change24h: '0.02', bidSz: '0', askSz: '0' },
    { symbol: 'OTHERUSDT', lastPr: '1', change24h: '0', bidSz: '5', askSz: '5' },
  ] }), { status: 200 })) as unknown as typeof fetch;
  const tickers = await readBitgetWebGridTickers(['BTCUSDT', 'ETHUSDT'], fetchImpl);
  assert.ok(tickers);
  assert.equal(tickers.get('BTCUSDT')?.bidAskImbalance, 0.5);
  assert.equal(tickers.get('BTCUSDT')?.fundingRate, 0.0001);
  assert.equal(tickers.get('BTCUSDT')?.openInterest, 36000);
  assert.equal(tickers.get('ETHUSDT')?.bidAskImbalance, null, '잔량이 0이면 불균형을 만들지 않는다');
  const flow = orderflowFromWebGridTicker(tickers.get('BTCUSDT'));
  assert.deepEqual(flow, { bidAskImbalance: 0.5, bidSize: 3, askSize: 1, fundingRate: 0.0001, openInterest: 36000 });
  assert.equal(orderflowFromWebGridTicker(tickers.get('ETHUSDT')), null, '수급 값이 전부 비면 스냅샷을 만들지 않는다');
  assert.equal(orderflowFromWebGridTicker(null), null);
});

test('볼린저밴드(20,2)는 완료봉 종가로 %B·밴드폭을 계산하고 봉이 부족하면 null이다', () => {
  const flat = Array.from({ length: 20 }, () => 100);
  const flatBand = bollingerFromCloses(flat);
  assert.equal(flatBand?.upper, 100);
  assert.equal(flatBand?.lower, 100);
  assert.equal(flatBand?.percentB, 0.5);
  assert.equal(flatBand?.widthPct, 0);
  assert.equal(bollingerFromCloses([100, 101, 102]), null);
  // 19봉 100, 마지막 120: 상단 밴드 위 → %B > 1
  const breakout = bollingerFromCloses([...Array.from({ length: 19 }, () => 100), 120]);
  assert.ok(breakout && breakout.percentB > 1, `percentB=${breakout?.percentB}`);
  assert.ok(breakout && breakout.upper > 100 && breakout.lower < 100);
  // 파이프라인 지표에도 포함되고, 완료봉이 60개 미만이면 null
  const candles = Array.from({ length: 5 }, (_, i) => ({ ts: `2026-12-20T0${i}:00:00.000Z`, open: 100, high: 101, low: 99, close: 100 + i, volume: 10 }));
  assert.equal(indicatorsFromCandles(candles as never).bollinger20, null);
});

test('규칙 신호는 1H·4H 추세가 역행하거나 현재가가 EMA20 반대편이면 신호를 내지 않는다', () => {
  const closes: number[] = [];
  let price = 100;
  for (let i = 0; i < 50; i += 1) { price += 0.4; closes.push(price); }
  for (let i = 0; i < 14; i += 1) { price += i % 2 === 0 ? -0.5 : 0.5; closes.push(price); }
  const candles = closes.map((close, i) => ({
    openTimeMs: i * 300_000, open: close - 0.1, high: close + 0.1, low: close - 0.2, close, volume: 10,
  }));
  // htf 없으면 기존 규칙(EMA20>EMA60 · RSI<70 → 롱)
  const legacy = webGridRuleSignal(candles as never);
  assert.equal(legacy?.side, 'long');
  // 1H·4H 모두 롱 정렬이면 통과, 사유에 정렬 표시
  const aligned = webGridRuleSignal(candles as never, { h1: 'long', h4: 'long' });
  assert.equal(aligned?.side, 'long');
  assert.ok(aligned?.reason.includes('정렬확인'), aligned?.reason);
  // 한쪽이라도 역행하면 신호 없음
  assert.equal(webGridRuleSignal(candles as never, { h1: 'short', h4: 'long' }), null);
  assert.equal(webGridRuleSignal(candles as never, { h1: null, h4: 'short' }), null);
  // 상위 시간봉 추세: 상승 배열 → long, 하락 배열 → short, 봉 부족 → null
  assert.equal(emaTrendFromClosedCandles(candles as never), 'long');
  const down = candles.map((candle, i) => ({ ...candle, close: 200 - i * 0.5 }));
  assert.equal(emaTrendFromClosedCandles(down as never), 'short');
  assert.equal(emaTrendFromClosedCandles(down.slice(0, 20) as never), null);
});

test('상위 시간봉 정렬 게이트: 1H·4H가 신호 방향과 어긋나면 진입을 막고 정렬되면 허용한다', async () => {
  assert.equal(htfTrendBlockReason('long', { h1: 'long', h4: 'long' }), null);
  assert.equal(htfTrendBlockReason('long', { h1: null, h4: null }), null);
  assert.ok(htfTrendBlockReason('long', { h1: 'long', h4: 'short' })?.includes('HTF_TREND_OPPOSED'));
  await withTempDir(async (dir) => {
    const config = { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT', trailArmMarginPct: 0, trailGapMarginPct: 0 };
    const tickers = new Map([['BTCUSDT', { price: 100, change24hPct: 0.5 }]]);
    const signals = new Map([['BTCUSDT', { ...signal, confidence: 85, gridType: 'up' as const, stopLoss: 97, takeProfit: 105, ema20: 100 }]]);
    const blocked = await runFuturesWebGridMultiTick({
      nowMs: NOW, config, symbols: ['BTCUSDT'], tickers, dataDir: dir,
      pipelineSignals: signals,
      htfTrends: new Map([['BTCUSDT', { h1: 'short', h4: 'long' }]]),
    });
    assert.ok(blocked.actions.some((a) => a.includes('entry_blocked:BTCUSDT:HTF_TREND_OPPOSED:1H=short,4H=long')), blocked.actions.join(','));
    assert.equal(readPositions('paper', dir).length, 0);
    const allowed = await runFuturesWebGridMultiTick({
      nowMs: NOW, config, symbols: ['BTCUSDT'], tickers, dataDir: dir,
      pipelineSignals: signals,
      htfTrends: new Map([['BTCUSDT', { h1: 'long', h4: 'long' }]]),
    });
    assert.ok(allowed.actions.some((a) => a.includes('paper:open:BTCUSDT')), allowed.actions.join(','));
  });
});

function h1SwingCandles(direction: 'up' | 'down'): WebGridCandle[] {
  const rows: WebGridCandle[] = [];
  for (let i = 0; i < 120; i += 1) {
    const trend = direction === 'up' ? 100 + i * 0.08 : 200 - i * 0.08;
    // 마지막 14봉은 상승/하락 번갈아 RSI 30~70 구간으로 만든다.
    const zig = i >= 106 ? (i % 2 === 0 ? 0.35 : -0.3) * (direction === 'up' ? 1 : -1) : 0;
    const close = trend + zig;
    rows.push({ openTimeMs: NOW - (120 - i) * 3_600_000, open: close, high: close + 0.4, low: close - 0.4, close, volume: 100 });
  }
  // 마지막 1봉은 진행중 봉(미완료) — 규칙은 완료봉만 쓴다.
  rows.push({ openTimeMs: NOW, open: 130, high: 131, low: 129, close: 130, volume: 10 });
  return rows;
}

test('1H 스윙 신호: 1H EMA/RSI + 4H 정렬 + 1H 종가 EMA20 확인, 4H 역행이면 신호 없음', () => {
  const up = h1SwingSignalCheck('up');
  const down = h1SwingSignalCheck('down');
  assert.equal(up?.side, 'long');
  assert.equal(down?.side, 'short');
  assert.ok((up?.atrPct ?? 0) > 0);
  assert.equal(webGridSwingSignalFromCandles(up != null ? h1SwingCandles('up') : [], 'short'), null);
  assert.equal(webGridSwingSignalFromCandles(h1SwingCandles('down'), 'long'), null);
  assert.equal(webGridSwingSignalFromCandles([], 'long'), null);
  assert.equal(webGridSwingSignalFromCandles(h1SwingCandles('up'), null), null);
});

function h1SwingSignalCheck(direction: 'up' | 'down') {
  return webGridSwingSignalFromCandles(h1SwingCandles(direction), direction === 'up' ? 'long' : 'short');
}

test('스윙 진입 장벽: 손절 2ATR · 목표 4ATR(손익비 2:1), 증거금 환산은 배율 반영', () => {
  const long = swingEntryLevels({ side: 'long', price: 100, atrPct: 0.6, leverage: 5 });
  assert.ok(long);
  assert.equal(long?.stopPct, 1.2);
  assert.equal(long?.targetPct, 2.4);
  assert.ok(Math.abs((long?.stopLossPrice ?? 0) - 98.8) < 1e-9);
  assert.ok(Math.abs((long?.takeProfitPrice ?? 0) - 102.4) < 1e-9);
  assert.equal(long?.slMarginPct, 6);
  assert.equal(long?.tpMarginPct, 12);
  const short = swingEntryLevels({ side: 'short', price: 100, atrPct: 0.6, leverage: 5 });
  assert.ok(Math.abs((short?.stopLossPrice ?? 0) - 101.2) < 1e-9);
  assert.ok(Math.abs((short?.takeProfitPrice ?? 0) - 97.6) < 1e-9);
  // 최소 손절 0.3% 하한
  assert.equal(swingEntryLevels({ side: 'long', price: 100, atrPct: 0.05, leverage: 5 })?.stopPct, 0.3);
  assert.equal(swingEntryLevels({ side: 'long', price: 0, atrPct: 0.6, leverage: 5 }), null);
});

test('readBitgetWebGridSwingSignal: 1H·4H 공개 캔들로 신호 계산, 4H 역행이면 null', async () => {
  const toRows = (rows: WebGridCandle[]) => rows.map((row) => [row.openTimeMs, row.open, row.high, row.low, row.close, row.volume]);
  const h1 = h1SwingCandles('up');
  const h4Up = h1SwingCandles('up');
  const h4Down = h1SwingCandles('down');
  const fetchFor = (h4: WebGridCandle[]) => (async (url: string | URL) => {
    const granularity = String(url).includes('granularity=4H') ? '4H' : '1H';
    return { ok: true, json: async () => ({ data: toRows(granularity === '4H' ? h4 : h1) }) } as Response;
  }) as typeof fetch;
  const aligned = await readBitgetWebGridSwingSignal('SWINGAUSDT', fetchFor(h4Up), NOW);
  assert.equal(aligned?.side, 'long');
  assert.ok((aligned?.atrPct ?? 0) > 0);
  const opposed = await readBitgetWebGridSwingSignal('SWINGBUSDT', fetchFor(h4Down), NOW);
  assert.equal(opposed, null);
});

test('스윙 포지션: 절대 ATR 장벽으로 익절·손절 판정하고 트레일링을 쓰지 않는다', () => {
  const base = { ...DEFAULT_WEB_GRID_CONFIG, trailArmMarginPct: 0, trailGapMarginPct: 0, maxHoldMinutes: 48 * 60 };
  const opened = openGridPosition({
    mode: 'paper', symbol: 'BTCUSDT', side: 'long', price: 100, leverage: 5, config: base,
    nowMs: NOW, signalId: 'swing1h-paper-BTCUSDT-1', signalAt: new Date(NOW).toISOString(),
    lane: 'swing1h', takeProfitPrice: 102.4, stopLossPrice: 98.8,
  });
  assert.ok(opened.position);
  const position = opened.position!;
  assert.equal(position.lane, 'swing1h');
  assert.equal(position.takeProfitPrice, 102.4);
  assert.equal(position.stopLossPrice, 98.8);
  assert.deepEqual(exitPrices(position, base), { takeProfitPrice: 102.4, stopLossPrice: 98.8 });
  // 가격 기준: 목표 도달 → take_profit, 손절 도달 → stop_loss(증거금% 기준 tpMargin 20%는 102.4에서 아직 미달이어도 가격이 우선).
  assert.equal(evaluateExit({ position, price: 102.5, nowMs: NOW + 60_000, config: base }).reason, 'take_profit');
  assert.equal(evaluateExit({ position, price: 98.7, nowMs: NOW + 60_000, config: base }).reason, 'stop_loss');
  assert.equal(evaluateExit({ position, price: 100.5, nowMs: NOW + 60_000, config: base }).reason, 'hold');
  // 시간청산: 48시간 경과.
  assert.equal(evaluateExit({ position, price: 100.5, nowMs: NOW + 48 * 3_600_000 + 1, config: base }).reason, 'time_exit');
  // 트레일링이 켜진 config에서도 스윙은 고점 추적 트레일링 없이 절대가만 사용한다(trail 0).
  const trailingCfg = { ...DEFAULT_WEB_GRID_CONFIG };
  assert.equal(evaluateExit({ position, price: 102.5, nowMs: NOW + 60_000, config: trailingCfg, favorableExtreme: 104 }).reason, 'take_profit');
});

test('멀티틱 1H 스윙 레인: paper 진입(1포지션) → 손절 청산, AI 조기청산은 적용하지 않는다', async () => {
  await withTempDir(async (dir) => {
    const config = { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT', capitalUsdt: 600, riskPerTradePct: 2 };
    const tickers = new Map([
      ['BTCUSDT', { price: 100, change24hPct: 0.5 }],
      ['ETHUSDT', { price: 50, change24hPct: 0.5 }],
    ]);
    const swingSignals = new Map([
      ['BTCUSDT', { side: 'long' as const, atrPct: 0.6, reason: 'test', atMs: NOW }],
      ['ETHUSDT', { side: 'long' as const, atrPct: 0.6, reason: 'test', atMs: NOW }],
    ]);
    const opened = await runFuturesWebGridMultiTick({
      nowMs: NOW, config, symbols: ['BTCUSDT', 'ETHUSDT'], tickers, dataDir: dir, swingSignals,
    });
    assert.ok(opened.actions.some((a) => a.includes('paper:swing_open:BTCUSDT:long@100')), opened.actions.join(','));
    const rows = readPositions('paper', dir);
    assert.equal(rows.length, 1); // 레인당 동시 1포지션
    assert.equal(rows[0]?.lane, 'swing1h');
    assert.equal(rows[0]?.symbol, 'BTCUSDT');
    assert.equal(rows[0]?.takeProfitPrice, 102.4);
    assert.equal(rows[0]?.stopLossPrice, 98.8);
    // 스윙은 증거금 환산 손절 6% → 600×2%÷6% = 200 USDT, 5배 → notional 1000.
    assert.equal(rows[0]?.marginUsdt, 200);
    assert.equal(rows[0]?.quantity, 10);
    // AI 조기청산(CLOSE 95)이 있어도 스윙은 청산하지 않는다.
    const aiHold = await runFuturesWebGridMultiTick({
      nowMs: NOW + 60_000, config, symbols: ['BTCUSDT', 'ETHUSDT'], tickers, dataDir: dir,
      aiManage: new Map([['BTCUSDT', { atMs: NOW + 60_000, side: 'long', action: 'CLOSE', confidence: 95, source: 'ai', reason: 'test' } as never]]),
    });
    assert.equal(readPositions('paper', dir).filter((row) => row.status === 'open').length, 1, aiHold.actions.join(','));
    // 가격이 ATR 손절가(98.8) 아래로 내려가면 stop_loss 로 청산한다.
    const stopTickers = new Map([['BTCUSDT', { price: 98.5, change24hPct: 0.5 }]]);
    const closed = await runFuturesWebGridMultiTick({
      nowMs: NOW + 120_000, config, symbols: ['BTCUSDT', 'ETHUSDT'], tickers: stopTickers, dataDir: dir,
    });
    assert.ok(closed.actions.some((a) => a.includes('paper:close:BTCUSDT:stop_loss')), closed.actions.join(','));
    const after = readPositions('paper', dir);
    assert.equal(after.filter((row) => row.status === 'open').length, 0);
    assert.ok(readTrades('paper', dir).some((t) => t.action === 'close' && t.reason === 'stop_loss' && t.symbol === 'BTCUSDT'));
  });
});

test('1H 스윙 live 진입: paper 표본 전에는 차단하고 paper만 연다', async () => {
  await withTempDir(async (dir) => {
    const config = { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT', capitalUsdt: 600, riskPerTradePct: 2 };
    const tickers = new Map([['BTCUSDT', { price: 100, change24hPct: 0.5 }]]);
    const swingSignals = new Map([['BTCUSDT', { side: 'long' as const, atrPct: 0.6, reason: 'test', atMs: NOW }]]);
    const liveExecutor = async () => ({ ok: true, orderId: 'live-1' });
    const res = await runFuturesWebGridMultiTick({
      nowMs: NOW, config, symbols: ['BTCUSDT'], tickers, dataDir: dir, swingSignals, liveExecutor,
    });
    assert.ok(res.actions.some((a) => a.includes('live:swing_blocked:BTCUSDT:SWING_LIVE_PAPER_ONLY')), res.actions.join(','));
    assert.equal(readPositions('live', dir).length, 0);
    assert.equal(readPositions('paper', dir).filter((row) => row.status === 'open' && row.lane === 'swing1h').length, 1, res.actions.join(','));
  });
});

test('1H 스윙은 레짐 게이트 미적용: live 활성 + risk_off 에서도 롱 진입을 허용한다', async () => {
  await withTempDir(async (dir) => {
    const config = { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT', capitalUsdt: 600, riskPerTradePct: 2 };
    const tickers = new Map([['BTCUSDT', { price: 100, change24hPct: -1.5 }]]);
    const swingSignals = new Map([['BTCUSDT', { side: 'long' as const, atrPct: 0.6, reason: 'test', atMs: NOW }]]);
    const liveExecutor = async () => ({ ok: true, orderId: 'live-2' });
    const res = await runFuturesWebGridMultiTick({
      nowMs: NOW, config, symbols: ['BTCUSDT'], tickers, dataDir: dir, swingSignals,
      swingLiveEnabled: true, liveExecutor,
      marketRegime: { at: new Date(NOW).toISOString(), regime: 'risk_off', score: -2, btcTrend: 'down', btcPrice: 100, btcChange24hPct: -1.5, breadthUpPct: 20, symbolsTracked: 10, reasons: ['BREADTH_WEAK:20'] },
    });
    assert.ok(res.actions.some((a) => a.includes('live:swing_open:BTCUSDT:long')), res.actions.join(','));
    assert.equal(readPositions('live', dir).filter((row) => row.status === 'open' && row.lane === 'swing1h').length, 1, res.actions.join(','));
  });
});

test('숏 진입: live 는 기본 차단, paper 는 검증 규칙을 통과한 신호만 연다(손절 2%·TP 10% ROE·리스크 0.5%·4칸 1/4 분할)', async () => {
  const regime = { at: new Date(NOW).toISOString(), regime: 'risk_off' as const, score: -3, btcTrend: 'down' as const, btcPrice: 100, btcChange24hPct: -1, breadthUpPct: 0, symbolsTracked: 10, reasons: ['TEST'] };
  const config = { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT', capitalUsdt: 600 };
  const tickers = new Map([['BTCUSDT', { price: 100, change24hPct: -0.5 }]]);
  // 손절 3% · EMA20 위 → 검증 차단
  const invalidShort = { ...signal, side: 'short' as const, decision: 'SELL', gridType: 'down' as const, confidence: 88, stopLoss: 103, takeProfit: 95, ema20: 99.8, macdHistogram: -0.01 };
  await withTempDir(async (dir) => {
    const res = await runFuturesWebGridMultiTick({
      nowMs: NOW, config, symbols: ['BTCUSDT'], tickers, dataDir: dir,
      marketRegime: regime,
      pipelineSignals: new Map([['BTCUSDT', invalidShort]]),
      liveExecutor: async () => ({ ok: true, orderId: 'x' }),
      livePositionCheck: async () => 0,
    });
    assert.ok(res.actions.some((a) => a === 'paper:entry_blocked:BTCUSDT:SHORT_STOP_ABOVE_2PCT'), res.actions.join(','));
    assert.ok(res.actions.some((a) => a === 'live:entry_blocked:BTCUSDT:SHORT_ENTRY_DISABLED'), res.actions.join(','));
    assert.equal(readPositions('live', dir).length, 0);
    assert.equal(readPositions('paper', dir).length, 0);
  });
  // 검증 통과 신호: AI13·확신도 80+·손절 1.5%·EMA20 아래·MACD 음수
  const validShort = { ...signal, side: 'short' as const, decision: 'SELL', gridType: 'down' as const, confidence: 85, stopLoss: 101.5, takeProfit: 96, ema20: 100.5, macdHistogram: -0.01 };
  await withTempDir(async (dir) => {
    const res = await runFuturesWebGridMultiTick({
      nowMs: NOW, config, symbols: ['BTCUSDT'], tickers, dataDir: dir,
      marketRegime: regime,
      pipelineSignals: new Map([['BTCUSDT', validShort]]),
      liveExecutor: async () => ({ ok: true, orderId: 'x' }),
      livePositionCheck: async () => 0,
    });
    assert.ok(res.actions.some((a) => a === 'paper:open:BTCUSDT:short@100 x5'), res.actions.join(','));
    assert.ok(res.actions.some((a) => a === 'live:entry_blocked:BTCUSDT:SHORT_ENTRY_DISABLED'), res.actions.join(','));
    assert.equal(readPositions('live', dir).length, 0);
    const opened = readPositions('paper', dir).filter((row) => row.status === 'open');
    assert.equal(opened.length, 1, res.actions.join(','));
    assert.equal(opened[0].side, 'short');
    // 리스크 0.5% ÷ 손절 증거금 10% = 자본의 5% = 30 USDT 필요증거금 → 4칸 1/4 분할 첫 칸 7.5 USDT(명목 37.5 USDT @5x)
    assert.ok(Math.abs(opened[0].marginUsdt - 7.5) < 1e-6, String(opened[0].marginUsdt));
    assert.equal(opened[0].trailingDisabled, true);
    // TP 10% ROE = 가격 -2%(98) · SL 가격 +2%(102)
    assert.ok(Math.abs((opened[0].takeProfitPrice ?? 0) - 98) < 1e-6);
    assert.ok(Math.abs((opened[0].stopLossPrice ?? 0) - 102) < 1e-6);
    // 청산: 98 이하 도달 시 고정 익절(트레일링 비활성)
    const exitRes = await runFuturesWebGridMultiTick({
      nowMs: NOW + 60_000, config, symbols: ['BTCUSDT'],
      tickers: new Map([['BTCUSDT', { price: 97.9, change24hPct: -1 }]]), dataDir: dir,
    });
    assert.ok(exitRes.actions.some((a) => a.startsWith('paper:close:BTCUSDT:take_profit')), exitRes.actions.join(','));
  });
  // 롤백 스위치: FUTURES_WEB_GRID_PAPER_SHORT=0 이면 paper 숏도 차단
  await withTempDir(async (dir) => {
    const prev = process.env.FUTURES_WEB_GRID_PAPER_SHORT;
    process.env.FUTURES_WEB_GRID_PAPER_SHORT = '0';
    try {
      const res = await runFuturesWebGridMultiTick({
        nowMs: NOW, config, symbols: ['BTCUSDT'], tickers, dataDir: dir,
        marketRegime: regime,
        pipelineSignals: new Map([['BTCUSDT', validShort]]),
      });
      assert.ok(res.actions.some((a) => a === 'paper:entry_blocked:BTCUSDT:SHORT_ENTRY_DISABLED'), res.actions.join(','));
      assert.equal(readPositions('paper', dir).length, 0);
    } finally {
      if (prev == null) delete process.env.FUTURES_WEB_GRID_PAPER_SHORT;
      else process.env.FUTURES_WEB_GRID_PAPER_SHORT = prev;
    }
  });
  // live 명시 해제(FUTURES_WEB_GRID_ALLOW_SHORT=1) 시에는 기존처럼 live 숏도 연다
  await withTempDir(async (dir) => {
    const prev = process.env.FUTURES_WEB_GRID_ALLOW_SHORT;
    process.env.FUTURES_WEB_GRID_ALLOW_SHORT = '1';
    try {
      const res = await runFuturesWebGridMultiTick({
        nowMs: NOW, config, symbols: ['BTCUSDT'], tickers, dataDir: dir,
        marketRegime: regime,
        pipelineSignals: new Map([['BTCUSDT', validShort]]),
        liveExecutor: async () => ({ ok: true, orderId: 'x' }),
        livePositionCheck: async () => 0,
      });
      assert.ok(res.actions.some((a) => a.startsWith('live:open:BTCUSDT')), res.actions.join(','));
      assert.ok(res.actions.some((a) => a.startsWith('paper:open:BTCUSDT')), res.actions.join(','));
    } finally {
      if (prev == null) delete process.env.FUTURES_WEB_GRID_ALLOW_SHORT;
      else process.env.FUTURES_WEB_GRID_ALLOW_SHORT = prev;
    }
  });
});

test('paper 숏 검증 게이트: 규칙 숏 신호·손절 2% 이하·반등 거부(EMA20 아래 + MACD 음수)를 요구한다', () => {
  const base = { source: 'pipeline:rule_fallback', confidence: 70, stopLoss: 101.5, ema20: 100.5, macdHistogram: -0.01 };
  assert.equal(paperShortValidationBlock(base, 100), null);
  // 알 수 없는 소스는 차단
  assert.equal(paperShortValidationBlock({ ...base, source: 'manual' }, 100), 'SHORT_SIGNAL_SOURCE_INVALID');
  // AI 확인 신호도 같은 가격 구조를 통과하면 허용(과거 호환)
  assert.equal(paperShortValidationBlock({ ...base, source: 'pipeline:ai13' }, 100), null);
  // 손절 2% 초과 · 손절가 없음/방향 오류
  assert.equal(paperShortValidationBlock({ ...base, stopLoss: 102.5 }, 100), 'SHORT_STOP_ABOVE_2PCT');
  assert.equal(paperShortValidationBlock({ ...base, stopLoss: 100 }, 100), 'SHORT_STOP_INVALID');
  assert.equal(paperShortValidationBlock({ ...base, stopLoss: null }, 100), 'SHORT_STOP_INVALID');
  // 반등 거부 미확인: EMA20 위(반등 회복) 또는 MACD 양수
  assert.equal(paperShortValidationBlock({ ...base, ema20: 99.5 }, 100), 'SHORT_REBOUND_NOT_REJECTED');
  assert.equal(paperShortValidationBlock({ ...base, macdHistogram: 0.02 }, 100), 'SHORT_REBOUND_NOT_REJECTED');
  assert.equal(paperShortValidationBlock({ ...base, macdHistogram: null }, 100), 'SHORT_REBOUND_NOT_REJECTED');
  // 모드별 허용: paper 기본 on(롤백 스위치), live 기본 off(명시 해제만)
  assert.equal(shortEntryAllowed('paper', {}), true);
  assert.equal(shortEntryAllowed('paper', { FUTURES_WEB_GRID_PAPER_SHORT: '0' }), false);
  assert.equal(shortEntryAllowed('live', {}), false);
  assert.equal(shortEntryAllowed('live', { FUTURES_WEB_GRID_ALLOW_SHORT: '1' }), true);
  // 숏 전용 설정: 1칸(물타기 금지)·리스크 0.5%·TP 10% ROE·SL 2%(5배 → 증거금 10%)
  const cfg = shortEntryConfig({ ...DEFAULT_WEB_GRID_CONFIG, capitalUsdt: 1000, maxSlots: 4, riskPerTradePct: 1, tpMarginPct: 22.5, slMarginPct: 15 }, 5);
  assert.equal(cfg.maxSlots, 1);
  assert.equal(cfg.riskPerTradePct, 0.5);
  assert.equal(cfg.tpMarginPct, 10);
  assert.equal(cfg.slMarginPct, 10);
  assert.deepEqual(slotMargins(cfg), [50]); // 1000 × 0.5% ÷ 10% = 50 USDT
  const exits = shortExitPrices(100, 5);
  assert.ok(Math.abs(exits.takeProfitPrice - 98) < 1e-9);
  assert.ok(Math.abs(exits.stopLossPrice - 102) < 1e-9);
});


test('피처 기반 진입 필터: KST 20~23시·RSI neutral AI13 신호를 차단하고 규칙 폴백·정책 미설정은 통과시킨다', () => {
  assert.equal(webGridRsiZone(72), 'overbought');
  assert.equal(webGridRsiZone(25), 'oversold');
  assert.equal(webGridRsiZone(55), 'neutral');
  assert.equal(webGridRsiZone(null), null);
  const policy = {
    minEntryConfidence: 80, samples: 12, lowBucketWinRatePct: 10, lowBucketPnlUsdt: -20,
    note: 'test', lateNightBlocked: true, rsiNeutralBlocked: true,
  };
  const nightMs = Date.parse('2026-12-18T13:30:00.000Z'); // KST 22:30
  const dayMs = Date.parse('2026-12-18T05:00:00.000Z'); // KST 14:00
  const ai = { source: 'pipeline:ai13', rsiZone: 'oversold' as const };
  assert.equal(webGridEntryFeatureBlockReason(ai, nightMs, policy), 'LATE_NIGHT_KST_20_23_BLOCKED');
  assert.equal(webGridEntryFeatureBlockReason(ai, dayMs, policy), null);
  // KST 19:30 · 00:30 은 야간 차단 대상이 아니다
  assert.equal(webGridEntryFeatureBlockReason(ai, Date.parse('2026-12-18T10:30:00.000Z'), policy), null);
  assert.equal(webGridEntryFeatureBlockReason(ai, Date.parse('2026-12-17T15:30:00.000Z'), policy), null);
  // RSI neutral 은 시간대와 무관하게 차단
  assert.equal(webGridEntryFeatureBlockReason({ source: 'pipeline:ai13', rsiZone: 'neutral' }, dayMs, policy), 'RSI_NEUTRAL_BLOCKED');
  // 규칙 폴백·rsiZone 없음(구형)·정책 플래그 꺼짐·신호 없음은 통과
  assert.equal(webGridEntryFeatureBlockReason({ source: 'pipeline:rule_fallback', rsiZone: 'neutral' }, nightMs, policy), null);
  assert.equal(webGridEntryFeatureBlockReason({ source: 'pipeline:ai13', rsiZone: null }, dayMs, policy), null);
  assert.equal(webGridEntryFeatureBlockReason({ source: 'pipeline:ai13', rsiZone: 'neutral' }, dayMs, { ...policy, lateNightBlocked: false, rsiNeutralBlocked: false }), null);
  assert.equal(webGridEntryFeatureBlockReason(null, nightMs, policy), null);
});

test('학습 피처 필터: RSI neutral AI13 신호는 진입을 막고 정책이 꺼져 있으면 진입한다', async () => {
  await withTempDir(async (dir) => {
    const config = { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT' };
    const policy = {
      minEntryConfidence: 80, samples: 12, lowBucketWinRatePct: 10, lowBucketPnlUsdt: -20,
      note: 'test', rsiNeutralBlocked: true,
    };
    const blocked = await runFuturesWebGridTick({
      nowMs: NOW, config, readMarket: async () => market(100), dataDir: dir,
      pipelineSignal: { ...signal, rsiZone: 'neutral' }, entryPolicy: policy,
    });
    assert.ok(blocked.actions.some((a) => a.includes('entry_blocked:BTCUSDT:RSI_NEUTRAL_BLOCKED')), blocked.actions.join(','));
    assert.equal(readPositions('paper', dir).length, 0);
    const allowed = await runFuturesWebGridTick({
      nowMs: NOW, config, readMarket: async () => market(100), dataDir: dir,
      pipelineSignal: { ...signal, rsiZone: 'neutral' }, entryPolicy: { ...policy, rsiNeutralBlocked: false },
    });
    assert.ok(allowed.actions.some((a) => a.includes('paper:open')), allowed.actions.join(','));
  });
});

test('학습 피처 필터: KST 야간(20~23시)에는 AI13 진입을 막고 주간에는 허용한다', async () => {
  await withTempDir(async (dir) => {
    const config = { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT' };
    const policy = {
      minEntryConfidence: 80, samples: 12, lowBucketWinRatePct: 10, lowBucketPnlUsdt: -20,
      note: 'test', lateNightBlocked: true,
    };
    const nightMs = Date.parse('2026-12-18T13:30:00.000Z'); // KST 22:30
    const blocked = await runFuturesWebGridTick({
      nowMs: nightMs, config, readMarket: async () => market(100), dataDir: dir,
      pipelineSignal: { ...signal, atMs: nightMs, rsiZone: 'oversold' }, entryPolicy: policy,
    });
    assert.ok(blocked.actions.some((a) => a.includes('entry_blocked:BTCUSDT:LATE_NIGHT_KST_20_23_BLOCKED')), blocked.actions.join(','));
    assert.equal(readPositions('paper', dir).length, 0);
  });
  await withTempDir(async (dir) => {
    const config = { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT' };
    const policy = {
      minEntryConfidence: 80, samples: 12, lowBucketWinRatePct: 10, lowBucketPnlUsdt: -20,
      note: 'test', lateNightBlocked: true,
    };
    const allowed = await runFuturesWebGridTick({
      nowMs: NOW, config, readMarket: async () => market(100), dataDir: dir,
      pipelineSignal: { ...signal, rsiZone: 'oversold' }, entryPolicy: policy,
    });
    assert.ok(allowed.actions.some((a) => a.includes('paper:open')), allowed.actions.join(','));
  });
});

test('paper 물타기 실험: 롱은 1.2% 하락마다 1/4 분할로 4칸까지 추가하고 평단 기준 TP/SL 을 갱신한다', async () => {
  await withTempDir(async (dir) => {
    const config = {
      ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT', capitalUsdt: 600, maxSlots: 1,
      riskPerTradePct: 1, tpMarginPct: 22.5, slMarginPct: 15, trailArmMarginPct: 1.2, trailGapMarginPct: 1.0,
    };
    const longSignal = { ...signal, confidence: 85, stopLoss: 97, takeProfit: 105, ema20: 100 };
    const first = await runFuturesWebGridMultiTick({
      nowMs: NOW, config, symbols: ['BTCUSDT'],
      tickers: new Map([['BTCUSDT', { price: 100, change24hPct: 0.5 }]]), dataDir: dir,
      pipelineSignals: new Map([['BTCUSDT', longSignal]]),
    });
    assert.ok(first.actions.some((a) => a === 'paper:open:BTCUSDT:long@100 x5'), first.actions.join(','));
    let pos = readPositions('paper', dir).find((row) => row.status === 'open')!;
    // 필요증거금 600×1%÷15% = 40 USDT → 4칸 1/4 분할 첫 칸 10 USDT
    assert.ok(Math.abs(pos.marginUsdt - 10) < 1e-6, String(pos.marginUsdt));
    assert.equal(pos.trailingDisabled, true);
    assert.ok(Math.abs((pos.takeProfitPrice ?? 0) - 102) < 1e-6);
    assert.ok(Math.abs((pos.stopLossPrice ?? 0) - 97) < 1e-6);
    const steps = [
      { dt: 61, price: 98.8 },
      { dt: 122, price: 97.61 },
      { dt: 183, price: 96.43 },
    ];
    for (const step of steps) {
      const res = await runFuturesWebGridMultiTick({
        nowMs: NOW + step.dt * 60_000, config, symbols: ['BTCUSDT'],
        tickers: new Map([['BTCUSDT', { price: step.price, change24hPct: 0.5 }]]), dataDir: dir,
      });
      assert.ok(res.actions.some((a) => a.startsWith('paper:add:BTCUSDT:')), `${step.dt}m ${res.actions.join(',')}`);
    }
    pos = readPositions('paper', dir).find((row) => row.status === 'open')!;
    assert.equal(pos.entries.length, 4);
    assert.ok(Math.abs(pos.marginUsdt - 40) < 1e-6, String(pos.marginUsdt));
    assert.ok(readTrades('paper', dir).filter((t) => t.action === 'add' && t.reason === 'PAPER_GRID_ADD').length === 3);
    // 평단 기준으로 TP/SL 이 갱신됐는지(첫 진입가 100 고정이 아님)
    assert.ok((pos.averageEntryPrice ?? 0) < 99.5);
    assert.ok(Math.abs((pos.takeProfitPrice ?? 0) - pos.averageEntryPrice * 1.02) < 1e-6);
    assert.ok(Math.abs((pos.stopLossPrice ?? 0) - pos.averageEntryPrice * 0.97) < 1e-6);
  });
});

test('paper 물타기 실험: 숏도 0.7% 반등마다 1/4 분할로 4칸까지 추가하고 평단 기준 TP/SL 을 갱신한다', async () => {
  await withTempDir(async (dir) => {
    const config = {
      ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT', capitalUsdt: 600, maxSlots: 1,
      riskPerTradePct: 1, tpMarginPct: 22.5, slMarginPct: 15, trailArmMarginPct: 1.2, trailGapMarginPct: 1.0,
    };
    const validShort = { ...signal, side: 'short' as const, decision: 'SELL', gridType: 'down' as const, confidence: 85, stopLoss: 101.5, takeProfit: 96, ema20: 100.5, macdHistogram: -0.01 };
    const first = await runFuturesWebGridMultiTick({
      nowMs: NOW, config, symbols: ['BTCUSDT'],
      tickers: new Map([['BTCUSDT', { price: 100, change24hPct: -0.5 }]]), dataDir: dir,
      pipelineSignals: new Map([['BTCUSDT', validShort]]),
    });
    assert.ok(first.actions.some((a) => a === 'paper:open:BTCUSDT:short@100 x5'), first.actions.join(','));
    let pos = readPositions('paper', dir).find((row) => row.status === 'open')!;
    // 필요증거금 600×0.5%÷10% = 30 USDT → 4칸 1/4 분할 첫 칸 7.5 USDT
    assert.ok(Math.abs(pos.marginUsdt - 7.5) < 1e-6, String(pos.marginUsdt));
    assert.equal(pos.trailingDisabled, true);
    assert.ok(Math.abs((pos.takeProfitPrice ?? 0) - 98) < 1e-6);
    assert.ok(Math.abs((pos.stopLossPrice ?? 0) - 102) < 1e-6);
    const steps = [
      { dt: 61, price: 100.7 },
      { dt: 122, price: 101.41 },
      { dt: 183, price: 102.12 },
    ];
    for (const step of steps) {
      const res = await runFuturesWebGridMultiTick({
        nowMs: NOW + step.dt * 60_000, config, symbols: ['BTCUSDT'],
        tickers: new Map([['BTCUSDT', { price: step.price, change24hPct: -0.5 }]]), dataDir: dir,
      });
      assert.ok(res.actions.some((a) => a.startsWith('paper:add:BTCUSDT:')), `${step.dt}m ${res.actions.join(',')}`);
    }
    pos = readPositions('paper', dir).find((row) => row.status === 'open')!;
    assert.equal(pos.side, 'short');
    assert.equal(pos.entries.length, 4);
    assert.ok(Math.abs(pos.marginUsdt - 30) < 1e-6, String(pos.marginUsdt));
    assert.ok(readTrades('paper', dir).filter((t) => t.action === 'add' && t.reason === 'PAPER_GRID_ADD' && t.side === 'short').length === 3);
    assert.ok(pos.averageEntryPrice > 100.5);
    assert.ok(Math.abs((pos.takeProfitPrice ?? 0) - pos.averageEntryPrice * 0.98) < 1e-6);
    assert.ok(Math.abs((pos.stopLossPrice ?? 0) - pos.averageEntryPrice * 1.02) < 1e-6);
  });
});

test('실거래 자금 안전: 거래소 가용 USDT 가 0이면 주문을 보내지 않는다(40762 잔고 부족 방지)', async () => {
  await withTempDir(async (dir) => {
    const config = { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT', capitalUsdt: 736.38 };
    let calls = 0;
    const liveExecutor = async () => { calls += 1; return { ok: true, orderId: 'live-1' }; };
    const res = await runFuturesWebGridMultiTick({
      nowMs: NOW, config, symbols: ['BTCUSDT'],
      tickers: new Map([['BTCUSDT', { price: 100, change24hPct: 0.5 }]]), dataDir: dir,
      pipelineSignals: new Map([['BTCUSDT', { ...signal, source: 'pipeline:rule_fallback', confidence: 82 }]]),
      liveExecutor, liveAvailableUsdt: 0,
    });
    assert.equal(calls, 0, res.actions.join(','));
    assert.equal(readPositions('live', dir).filter((row) => row.status === 'open').length, 0, res.actions.join(','));
    // paper 레인은 정상 진입한다.
    assert.equal(readPositions('paper', dir).filter((row) => row.status === 'open').length, 1, res.actions.join(','));
  });
});

test('실거래 자금 안전: 1회 주문 명목이 승인 상한(2만원 상당)을 넘으면 차단한다', async () => {
  await withTempDir(async (dir) => {
    const config = { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'BTCUSDT', capitalUsdt: 736.38 };
    let calls = 0;
    const liveExecutor = async () => { calls += 1; return { ok: true, orderId: 'live-1' }; };
    const res = await runFuturesWebGridMultiTick({
      nowMs: NOW, config, symbols: ['BTCUSDT'],
      tickers: new Map([['BTCUSDT', { price: 100, change24hPct: 0.5 }]]), dataDir: dir,
      pipelineSignals: new Map([['BTCUSDT', { ...signal, source: 'pipeline:rule_fallback', confidence: 82 }]]),
      liveExecutor, liveAvailableUsdt: 1_000_000, liveMaxOrderNotionalUsdt: 14.7,
    });
    assert.equal(calls, 0, res.actions.join(','));
    assert.ok(res.actions.some((a) => a.includes('live:open_blocked:BTCUSDT:ORDER_NOTIONAL_ABOVE_APPROVAL_CAP')), res.actions.join(','));
    assert.equal(readPositions('live', dir).filter((row) => row.status === 'open').length, 0, res.actions.join(','));
  });
});
