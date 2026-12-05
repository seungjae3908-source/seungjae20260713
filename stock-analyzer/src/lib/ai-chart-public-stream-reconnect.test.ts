import test from 'node:test';
import assert from 'node:assert/strict';

import { createAiChartPublicStreamClient } from './ai-chart-public-stream-client.ts';
import { fetchUnifiedChartData, UnifiedChartDataError } from './unified-chart-data.ts';

type Frame = (time: number) => void;

function createHarness(extra: Record<string, unknown> = {}) {
  let nowMs = 1_700_000_000_000;
  let seq = 0;
  const timers: Array<{ handle: number; at: number; run: () => void; cancelled: boolean }> = [];
  const frames: Array<Frame | null> = [];
  const statuses: Array<[string, string]> = [];
  const diagnostics: string[] = [];
  const trades: Array<{ eventTimeMs: number }> = [];
  const gaps: Array<{ fromMs: number; toMs: number; gapMs: number }> = [];

  const sockets: Array<ReturnType<typeof createSocket>> = [];
  function createSocket(url: string) {
    return {
      url,
      readyState: 0,
      sent: [] as string[],
      closed: false,
      closeCode: null as number | null,
      onopen: null as ((event: Event) => void) | null,
      onmessage: null as ((event: MessageEvent) => void) | null,
      onerror: null as ((event: Event) => void) | null,
      onclose: null as ((event: CloseEvent) => void) | null,
      send(payload: string) { this.sent.push(payload); },
      close(code?: number) { this.closed = true; this.closeCode = code ?? null; },
      open() { this.readyState = 1; this.onopen?.({} as Event); },
      message(data: string) { this.onmessage?.({ data } as MessageEvent); },
      error() { this.onerror?.({} as Event); },
      serverClose(code = 1006) { this.readyState = 3; this.onclose?.({ code } as CloseEvent); },
    };
  }

  const client = createAiChartPublicStreamClient({
    market: 'UPBIT',
    symbol: 'BTC',
    now: () => nowMs,
    setTimeoutFn: (callback, delayMs) => {
      const handle = ++seq;
      timers.push({ handle, at: nowMs + delayMs, run: callback, cancelled: false });
      return handle as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeoutFn: (handle) => {
      const found = timers.find((timer) => timer.handle === (handle as unknown as number));
      if (found) found.cancelled = true;
    },
    requestAnimationFrameFn: (callback) => {
      frames.push(callback as Frame);
      return frames.length;
    },
    cancelAnimationFrameFn: (handle) => {
      frames[(handle as unknown as number) - 1] = null;
    },
    socketFactory: (url) => {
      const socket = createSocket(url);
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
    ...extra,
    onGap: (gap) => { gaps.push(gap); },
    ...extra,
    onStatus: (status, reason) => { statuses.push([status, reason]); },
    onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic.reason); },
    onTrades: (events) => { trades.push(...events); return true; },
  });

  const advance = (ms: number) => {
    const target = nowMs + ms;
    for (;;) {
      const due = timers
        .filter((timer) => !timer.cancelled && timer.at <= target)
        .sort((left, right) => left.at - right.at)[0];
      if (!due) break;
      due.cancelled = true;
      nowMs = due.at;
      due.run();
    }
    nowMs = target;
  };
  const flushFrames = () => {
    const queued = frames.splice(0);
    for (const frame of queued) frame?.(nowMs);
  };
  const tradeMessage = (options: { id?: string; ts?: number; price?: number } = {}) => JSON.stringify({
    type: 'trade',
    code: 'KRW-BTC',
    trade_timestamp: options.ts ?? nowMs,
    trade_price: options.price ?? 100,
    trade_volume: 0.5,
    ask_bid: 'BID',
    sequential_id: options.id ?? '1',
  });
  const lastStatus = () => statuses.at(-1)?.[0] ?? null;
  const lastReason = () => statuses.at(-1)?.[1] ?? null;

  return { client, sockets, statuses, diagnostics, trades, gaps, advance, flushFrames, tradeMessage, lastStatus, lastReason, now: () => nowMs };
}

test('시나리오1: 최초 연결 성공 → WAITING_FIRST_EVENT → LIVE_STREAM', () => {
  const h = createHarness();
  h.client.start();
  assert.equal(h.sockets.length, 1);
  assert.equal(h.lastStatus(), 'CONNECTING');
  assert.equal(h.sockets[0].url.includes('upbit'), true);

  h.sockets[0].open();
  assert.equal(h.lastStatus(), 'WAITING_FIRST_EVENT');
  assert.match(h.sockets[0].sent[0], /"type":"trade"/u);

  h.sockets[0].message(h.tradeMessage({ ts: h.now() }));
  h.flushFrames();
  assert.equal(h.lastStatus(), 'LIVE_STREAM');
  assert.equal(h.trades.length, 1);
  assert.equal(h.client.snapshot().lastEventAtMs, h.now());
  assert.equal(h.client.snapshot().reconnectAttempts, 0);
});

