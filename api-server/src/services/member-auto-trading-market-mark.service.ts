import MarketDataService from './market-data.service';
import { getFuturesMarketSnapshot } from './futures-market-data.service';
import { exitMarkMaxAgeMs } from './member-auto-trading-exit-session.service';

export type MemberAutoTradingMarket =
  | 'KR_STOCK' | 'US_STOCK' | 'CRYPTO_SPOT' | 'CRYPTO_FUTURES';

export type MemberAutoTradingMarketMark = Readonly<{
  market: MemberAutoTradingMarket;
  symbol: string;
  price: number;
  observedAt: string;
  source: string;
}>;

type StockQuoteReader = (symbol: string) => Promise<Record<string, unknown>>;
// 시세 I/O 는 반드시 시간 상한을 가져야 한다. 상한이 없으면 한 번의 응답 없는
// 연결이 백그라운드 워커 tick 본문을 영구히 붙잡아, 이후 tick 이 전부
// overlapSkipped 로 조용히 멈춘다(실측 12/13 11:00 워커 정지, 재기동만이 복구).
export const MEMBER_MARK_READ_TIMEOUT_MS = 8_000;

function withDeadline<T>(work: Promise<T>, timeoutMs: number, code: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    // unref 하지 않는다: 대기 중인 상한 타이머가 유일한 핸들이면 Node 가
    // 이벤트 루프를 비우고 프로세스/테스트를 먼저 끝내 버린다.
    timer = setTimeout(() => reject(new Error(code)), timeoutMs);
  });
  return Promise.race([work, timeout]).finally(() => { if (timer) clearTimeout(timer); }) as Promise<T>;
}
type FuturesSnapshotReader = (symbol: string) => Promise<{
  price: number | null;
  markPrice: number | null;
  updatedAt: string;
  source: string;
  isDelayed: boolean;
}>;

export type MemberAutoTradingMarketMarkDependencies = {
  stockQuoteReader?: StockQuoteReader;
  futuresSnapshotReader?: FuturesSnapshotReader;
  fetchImpl?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
};

function finitePositive(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function observedAt(value: unknown, now: Date, maximumAgeMs: number) {
  const parsed = Date.parse(String(value ?? ''));
  if (!Number.isFinite(parsed)) throw new Error('BACKGROUND_EXIT_MARK_TIMESTAMP_REQUIRED');
  if (parsed > now.getTime() + 5_000) throw new Error('BACKGROUND_EXIT_MARK_FROM_FUTURE');
  if (now.getTime() - parsed > maximumAgeMs) throw new Error('BACKGROUND_EXIT_MARK_STALE');
  return new Date(parsed).toISOString();
}

function upbitMarket(symbol: string) {
  const clean = symbol.trim().toUpperCase();
  if (/^KRW-[A-Z0-9]{1,20}$/u.test(clean)) return clean;
  if (/^[A-Z0-9]{1,20}$/u.test(clean)) return `KRW-${clean}`;
  throw new Error('BACKGROUND_EXIT_UPBIT_SYMBOL_INVALID');
}

export function createMemberAutoTradingMarketMarkReader(
  dependencies: MemberAutoTradingMarketMarkDependencies = {},
) {
  const stockQuoteReader: StockQuoteReader = dependencies.stockQuoteReader
    ?? (async (symbol) => MarketDataService.getQuote(symbol) as unknown as Record<string, unknown>);
  const futuresSnapshotReader = dependencies.futuresSnapshotReader ?? getFuturesMarketSnapshot;
  const fetchImpl = dependencies.fetchImpl ?? fetch;
  const now = dependencies.now ?? (() => new Date());
  const timeoutMs = dependencies.timeoutMs ?? MEMBER_MARK_READ_TIMEOUT_MS;

  return async function readMark(
    market: MemberAutoTradingMarket,
    symbol: string,
  ): Promise<MemberAutoTradingMarketMark> {
    const cleanSymbol = symbol.trim().toUpperCase();
    if (!cleanSymbol) throw new Error('BACKGROUND_EXIT_MARK_SYMBOL_REQUIRED');
    const clock = now();
    // 시장별 신선도 한계(env 로 조정 가능). 고정 60초/30초 하드코딩을 없앤다.
    const markMaxAgeMs = exitMarkMaxAgeMs(market);

    if (market === 'KR_STOCK' || market === 'US_STOCK') {
      const quote = await withDeadline(stockQuoteReader(cleanSymbol), timeoutMs, 'BACKGROUND_EXIT_STOCK_QUOTE_TIMEOUT');
      const price = finitePositive(quote.price);
      if (price == null) throw new Error('BACKGROUND_EXIT_STOCK_PRICE_REQUIRED');
      return Object.freeze({
        market,
        symbol: cleanSymbol,
        price,
        observedAt: observedAt(quote.updatedAt, clock, markMaxAgeMs),
        source: String(quote.source ?? 'market-data-service'),
      });
    }

    if (market === 'CRYPTO_SPOT') {
      const providerMarket = upbitMarket(cleanSymbol);
      const url = new URL('https://api.upbit.com/v1/ticker');
      url.searchParams.set('markets', providerMarket);
      const response = await withDeadline(
        fetchImpl(url, { method: 'GET', headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) }),
        timeoutMs, 'BACKGROUND_EXIT_UPBIT_MARK_TIMEOUT');
      if (!response.ok) throw new Error('BACKGROUND_EXIT_UPBIT_MARK_UNAVAILABLE');
      const rows = await withDeadline(response.json() as Promise<unknown>, timeoutMs, 'BACKGROUND_EXIT_UPBIT_MARK_TIMEOUT');
      const row = Array.isArray(rows) && rows[0] && typeof rows[0] === 'object'
        ? rows[0] as Record<string, unknown>
        : null;
      const price = finitePositive(row?.trade_price);
      const timestamp = Number(row?.timestamp);
      if (price == null || !Number.isFinite(timestamp) || timestamp <= 0) {
        throw new Error('BACKGROUND_EXIT_UPBIT_MARK_INVALID');
      }
      return Object.freeze({
        market,
        symbol: cleanSymbol.replace(/^KRW-/u, ''),
        price,
        observedAt: observedAt(new Date(timestamp).toISOString(), clock, markMaxAgeMs),
        source: 'upbit-public-ticker',
      });
    }

    const snapshot = await withDeadline(futuresSnapshotReader(cleanSymbol), timeoutMs, 'BACKGROUND_EXIT_BITGET_MARK_TIMEOUT');
    const price = finitePositive(snapshot.markPrice ?? snapshot.price);
    if (price == null || snapshot.isDelayed) throw new Error('BACKGROUND_EXIT_BITGET_MARK_UNAVAILABLE');
    return Object.freeze({
      market,
      symbol: cleanSymbol,
      price,
      observedAt: observedAt(snapshot.updatedAt, clock, markMaxAgeMs),
      source: snapshot.source || 'bitget-public-v2',
    });
  };
}

export const readMemberAutoTradingMarketMark = createMemberAutoTradingMarketMarkReader();
