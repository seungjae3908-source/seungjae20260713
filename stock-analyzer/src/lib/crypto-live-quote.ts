/**
 * 코인 공개 웹소켓 실시간 시세 — 거래소 공개 채널만 구독한다(주문·계정 권한 없음).
 *
 * - 업비트 현물: wss://api.upbit.com/websocket/v1 (ticker, 바이너리 JSON)
 * - 비트겟 선물: wss://ws.bitget.com/v2/ws/public (USDT-FUTURES ticker)
 * 둘 다 브라우저가 거래소 공개 서버에 직접 붙는다. 우리 서버를 거치지 않으므로 부하가 늘지 않는다.
 * 화면 반영은 0.25초에 한 번으로 묶고(과도한 리렌더 방지), 20초 동안 시세가 없으면 값을 지운다(최신인 척하지 않는다).
 * 연결이 끊기면 1초→최대 15초 간격으로 다시 붙고, 탭이 숨겨지면 연결을 닫는다.
 */
import { useEffect, useState } from 'react';

export type CryptoLiveMarket = 'UPBIT' | 'BITGET';
export type CryptoLiveQuote = { price: number; changePercent: number | null; at: number };

const UPBIT_WS = 'wss://api.upbit.com/websocket/v1';
const BITGET_WS = 'wss://ws.bitget.com/v2/ws/public';
const FRAME_MS = 250;
const STALE_MS = 20_000;
const PING_MS = 25_000;

export function upbitMarketOf(symbol: string): string | null {
  const clean = symbol.trim().toUpperCase();
  if (!clean) return null;
  const market = clean.startsWith('KRW-') ? clean : `KRW-${clean}`;
  return /^KRW-[A-Z0-9]{2,12}$/.test(market) ? market : null;
}

export function bitgetSymbolOf(symbol: string): string | null {
  const clean = symbol.trim().toUpperCase();
  return /^[A-Z0-9]{2,20}USDT$/.test(clean) ? clean : null;
}

export function liveTargetOf(market: CryptoLiveMarket | null, symbol: string): string | null {
  if (market === 'UPBIT') return upbitMarketOf(symbol);
  if (market === 'BITGET') return bitgetSymbolOf(symbol);
  return null;
}