test('시나리오2: 최초 연결 실패는 1회 백오프 재시도 후 REST polling 으로 전환', () => {
  const h = createHarness();
  h.client.start();
  h.sockets[0].serverClose();
  assert.equal(h.lastStatus(), 'RECOVERING');
  assert.equal(h.lastReason(), 'PREOPEN_CONNECTION_CLOSED');

  h.advance(1_000);
  assert.equal(h.sockets.length, 2, '핸드셰이크 실패는 1회만 재시도한다');

  h.sockets[1].serverClose();
  assert.equal(h.lastStatus(), 'FALLBACK_POLLING');
  h.advance(120_000);
  assert.equal(h.sockets.length, 2, '연속 핸드셰이크 실패는 재시도를 증폭하지 않는다');
});

test('시나리오3: 연결 도중 네트워크 단절 → RECOVERING → 자동 재연결', () => {
  const h = createHarness();
  h.client.start();
  h.sockets[0].open();
  h.sockets[0].message(h.tradeMessage({ ts: h.now() }));
  h.flushFrames();
  assert.equal(h.lastStatus(), 'LIVE_STREAM');

  h.sockets[0].serverClose(1006);
  assert.equal(h.lastStatus(), 'RECOVERING');
  assert.equal(h.lastReason(), 'SOCKET_CLOSED');

  h.advance(1_000);
  assert.equal(h.sockets.length, 2, '지수 백오프 뒤 새 연결을 연다');
});

test('시나리오4: 서버가 연결을 종료해도 동일하게 재연결한다', () => {
  const h = createHarness();
  h.client.start();
  h.sockets[0].open();
  h.sockets[0].serverClose(1000);
  assert.equal(h.lastStatus(), 'RECOVERING');
  h.advance(1_000);
  assert.equal(h.sockets.length, 2);
  h.sockets[0].error();
  assert.equal(h.lastStatus(), 'RECOVERING', '갱신 중 이벤트 오류가 상태를 깨지 않는다');
});

test('시나리오5: 1차 재연결 실패 후 성공하면 재시도 횟수가 초기화된다', () => {
  const h = createHarness();
  h.client.start();
  h.sockets[0].open();
  h.sockets[0].serverClose();
  h.advance(1_000);

  // 1차 재연결: 연결은 열렸다가 다시 끊긴 경우 → 다음 백오프(2s)
  h.sockets[1].open();
  h.sockets[1].serverClose();
  assert.equal(h.client.snapshot().reconnectAttempts, 2);
  h.advance(2_000);

  h.sockets[2].open();
  assert.equal(h.lastStatus(), 'WAITING_FIRST_EVENT');
  h.sockets[2].message(h.tradeMessage({ ts: h.now(), id: '2' }));
  h.flushFrames();
  assert.equal(h.lastStatus(), 'LIVE_STREAM');
  assert.equal(h.client.snapshot().reconnectAttempts, 0, '성공 시 재시도 횟수 초기화');
});

test('시나리오6: 연속 재연결 실패는 최대 횟수에서 멈추고 polling 으로 전환', () => {
  const h = createHarness();
  h.client.start();
  h.sockets[0].open();

  const delays = [1_000, 2_000, 4_000, 8_000, 16_000];
  for (let attempt = 0; attempt < 5; attempt += 1) {
    h.sockets.at(-1).serverClose();
    if (h.lastStatus() === 'FALLBACK_POLLING') break;
    h.advance(delays[attempt]);
    h.sockets.at(-1).open();
  }

  assert.equal(h.lastStatus(), 'FALLBACK_POLLING');
  assert.equal(h.lastReason(), 'RECONNECT_LIMIT_REACHED');
  const socketCount = h.sockets.length;
  h.advance(300_000);
  assert.equal(h.sockets.length, socketCount, '상한 도달 뒤에는 새 연결을 만들지 않는다');
});

test('시나리오9: 수신 중단은 DELAYED 와 STALE 로 구분되고 polling 으로 전환', () => {
  const h = createHarness();
  h.client.start();
  h.sockets[0].open();
  h.sockets[0].message(h.tradeMessage({ ts: h.now() }));
  h.flushFrames();

  h.advance(50_000);
  assert.ok(h.diagnostics.includes('STREAM_DELAYED'), '지연 진단이 필요하다');
  assert.equal(h.lastStatus(), 'LIVE_STREAM');

  h.advance(50_000);
  assert.ok(h.diagnostics.includes('STREAM_DATA_STALE'), '수신 중단(STALE)을 지연과 구분한다');
  assert.equal(h.lastStatus(), 'FALLBACK_POLLING');
  assert.equal(h.lastReason(), 'STREAM_STALE');
});

