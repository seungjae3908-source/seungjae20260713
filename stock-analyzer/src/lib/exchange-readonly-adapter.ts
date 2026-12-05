/**
 * exchange-readonly-adapter.ts — CCXT류 거래소 클라이언트를 "읽기 전용"으로만 수용하는 안전 경계.
 *
 * 왜 필요한가(P2-OSS-POC-CCXT-QUANTSTATS):
 *   CCXT 는 편리하지만 createOrder/withdraw/transfer 같은 실행 권한까지 한 객체에 들어 있다.
 *   이 앱은 실거래·출금·자금 이동이 금지되어 있으므로, ccxt 인스턴스를 그대로 들고 다니면
 *   실수 한 줄로 주문이 나갈 수 있다. 그래서 시장 데이터 조회 기능만 노출하는 어댑터를 강제한다.
 *
 * 규칙:
 *   1) 어댑터가 주문/출금/이체/취소 계열 메서드를 하나라도 노출하면 즉시 거부한다.
 *   2) fetchOHLCV / fetchTicker / fetchMarkets 같은 조회 메서드만 허용한다.
 *   3) 거부 시 어떤 메서드가 문제인지 정확히 알려준다(조용한 통과 금지).
 */

export const EXCHANGE_READONLY_CONTRACT = 'app-exchange-readonly-adapter/v1';

export const FORBIDDEN_TRADING_METHODS = Object.freeze([
  'createOrder', 'createOrders', 'cancelOrder', 'cancelOrders', 'cancelAllOrders',
  'editOrder', 'fetchOpenOrders', 'fetchClosedOrders', 'fetchMyTrades', 'fetchPositions',
  'withdraw', 'deposit', 'transfer', 'setLeverage', 'setMarginMode', 'setPositionMode',
  'createMarketBuyOrder', 'createMarketSellOrder', 'createLimitBuyOrder', 'createLimitSellOrder',
  'privatePost', 'privateGet', 'fetchBalance',
]);

export const ALLOWED_READONLY_METHODS = Object.freeze(['fetchMarkets', 'fetchTicker', 'fetchTickers', 'fetchOHLCV']);

export type Candle = {
  timestamp: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
};

export type Ticker = { symbol: string; last: number | null; timestamp: number | null };

export type ReadOnlyExchangeAdapter = {
  readonly exchangeId: string;
  fetchMarkets: () => Promise<string[]>;
  fetchTicker: (symbol: string) => Promise<Ticker>;
  fetchOHLCV: (symbol: string, timeframe: string, since?: number, limit?: number) => Promise<Candle[]>;
};

export type AdapterCheck =
  | { ok: true; contract: typeof EXCHANGE_READONLY_CONTRACT; exchangeId: string }
  | { ok: false; contract: typeof EXCHANGE_READONLY_CONTRACT; reason: string; offending: string[] };

/**
 * 어떤 객체든 받아서 "읽기 전용으로 안전한가"를 판정한다.
 * ccxt 전체 클라이언트를 그대로 넘기면 거부된다(의도된 동작).
 */
export function assertReadOnlyAdapter(candidate: unknown): AdapterCheck {
  if (!candidate || typeof candidate !== 'object') {
    return { ok: false, contract: EXCHANGE_READONLY_CONTRACT, reason: 'ADAPTER_NOT_OBJECT', offending: [] };
  }
  const target = candidate as Record<string, unknown>;
  const offending = FORBIDDEN_TRADING_METHODS.filter((name) => typeof target[name] === 'function');
  if (offending.length > 0) {
    return { ok: false, contract: EXCHANGE_READONLY_CONTRACT, reason: 'TRADING_METHODS_EXPOSED', offending };
  }
  const missing = ALLOWED_READONLY_METHODS.filter((name) => name !== 'fetchTickers' && typeof target[name] !== 'function');
  if (missing.length > 0) {
    return { ok: false, contract: EXCHANGE_READONLY_CONTRACT, reason: `READONLY_METHODS_MISSING:${missing.join(',')}`, offending: missing };
  }
  const exchangeId = String((candidate as { exchangeId?: unknown }).exchangeId ?? '').trim();
  if (!exchangeId) {
    return { ok: false, contract: EXCHANGE_READONLY_CONTRACT, reason: 'EXCHANGE_ID_MISSING', offending: [] };
  }
  return { ok: true, contract: EXCHANGE_READONLY_CONTRACT, exchangeId };
}

/**
 * ccxt 인스턴스에서 조회 메서드만 뽑아 안전한 어댑터를 만든다.
 * ccxt 객체 자체는 보관하지 않는다(실행 권한이 새어나가지 않게).
 */
export function wrapReadOnly<T extends Record<string, unknown>>(exchangeId: string, client: T): ReadOnlyExchangeAdapter {
  const has = (name: string) => typeof client[name] === 'function';
  // 원본 클라이언트에 없는 기능은 "없는 채로" 노출한다 — 껍데기 함수로 가리면
  // 안전 검사(assertReadOnlyAdapter)가 정상 통과해 버려 조용한 실패가 된다.
  const adapter: Record<string, unknown> = { exchangeId };

  if (has('fetchMarkets')) {
    adapter.fetchMarkets = async () => {
      const markets = await (client.fetchMarkets as () => Promise<unknown>)();
      if (Array.isArray(markets)) return markets.map((entry) => String((entry as { symbol?: unknown })?.symbol ?? entry));
      return Object.keys((markets as Record<string, unknown>) ?? {});
    };
  }
  if (has('fetchTicker')) {
    adapter.fetchTicker = async (symbol: string) => {
      const ticker = await (client.fetchTicker as (value: string) => Promise<{ last?: unknown; timestamp?: unknown } | null>)(symbol) ?? null;
      return {
        symbol,
        last: Number.isFinite(Number(ticker?.last)) ? Number(ticker?.last) : null,
        timestamp: Number.isFinite(Number(ticker?.timestamp)) ? Number(ticker?.timestamp) : null,
      };
    };
  }
  if (has('fetchOHLCV')) {
    adapter.fetchOHLCV = async (symbol: string, timeframe: string, since?: number, limit?: number) => {
      const rows = await (client.fetchOHLCV as (...args: unknown[]) => Promise<unknown>)(symbol, timeframe, since, limit);
      if (!Array.isArray(rows)) return [];
      return rows
        .map((row) => {
          const [timestamp, open, high, low, close, volume] = row as unknown[];
          return {
            timestamp: Number(timestamp),
            open: Number(open),
            high: Number(high),
            low: Number(low),
            close: Number(close),
            volume: Number(volume),
          };
        })
        .filter((candle) => [candle.timestamp, candle.open, candle.high, candle.low, candle.close].every((value) => Number.isFinite(value)));
    };
  }
  return Object.freeze(adapter) as unknown as ReadOnlyExchangeAdapter;
}