export function useCryptoLiveQuote(market: CryptoLiveMarket | null, symbol: string): CryptoLiveQuote | null {
  const target = liveTargetOf(market, symbol);
  const key = market && target ? `${market}:${target}` : null;
  const [quote, setQuote] = useState<CryptoLiveQuote | null>(null);

  useEffect(() => {
    if (!key || !market || !target) {
      setQuote(null);
      return;
    }
    setQuote(null);
    let closed = false;
    let socket: WebSocket | null = null;
    let retryTimer: number | null = null;
    let pingTimer: number | null = null;
    let staleTimer: number | null = null;
    let flushTimer: number | null = null;
    let attempt = 0;
    let lastPushed = 0;
    let pending: CryptoLiveQuote | null = null;
    let visible = typeof document === 'undefined' ? true : document.visibilityState === 'visible';

    const push = (next: CryptoLiveQuote) => {
      pending = next;
      const wait = FRAME_MS - (Date.now() - lastPushed);
      if (wait <= 0) {
        lastPushed = Date.now();
        const item = pending;
        pending = null;
        if (!closed) setQuote(item);
        return;
      }
      if (flushTimer == null) {
        flushTimer = window.setTimeout(() => {
          flushTimer = null;
          if (closed || !pending) return;
          lastPushed = Date.now();
          const item = pending;
          pending = null;
          setQuote(item);
        }, wait);
      }
    };
    const armStale = () => {
      if (staleTimer != null) window.clearTimeout(staleTimer);
      staleTimer = window.setTimeout(() => {
        staleTimer = null;
        if (!closed) setQuote(null);
      }, STALE_MS);
    };
    const closeSocket = () => {
      if (pingTimer != null) {
        window.clearInterval(pingTimer);
        pingTimer = null;
      }
      const current = socket;
      socket = null;
      if (current) {
        current.onopen = null;
        current.onmessage = null;
        current.onerror = null;
        current.onclose = null;
        try { current.close(); } catch { /* 이미 닫힘 */ }
      }
    };
    const retry = () => {
      if (closed || !visible || retryTimer != null) return;
      const delay = Math.min(1_000 * 2 ** Math.min(attempt, 4), 15_000);
      attempt += 1;
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        connect();
      }, delay);
    };
    const handleText = (text: string) => {
      if (!text || text === 'pong') return;
      let parsed: unknown;
      try { parsed = JSON.parse(text); } catch { return; }
      if (!parsed || typeof parsed !== 'object') return;
      const obj = parsed as Record<string, unknown>;
      if (market === 'UPBIT') {
        if (String(obj.code ?? '').toUpperCase() !== target) return;
        const price = Number(obj.trade_price);
        if (!Number.isFinite(price) || price <= 0) return;
        const rate = Number(obj.signed_change_rate);
        const stamp = Number(obj.trade_timestamp);
        push({ price, changePercent: Number.isFinite(rate) ? rate * 100 : null, at: Number.isFinite(stamp) && stamp > 0 ? stamp : Date.now() });
      } else {
        const rows = Array.isArray(obj.data) ? obj.data : [];
        const row = rows.find((item) => item != null && typeof item === 'object'
          && String((item as Record<string, unknown>).instId ?? '').toUpperCase() === target) as Record<string, unknown> | undefined;
        if (!row) return;
        const price = Number(row.lastPr ?? row.markPrice);
        if (!Number.isFinite(price) || price <= 0) return;
        const open = Number(row.open24h);
        const changePercent = Number.isFinite(open) && open > 0 ? ((price - open) / open) * 100 : null;
        push({ price, changePercent, at: Date.now() });
      }
      armStale();
    };
    const connect = () => {
      if (closed || !visible) return;
      closeSocket();
      let next: WebSocket;
      try {
        next = new WebSocket(market === 'UPBIT' ? UPBIT_WS : BITGET_WS);
      } catch {
        retry();
        return;
      }
      socket = next;
      if (market === 'UPBIT') next.binaryType = 'arraybuffer';
      next.onopen = () => {
        attempt = 0;
        armStale();
        if (market === 'UPBIT') {
          next.send(JSON.stringify([{ ticket: 'lsj-live' }, { type: 'ticker', codes: [target] }]));
        } else {
          next.send(JSON.stringify({ op: 'subscribe', args: [{ instType: 'USDT-FUTURES', channel: 'ticker', instId: target }] }));
          pingTimer = window.setInterval(() => {
            try { if (next.readyState === WebSocket.OPEN) next.send('ping'); } catch { /* 무시 */ }
          }, PING_MS);
        }
      };
      next.onmessage = (event: MessageEvent) => {
        const data: unknown = event.data;
        if (typeof data === 'string') {
          handleText(data);
          return;
        }
        if (data instanceof ArrayBuffer) {
          handleText(new TextDecoder().decode(data));
          return;
        }
        if (data && typeof (data as Blob).text === 'function') {
          void (data as Blob).text().then((text) => { if (!closed) handleText(text); }).catch(() => undefined);
        }
      };
      next.onerror = () => { /* onclose에서 재연결한다 */ };
      next.onclose = () => {
        if (pingTimer != null) {
          window.clearInterval(pingTimer);
          pingTimer = null;
        }
        if (!closed) retry();
      };
    };
    const onVisibility = () => {
      visible = document.visibilityState === 'visible';
      if (retryTimer != null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (visible) {
        attempt = 0;
        connect();
      } else {
        closeSocket();
        setQuote(null);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    connect();

    return () => {
      closed = true;
      document.removeEventListener('visibilitychange', onVisibility);
      if (retryTimer != null) window.clearTimeout(retryTimer);
      if (flushTimer != null) window.clearTimeout(flushTimer);
      if (staleTimer != null) window.clearTimeout(staleTimer);
      closeSocket();
    };
  }, [key, market, target]);

  return quote;
}