test('시나리오10: 재연결 중 중복 연결이 생기지 않는다', () => {
  const h = createHarness();
  h.client.start();
  h.sockets[0].open();
  h.sockets[0].serverClose();
  h.advance(999);
  assert.equal(h.sockets.length, 1, '백오프 대기 중에는 새 연결을 만들지 않는다');
  h.advance(1);
  assert.equal(h.sockets.length, 2);

  // 끊긴 이전 소켓의 늦은 close 이벤트는 무시된다.
  h.sockets[0].serverClose();
  assert.equal(h.client.snapshot().status, 'RECOVERING');
  assert.equal(h.sockets.length, 2);
});

test('시나리오10b: 수동 재시도는 쿨다운을 지우고 정확히 1개 연결만 연다', () => {
  const h = createHarness();
  h.client.start();
  h.sockets[0].open();
  h.sockets[0].serverClose();
  for (let attempt = 0; attempt < 6 && h.lastStatus() !== 'FALLBACK_POLLING'; attempt += 1) {
    h.advance(30_000);
    const current = h.sockets.at(-1);
    if (current && h.lastStatus() !== 'FALLBACK_POLLING') {
      current.open();
      current.serverClose();
    }
  }
  assert.equal(h.lastStatus(), 'FALLBACK_POLLING');

  const before = h.sockets.length;
  h.client.restart();
  assert.equal(h.sockets.length, before + 1, '수동 재시도는 연결 1개만 만든다');
  assert.equal(h.lastStatus(), 'CONNECTING');
  assert.equal(h.client.snapshot().reconnectAttempts, 0);
});

test('시나리오11: unmount(stop) 후 연결과 모든 타이머가 정리된다', () => {
  const h = createHarness();
  h.client.start();
  h.sockets[0].open();
  h.sockets[0].message(h.tradeMessage({ ts: h.now() }));
  h.flushFrames();

  h.client.stop();
  assert.equal(h.lastStatus(), 'DISCONNECTED');
  assert.equal(h.sockets[0].closed, true);
  const socketCount = h.sockets.length;
  h.advance(600_000);
  assert.equal(h.sockets.length, socketCount, '정리 후에는 새 연결이 없다');
  assert.equal(h.client.snapshot().status, 'DISCONNECTED');

  h.client.restart();
  assert.equal(h.sockets.length, socketCount, 'unmount 뒤 restart 는 되살리지 않는다');
});

test('시나리오12: 복구 후 실시간 수신이 재개되고 최신 시각이 갱신된다', () => {
  const h = createHarness();
  h.client.start();
  h.sockets[0].open();
  h.sockets[0].message(h.tradeMessage({ ts: h.now(), id: '1' }));
  h.flushFrames();
  const firstAt = h.client.snapshot().lastEventAtMs;

  h.sockets[0].serverClose();
  h.advance(1_000);
  h.sockets[1].open();
  h.sockets[1].message(h.tradeMessage({ ts: h.now(), id: '2' }));
  h.flushFrames();

  assert.equal(h.lastStatus(), 'LIVE_STREAM');
  assert.equal(h.trades.length, 2);
  const secondAt = h.client.snapshot().lastEventAtMs;
  assert.ok(firstAt != null && secondAt != null && secondAt >= firstAt);
});

test('시나리오7: 차트 REST 401/403 은 인증·권한 오류로 분류된다', async () => {
  const unauthorized = await fetchUnifiedChartData({
    market: 'UPBIT',
    symbol: 'BTC',
    timeframe: '5m',
    fetcher: async () => new Response(JSON.stringify({ message: 'login required' }), { status: 401 }),
  }).then(() => null, (error: unknown) => error);
  assert.ok(unauthorized instanceof UnifiedChartDataError);
  assert.equal(unauthorized.kind, 'unauthorized');
  assert.equal(unauthorized.retryable, false);

  const forbidden = await fetchUnifiedChartData({
    market: 'UPBIT',
    symbol: 'BTC',
    timeframe: '5m',
    fetcher: async () => new Response(JSON.stringify({ message: 'forbidden' }), { status: 403 }),
  }).then(() => null, (error: unknown) => error);
  assert.ok(forbidden instanceof UnifiedChartDataError);
  assert.equal(forbidden.kind, 'forbidden');
});

