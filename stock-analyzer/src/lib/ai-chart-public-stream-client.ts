import {
  AI_CHART_MAX_PENDING_EVENTS,
  aiChartStreamFreshness,
  buildAiChartPublicStreamSubscription,
  nextAiChartReconnectDelayMs,
  parseAiChartPublicStreamMessage,
  shouldFallbackToPolling,
  type AiChartPublicStreamMarket,
  type AiChartPublicStreamStatus,
  type AiChartPublicTradeEvent,
} from './ai-chart-public-stream.ts';

type TimerHandle = ReturnType<typeof setTimeout>;
type FrameHandle = number;

type WebSocketLike = Pick<WebSocket, 'readyState' | 'send' | 'close'> & {
  binaryType?: BinaryType;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
};

export type AiChartPublicStreamClientOptions = {
  market: AiChartPublicStreamMarket;
  symbol: string;
  socketFactory?: (url: string) => WebSocketLike;
  now?: () => number;
  setTimeoutFn?: (callback: () => void, delayMs: number) => TimerHandle;
  clearTimeoutFn?: (handle: TimerHandle) => void;
  requestAnimationFrameFn?: (callback: FrameRequestCallback) => FrameHandle;
  cancelAnimationFrameFn?: (handle: FrameHandle) => void;
  maxPendingEvents?: number;
  onStatus?: (status: AiChartPublicStreamStatus, reason: string) => void;
  onTrade?: (event: AiChartPublicTradeEvent) => void;
  onTrades?: (events: readonly AiChartPublicTradeEvent[]) => boolean | void;
  onDiagnostic?: (diagnostic: AiChartStreamDiagnostic) => void;
  /**
   * 재연결 등으로 끊긴 구간이 감지되면 호출된다(누락 캔들 복구용).
   * 이 콜백이 받은 [fromMs, toMs] 구간을 REST 로 다시 조회해 메우면 된다.
   */
  onGap?: (gap: { fromMs: number; toMs: number; gapMs: number }) => void;
  /** 이 시간 이상 벌어지면 누락 구간으로 본다(기본 90초 = 1분봉 1.5개). */
  gapThresholdMs?: number;
};

export type AiChartStreamDiagnostic = {
  status: AiChartPublicStreamStatus;
  reason: string;
  market: AiChartPublicStreamMarket;
  symbol: string;
  reconnectAttempts: number;
  connectedAtMs: number | null;
  lastEventAtMs: number | null;
  freshness: 'FRESH' | 'DELAYED' | 'STALE' | 'UNAVAILABLE';
  pendingEvents: number;
  maxPendingEvents: number;
  pendingRenderWork: 0 | 1;
  /** 재연결로 감지된 누락 구간 횟수(복구 대상). */
  gapCount?: number;
  lastGapFromMs?: number | null;
  lastGapToMs?: number | null;
};

export type AiChartPublicStreamClient = {
  start: () => void;
  stop: () => void;
  /** 수동 재시도: provider 쿨다운을 지우고 즉시 새 연결을 연다(중복 연결 없음). */
  restart: () => void;
  snapshot: () => AiChartStreamDiagnostic;
};

const MAX_RECONNECT_ATTEMPTS = 5;
// 핸드셰이크 단계(onopen 이전) 종료는 공급자 스로틀링(예: Upbit 429)을
// 증폭시키지 않도록 1회만 재시도하고, 그 뒤에는 REST polling 으로 전환한다.
const MAX_PREOPEN_RETRIES = 1;
const providerFallbackUntilMs = new Map<string, number>();

function defaultSocketFactory(url: string): WebSocketLike {
  if (typeof WebSocket === 'undefined') throw new Error('WEBSOCKET_UNAVAILABLE');
  return new WebSocket(url);
}

export function decodeAiChartWebSocketPayload(data: unknown): string {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data));
  if (ArrayBuffer.isView(data)) {
    return new TextDecoder().decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }
  return '';
}