test('시나리오8: 차트 REST 5xx 는 서버 오류로 분류되고 재시도 가능하다', async () => {
  const server = await fetchUnifiedChartData({
    market: 'UPBIT',
    symbol: 'BTC',
    timeframe: '5m',
    fetcher: async () => new Response('upstream down', { status: 503 }),
  }).then(() => null, (error: unknown) => error);
  assert.ok(server instanceof UnifiedChartDataError);
  assert.equal(server.kind, 'server');
  assert.equal(server.retryable, true);
});

test('화면 계약: 재연결 버튼·마지막 수신 시각·인증 오류 구분이 실제 화면 코드에 있다', async () => {
  const { readFile } = await import('node:fs/promises');
  const page = await readFile(new URL('../components/unified-analysis-chart.tsx', import.meta.url), 'utf8');
  assert.match(page, /data-testid="chart-stream-retry"/u);
  assert.match(page, /streamClientRef\.current\?\.restart\(\)/u);
  assert.match(page, /data-testid="chart-stream-last-event"/u);
  assert.match(page, /data-testid=\{chartAuthBlocked \? 'chart-auth-required' : 'chart-error-state'\}/u);
  assert.match(page, /chartErrorKind === 'unauthorized'/u);
  // RECOVERING 에서 REST refetch 를 걸면 클라이언트가 재생성되어 재시도 상한이
  // 초기화되는 무한 루프가 된다. 그 경로가 다시 들어오지 않도록 고정한다.
  const recoveringIndex = page.indexOf("if (status === 'RECOVERING')");
  const block = page.slice(recoveringIndex, page.indexOf("setRealtimeHealth({", recoveringIndex));
  assert.equal(block.includes('requestRecovery'), false, 'RECOVERING 에서 refetch 하면 안 된다');
});


test('시나리오13: 재연결 후 첫 이벤트가 임계 간격을 넘으면 누락 구간 복구 콜백이 발생한다', () => {
  const h = createHarness({ gapThresholdMs: 1_000 });
  h.client.start();
  h.sockets[0].open();
  h.sockets[0].message(h.tradeMessage({ ts: h.now() }));
  h.flushFrames();
  assert.equal(h.lastStatus(), 'LIVE_STREAM');
  const firstEventMs = h.trades.at(-1)!.eventTimeMs;

  // 네트워크 단절 → 백오프 → 재연결
  h.sockets[0].serverClose(1006);
  h.advance(1_000);
  assert.equal(h.sockets.length, 2);
  h.sockets[1].open();

  // 끊긴 동안 사라진 구간(5초)을 건너뛴 첫 이벤트
  h.advance(5_000);
  h.sockets[1].message(h.tradeMessage({ id: '2', ts: h.now() }));
  h.flushFrames();

  assert.equal(h.gaps.length, 1, '누락 구간이 정확히 1회 보고되어야 한다');
  assert.equal(h.gaps[0].fromMs, firstEventMs);
  assert.equal(h.gaps[0].toMs, h.now());
  assert.equal(h.gaps[0].gapMs, h.now() - firstEventMs);
  assert.ok(h.diagnostics.includes('STREAM_GAP_DETECTED'));
  assert.equal(h.lastStatus(), 'LIVE_STREAM', '복구 보고 후에도 수신은 계속된다');
});

test('시나리오14: 연속 수신(간격 이하)에는 누락 구간 콜백이 발생하지 않는다', () => {
  const h = createHarness({ gapThresholdMs: 5_000 });
  h.client.start();
  h.sockets[0].open();
  let ts = h.now();
  h.sockets[0].message(h.tradeMessage({ ts }));
  h.flushFrames();
  for (let i = 0; i < 4; i += 1) {
    h.advance(1_000);
    ts = h.now();
    h.sockets[0].message(h.tradeMessage({ id: String(i + 2), ts }));
    h.flushFrames();
  }
  assert.deepEqual(h.gaps, [], '정상 수신 구간에서는 복구 콜백이 없어야 한다');
  assert.equal(h.trades.length, 5);
});

test('시나리오15: onGap 콜백이 예외를 던져도 스트림은 LIVE_STREAM 을 유지한다', () => {
  const h = createHarness({
    gapThresholdMs: 1_000,
    onGap: () => { throw new Error('backfill_exploded'); },
  });
  h.client.start();
  h.sockets[0].open();
  h.sockets[0].message(h.tradeMessage({ ts: h.now() }));
  h.flushFrames();

  h.sockets[0].serverClose(1006);
  h.advance(1_000);
  h.sockets[1].open();
  h.advance(3_000);
  h.sockets[1].message(h.tradeMessage({ id: '2', ts: h.now() }));
  h.flushFrames();

  assert.ok(h.diagnostics.includes('STREAM_GAP_CALLBACK_FAILED'), '콜백 실패가 진단에 남는다');
  assert.equal(h.lastStatus(), 'LIVE_STREAM', '복구 콜백 실패가 수신을 죽이면 안 된다');
});