export function createAiChartPublicStreamClient(
  options: AiChartPublicStreamClientOptions,
): AiChartPublicStreamClient {
  const subscription = buildAiChartPublicStreamSubscription({ market: options.market, symbol: options.symbol });
  const expectedSymbol = options.market === 'UPBIT'
    ? options.symbol.trim().toUpperCase().replace(/^KRW[-_:]?/, '')
    : options.symbol.trim().toUpperCase().replace(/[-_/]/g, '');
  const fallbackKey = `${options.market}:${expectedSymbol}`;
  const usesDefaultSocketFactory = options.socketFactory == null;
  const now = options.now ?? (() => Date.now());
  const setTimeoutFn = options.setTimeoutFn ?? ((callback, delayMs) => setTimeout(callback, delayMs));
  const clearTimeoutFn = options.clearTimeoutFn ?? ((handle) => clearTimeout(handle));
  const socketFactory = options.socketFactory ?? defaultSocketFactory;
  const maxPendingEvents = Math.max(1, Math.min(
    AI_CHART_MAX_PENDING_EVENTS,
    Math.trunc(options.maxPendingEvents ?? AI_CHART_MAX_PENDING_EVENTS),
  ));
  const requestFrame = options.requestAnimationFrameFn
    ?? (typeof requestAnimationFrame === 'function'
      ? (callback: FrameRequestCallback) => requestAnimationFrame(callback)
      : (callback: FrameRequestCallback) => setTimeoutFn(() => callback(now()), 16) as unknown as FrameHandle);
  const cancelFrame = options.cancelAnimationFrameFn
    ?? (typeof cancelAnimationFrame === 'function'
      ? (handle: FrameHandle) => cancelAnimationFrame(handle)
      : (handle: FrameHandle) => clearTimeoutFn(handle as unknown as TimerHandle));

  let socket: WebSocketLike | null = null;
  let status: AiChartPublicStreamStatus = 'DISCONNECTED';
  let statusReason = 'PUBLIC_STREAM';
  let stopped = true;
  let reconnectAttempts = 0;
  let connectedAtMs: number | null = null;
  let lastEventAtMs: number | null = null;
  let reconnectTimer: TimerHandle | null = null;
  let heartbeatTimer: TimerHandle | null = null;
  let watchdogTimer: TimerHandle | null = null;
  let connectTimer: TimerHandle | null = null;
  let pendingEvents: AiChartPublicTradeEvent[] = [];
  let flushFrame: FrameHandle | null = null;
  // 누락 구간(끊긴 동안 사라진 캔들) 감지 상태. 재연결 후 첫 이벤트에서 gap 을 계산한다.
  const gapThresholdMs = Math.max(1_000, Number(options.gapThresholdMs ?? 90_000));
  let gapCount = 0;
  let lastGap: { fromMs: number; toMs: number; gapMs: number } | null = null;

  const snapshot = (): AiChartStreamDiagnostic => ({
    status,
    reason: statusReason,
    market: options.market,
    symbol: options.symbol,
    reconnectAttempts,
    connectedAtMs,
    lastEventAtMs,
    freshness: aiChartStreamFreshness({ status, lastEventAtMs, nowMs: now(), staleAfterMs: subscription.staleAfterMs }),
    pendingEvents: pendingEvents.length,
    maxPendingEvents,
    pendingRenderWork: flushFrame == null ? 0 : 1,
    gapCount,
    lastGapFromMs: lastGap?.fromMs ?? null,
    lastGapToMs: lastGap?.toMs ?? null,
  });

  // Status/diagnostic hooks are observer sinks. A UI/telemetry consumer must
  // never gain transport control by throwing from a notification callback.
  const notifyStatus = (nextStatus: AiChartPublicStreamStatus, reason: string) => {
    try { options.onStatus?.(nextStatus, reason); } catch { /* isolate observer failure */ }
  };
  const notifyDiagnostic = (diagnostic: AiChartStreamDiagnostic) => {
    try { options.onDiagnostic?.(diagnostic); } catch { /* isolate observer failure */ }
  };
  const publish = (nextStatus: AiChartPublicStreamStatus, reason: string) => {
    status = nextStatus;
    statusReason = reason;
    notifyStatus(nextStatus, reason);
    notifyDiagnostic(snapshot());
  };
  const clearTimer = (handle: TimerHandle | null) => { if (handle != null) clearTimeoutFn(handle); };
  const clearRuntimeTimers = () => {
    clearTimer(connectTimer);
    clearTimer(heartbeatTimer);
    clearTimer(watchdogTimer);
    heartbeatTimer = null;
    watchdogTimer = null;
    connectTimer = null;
  };
  const clearPendingWork = () => {
    const frame = flushFrame;
    flushFrame = null;
    pendingEvents = [];
    if (frame != null) {
      try { cancelFrame(frame); } catch { /* teardown must continue fail-closed */ }
    }
  };
  const forceFallback = (reason: string) => {
    clearRuntimeTimers();
    clearPendingWork();
    clearTimer(reconnectTimer);
    reconnectTimer = null;
    connectedAtMs = null;
    const active = socket;
    socket = null;
    try { active?.close(1000, 'polling-fallback'); } catch { /* fail closed */ }
    if (
      usesDefaultSocketFactory
      && (reason === 'PREOPEN_CONNECTION_CLOSED'
        || reason === 'CONNECT_TIMEOUT'
        || reason === 'FIRST_EVENT_TIMEOUT'
        || reason === 'STREAM_STALE'
        || reason === 'STREAM_BUFFER_OVERFLOW'
        || reason === 'SUBSCRIBE_SEND_FAILED'
        || reason === 'HEARTBEAT_SEND_FAILED'
        || reason === 'PROTOCOL_FAILURE'
        || reason === 'RECONNECT_LIMIT_REACHED')
    ) {
      providerFallbackUntilMs.set(fallbackKey, now() + subscription.staleAfterMs * 2);
    }
    publish('FALLBACK_POLLING', reason);
  };
  const scheduleRuntimeTimer = (
    callback: () => void,
    delayMs: number,
    assign: (handle: TimerHandle) => void,
  ): boolean => {
    try {
      assign(setTimeoutFn(callback, delayMs));
      return true;
    } catch {
      forceFallback('PROTOCOL_FAILURE');
      return false;
    }
  };
  const scheduleHeartbeat = (): boolean => {
    clearTimer(heartbeatTimer);
    heartbeatTimer = null;
    return scheduleRuntimeTimer(() => {
      heartbeatTimer = null;
      if (
        stopped
        || !socket
        || connectedAtMs == null
        || status === 'DISCONNECTED'
        || status === 'FALLBACK_POLLING'
      ) return;
      try { socket.send(subscription.heartbeatPayload); }
      catch { forceFallback('HEARTBEAT_SEND_FAILED'); return; }
      scheduleHeartbeat();
    }, subscription.heartbeatIntervalMs, (handle) => { heartbeatTimer = handle; });
  };
  const scheduleWatchdog = (): boolean => {
    clearTimer(watchdogTimer);
    watchdogTimer = null;
    const cadence = Math.max(1_000, Math.min(5_000, subscription.staleAfterMs));
    return scheduleRuntimeTimer(() => {
      watchdogTimer = null;
      if (stopped || (status !== 'WAITING_FIRST_EVENT' && status !== 'LIVE_STREAM')) return;
      const currentNow = now();
      const firstEventOverdue = lastEventAtMs == null
        && connectedAtMs != null
        && Math.max(0, currentNow - connectedAtMs) > subscription.staleAfterMs * 2;
      const freshness = aiChartStreamFreshness({ status, lastEventAtMs, nowMs: currentNow, staleAfterMs: subscription.staleAfterMs });
      // 지연(DELAYED)과 수신 중단(STALE)을 구분해 화면에 전달한다.
      // STALE 은 곧 polling 전환이 뒤따르지만, 사용자에게는 "데이터 지연"과
      // "연결 끊김"을 다른 상태로 보여야 한다.
      if (freshness === 'STALE') notifyDiagnostic({ ...snapshot(), reason: 'STREAM_DATA_STALE' });
      if (firstEventOverdue || shouldFallbackToPolling({
        status,
        lastEventAtMs,
        nowMs: currentNow,
        staleAfterMs: subscription.staleAfterMs,
        reconnectAttempts,
      })) {
        forceFallback(firstEventOverdue ? 'FIRST_EVENT_TIMEOUT' : 'STREAM_STALE');
        return;
      }
      if (freshness === 'DELAYED') notifyDiagnostic({ ...snapshot(), reason: 'STREAM_DELAYED' });
      scheduleWatchdog();
    }, cadence, (handle) => { watchdogTimer = handle; });
  };

  const scheduleFlush = (expectedSocket: WebSocketLike) => {
    if (flushFrame != null) return;
    try {
      flushFrame = requestFrame(() => {
        flushFrame = null;
        if (stopped || socket !== expectedSocket || pendingEvents.length === 0) {
          pendingEvents = [];
          return;
        }

        const batch = pendingEvents;
        pendingEvents = [];
        let accepted = false;
        try {
          if (options.onTrades) {
            accepted = options.onTrades(batch) !== false;
          } else if (options.onTrade) {
            for (const event of batch) options.onTrade(event);
            accepted = true;
          }
        } catch {
          forceFallback('PROTOCOL_FAILURE');
          return;
        }
        if (!accepted) {
          notifyDiagnostic({ ...snapshot(), reason: 'STREAM_BATCH_REJECTED' });
          return;
        }

        const previousEventAtMs = lastEventAtMs;
        const batchMaxEventMs = Math.max(...batch.map((event) => event.eventTimeMs));
        lastEventAtMs = Math.max(previousEventAtMs ?? 0, batchMaxEventMs);
        // 끊긴 구간 복구: 이전 이벤트와 이번 이벤트 사이가 임계값보다 벌어졌으면 알린다.
        if (previousEventAtMs != null && batchMaxEventMs - previousEventAtMs > gapThresholdMs) {
          const gap = { fromMs: previousEventAtMs, toMs: batchMaxEventMs, gapMs: batchMaxEventMs - previousEventAtMs };
          gapCount += 1;
          lastGap = gap;
          notifyDiagnostic({ ...snapshot(), reason: 'STREAM_GAP_DETECTED' });
          try {
            options.onGap?.(gap);
          } catch {
            // 복구 콜백 실패가 스트림을 죽이면 안 된다(수신은 계속).
            notifyDiagnostic({ ...snapshot(), reason: 'STREAM_GAP_CALLBACK_FAILED' });
          }
        }
        reconnectAttempts = 0;
        if (status !== 'LIVE_STREAM') publish('LIVE_STREAM', 'FIRST_VALID_EVENT_ACCEPTED');
        else notifyDiagnostic({ ...snapshot(), reason: 'PUBLIC_TRADE_BATCH' });
      });
    } catch {
      flushFrame = null;
      forceFallback('PROTOCOL_FAILURE');
    }
  };

  const connect = () => {
    if (stopped || status === 'FALLBACK_POLLING') return;
    clearRuntimeTimers();
    clearPendingWork();
    connectedAtMs = null;
    publish(reconnectAttempts > 0 ? 'RECOVERING' : 'CONNECTING', reconnectAttempts > 0 ? 'RECONNECTING' : 'CONNECTING');

    let nextSocket: WebSocketLike;
    try { nextSocket = socketFactory(subscription.endpoint); }
    catch { forceFallback('WEBSOCKET_UNAVAILABLE'); return; }
    socket = nextSocket;
    try {
      if ('binaryType' in nextSocket) nextSocket.binaryType = 'arraybuffer';
    } catch {
      forceFallback('PROTOCOL_FAILURE');
      return;
    }
    if (!scheduleRuntimeTimer(() => {
      connectTimer = null;
      if (stopped || socket !== nextSocket || connectedAtMs != null) return;
      forceFallback('CONNECT_TIMEOUT');
    }, subscription.staleAfterMs, (handle) => { connectTimer = handle; })) return;

    nextSocket.onopen = () => {
      if (stopped || socket !== nextSocket) return;
      clearTimer(connectTimer);
      connectTimer = null;
      try { nextSocket.send(subscription.subscribePayload); }
      catch { forceFallback('SUBSCRIBE_SEND_FAILED'); return; }
      connectedAtMs = now();
      publish('WAITING_FIRST_EVENT', 'PUBLIC_STREAM_CONNECTED_WAITING_FOR_DATA');
      if (!scheduleHeartbeat()) return;
      scheduleWatchdog();
    };

    nextSocket.onmessage = (message) => {
      if (stopped || socket !== nextSocket) return;
      const raw = decodeAiChartWebSocketPayload(message.data);
      if (!raw) {
        notifyDiagnostic({ ...snapshot(), reason: 'UNSUPPORTED_MESSAGE_PAYLOAD' });
        return;
      }
      const events = parseAiChartPublicStreamMessage(options.market, raw, now())
        .filter((event) => event.market === options.market && event.symbol === expectedSymbol);
      if (!events.length) return;
      if (pendingEvents.length + events.length > maxPendingEvents) {
        forceFallback('STREAM_BUFFER_OVERFLOW');
        return;
      }
      pendingEvents.push(...events);
      scheduleFlush(nextSocket);
    };

    nextSocket.onerror = () => {
      if (stopped || socket !== nextSocket) return;
      notifyDiagnostic({ ...snapshot(), reason: 'SOCKET_ERROR' });
    };
    nextSocket.onclose = () => {
      if (stopped || socket !== nextSocket) return;
      const opened = connectedAtMs != null;
      socket = null;
      clearRuntimeTimers();
      clearPendingWork();
      connectedAtMs = null;
      if (stopped || status === 'FALLBACK_POLLING') return;
      // onopen 이전 종료는 설립된 스트림의 단절이 아니라 핸드셰이크 거부다.
      // 일시적 네트워크 실패는 1회만 백오프 재시도로 회복을 시도하고,
      // 연속 실패는 공급자 스로틀링(예: Upbit 429) 증폭을 피하기 위해
      // REST polling 으로 전환한다.
      if (!opened) {
        if (reconnectAttempts < MAX_PREOPEN_RETRIES) {
          reconnectAttempts += 1;
          publish('RECOVERING', 'PREOPEN_CONNECTION_CLOSED');
          clearTimer(reconnectTimer);
          reconnectTimer = null;
          scheduleRuntimeTimer(
            () => { reconnectTimer = null; connect(); },
            nextAiChartReconnectDelayMs(reconnectAttempts - 1),
            (handle) => { reconnectTimer = handle; },
          );
          return;
        }
        forceFallback('PREOPEN_CONNECTION_CLOSED');
        return;
      }
      reconnectAttempts += 1;
      if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) { forceFallback('RECONNECT_LIMIT_REACHED'); return; }
      publish('RECOVERING', 'SOCKET_CLOSED');
      clearTimer(reconnectTimer);
      reconnectTimer = null;
      scheduleRuntimeTimer(
        () => { reconnectTimer = null; connect(); },
        nextAiChartReconnectDelayMs(reconnectAttempts - 1),
        (handle) => { reconnectTimer = handle; },
      );
    };
  };

  return {
    start: () => {
      if (!stopped) return;
      stopped = false;
      reconnectAttempts = 0;
      connectedAtMs = null;
      lastEventAtMs = null;
      status = 'DISCONNECTED';
      statusReason = 'PUBLIC_STREAM';
      if (usesDefaultSocketFactory) {
        const fallbackUntilMs = providerFallbackUntilMs.get(fallbackKey) ?? 0;
        if (fallbackUntilMs > now()) {
          publish('FALLBACK_POLLING', 'PROVIDER_FALLBACK_COOLDOWN');
          return;
        }
        providerFallbackUntilMs.delete(fallbackKey);
      }
      connect();
    },
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearRuntimeTimers();
      clearPendingWork();
      clearTimer(reconnectTimer);
      reconnectTimer = null;
      connectedAtMs = null;
      const active = socket;
      socket = null;
      try { active?.close(1000, 'client-stop'); } catch { /* idempotent teardown */ }
      publish('DISCONNECTED', 'CLIENT_STOPPED');
    },
    restart: () => {
      // 이미 정리된(unmount) 클라이언트는 되살리지 않는다.
      if (stopped) return;
      // 수동 재시도는 provider 쿨다운을 무시하고 즉시 1회 연결한다.
      // 기존 소켓/타이머를 먼저 비우므로 중복 연결이 생기지 않는다.
      providerFallbackUntilMs.delete(fallbackKey);
      clearRuntimeTimers();
      clearPendingWork();
      clearTimer(reconnectTimer);
      reconnectTimer = null;
      const active = socket;
      socket = null;
      connectedAtMs = null;
      try { active?.close(1000, 'client-restart'); } catch { /* fail closed */ }
      reconnectAttempts = 0;
      // connect() 는 FALLBACK_POLLING 상태에서 재진입을 막는다(중복 연결 가드).
      // 수동 재시도는 그 가드를 통과할 수 있도록 상태를 초기화한 뒤 연결한다.
      status = 'DISCONNECTED';
      statusReason = 'PUBLIC_STREAM';
      connect();
    },
    snapshot,
  };
}
