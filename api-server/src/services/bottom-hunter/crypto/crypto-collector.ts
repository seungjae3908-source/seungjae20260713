/**
 * Bottom Hunter CRYPTO ULTIMATE — 공개 데이터 수집기(읽기 전용, API 키 없음).
 *
 * - Upbit: market/all, ticker, orderbook, candles(days/minutes), trades/ticks(체결 방향 포함).
 * - Bitget: mix/market/contracts, tickers, merge-depth, candles/history-candles, fills, open-interest, current-fund-rate.
 * - 주문·취소·정정·이체·출금 등 거래 관련 엔드포인트는 호출하지 않는다(executionAuthority=NONE).
 * - 실패한 종목은 건너뛰고 실패 목록에 남긴다. 가짜 값/0 대체는 하지 않는다.
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  CRYPTO_MARKET_CONFIG, CRYPTO_PARAMS_VERSION, CRYPTO_TF_MS,
  type CryptoMarket, type CryptoTimeframe,
} from './crypto-config';
import {
  CRYPTO_CANDLE_SCHEMA, CRYPTO_DERIVATIVES_SCHEMA, CRYPTO_FLOW_SCHEMA, CRYPTO_ORDERBOOK_SCHEMA,
  CRYPTO_UNIVERSE_SCHEMA, appendJsonlLine, cryptoCandlePath, cryptoDerivativesPath, cryptoFlowPath,
  cryptoOrderbookPath, cryptoUniverseDailyPath, cryptoUniversePath, readCryptoCandles, readJsonFile,
  writeJsonAtomic,
  type CryptoCandle, type CryptoCandleFile, type CryptoDerivativesSnapshot, type CryptoFlowBar,
  type CryptoOrderbookFile, type CryptoOrderbookSnapshot, type CryptoUniverseEntry, type CryptoUniverseSnapshot,
} from './crypto-data';
import { estimateOrderbook, type OrderbookLevel } from './crypto-indicators';
import { evaluateLiquidity, summarizeUniverseMarket } from './crypto-liquidity';

export type FetchJson = (url: string) => Promise<unknown>;

const UPBIT_BASE = 'https://api.upbit.com';
const BITGET_BASE = 'https://api.bitget.com';

/**
 * 호스트별 최소 호출 간격(공개 API 레이트리밋 준수). 응답 헤더 Retry-After 가 있으면 그 값을 따른다.
 * 429/5xx 는 지수 백오프로 재시도하되, 4회 모두 실패하면 해당 요청을 실패 처리한다(가짜 값 대체 금지).
 */
const HOST_MIN_INTERVAL_MS: Record<string, number> = {
  'api.upbit.com': 200,
  'api.bitget.com': 150,
};
const lastCallAtByHost = new Map<string, number>();

function sleep(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }

async function throttleHost(host: string): Promise<void> {
  const minInterval = HOST_MIN_INTERVAL_MS[host] ?? 100;
  const last = lastCallAtByHost.get(host) ?? 0;
  const wait = last + minInterval - Date.now();
  if (wait > 0) await sleep(wait);
  lastCallAtByHost.set(host, Date.now());
}

export async function defaultFetchJson(url: string): Promise<unknown> {
  const host = (() => { try { return new URL(url).host; } catch { return 'unknown'; } })();
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await throttleHost(host);
      const res = await fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json', 'User-Agent': 'bottom-hunter-crypto-ultimate/1.0' },
        signal: AbortSignal.timeout(12_000),
      });
      if (res.ok) return await res.json();
      const retryAfterSec = Number(res.headers.get('retry-after'));
      const retryable = res.status === 429 || res.status >= 500;
      lastError = new Error(`HTTP_${res.status}`);
      if (!retryable || attempt === 4) break;
      const backoff = Math.max(600 * (attempt + 1), Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : 0);
      await sleep(backoff);
    } catch (error) {
      lastError = error;
      if (attempt === 4) break;
      await sleep(600 * (attempt + 1));
    }
  }
  throw lastError instanceof Error ? lastError : new Error('FETCH_FAILED');
}

const UPBIT_MINUTE_UNITS: Partial<Record<CryptoTimeframe, number>> = { '5m': 5, '15m': 15, '60m': 60, '4H': 240 };
const BITGET_GRANULARITY: Record<CryptoTimeframe, string> = {
  '1D': '1D', '4H': '4H', '60m': '1H', '15m': '15m', '5m': '5m',
};

function num(value: unknown): number | null {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

// ───────────────────────── Upbit 파서 ─────────────────────────
export interface UpbitMarketRow {
  market: string; koreanName: string; englishName: string; warningFlag: boolean; cautionFlags: string[];
}
export function parseUpbitMarkets(payload: unknown): UpbitMarketRow[] {
  if (!Array.isArray(payload)) return [];
  const out: UpbitMarketRow[] = [];
  for (const row of payload as Record<string, unknown>[]) {
    const market = String(row?.market ?? '');
    if (!market.startsWith('KRW-')) continue;
    const event = (row?.market_event ?? {}) as Record<string, unknown>;
    const caution = (event?.caution ?? {}) as Record<string, unknown>;
    const cautionFlags = Object.entries(caution).filter(([, v]) => v === true).map(([k]) => k);
    out.push({
      market,
      koreanName: String(row?.korean_name ?? ''),
      englishName: String(row?.english_name ?? ''),
      warningFlag: event?.warning === true,
      cautionFlags,
    });
  }
  return out;
}

export interface UpbitTickerRow {
  market: string; tradePrice: number | null; accTradePrice24h: number | null; accTradeVolume24h: number | null;
  signedChangeRate: number | null; high24h: number | null; low24h: number | null; timestamp: number | null;
}
export function parseUpbitTickers(payload: unknown): UpbitTickerRow[] {
  if (!Array.isArray(payload)) return [];
  return (payload as Record<string, unknown>[]).map((row) => ({
    market: String(row?.market ?? ''),
    tradePrice: num(row?.trade_price),
    accTradePrice24h: num(row?.acc_trade_price_24h),
    accTradeVolume24h: num(row?.acc_trade_volume_24h),
    signedChangeRate: num(row?.signed_change_rate),
    high24h: num(row?.high_price),
    low24h: num(row?.low_price),
    timestamp: num(row?.timestamp),
  }));
}

export function parseUpbitOrderbookRow(
  row: Record<string, unknown>, orderSizeQuote: number,
): { symbol: string; at: number; bids: OrderbookLevel[]; asks: OrderbookLevel[] } | null {
  const symbol = String(row?.market ?? '');
  if (!symbol) return null;
  const units = Array.isArray(row?.orderbook_units) ? row.orderbook_units as Record<string, unknown>[] : [];
  const bids: OrderbookLevel[] = [];
  const asks: OrderbookLevel[] = [];
  for (const unit of units) {
    const bidPrice = num(unit?.bid_price);
    const bidSize = num(unit?.bid_size);
    const askPrice = num(unit?.ask_price);
    const askSize = num(unit?.ask_size);
    if (bidPrice !== null && bidSize !== null) bids.push({ price: bidPrice, size: bidSize });
    if (askPrice !== null && askSize !== null) asks.push({ price: askPrice, size: askSize });
  }
  const at = num(row?.timestamp);
  if (at === null) return null;
  void orderSizeQuote;
  return { symbol, at, bids, asks };
}

export function parseUpbitCandles(payload: unknown): CryptoCandle[] {
  if (!Array.isArray(payload)) return [];
  const out: CryptoCandle[] = [];
  for (const row of payload as Record<string, unknown>[]) {
    const utc = String(row?.candle_date_time_utc ?? '');
    const time = Date.parse(`${utc}Z`);
    const open = num(row?.opening_price); const high = num(row?.high_price);
    const low = num(row?.low_price); const close = num(row?.trade_price);
    const volume = num(row?.candle_acc_trade_volume); const quoteVolume = num(row?.candle_acc_trade_price);
    if (!Number.isFinite(time) || open === null || high === null || low === null || close === null
      || volume === null || quoteVolume === null) continue;
    out.push({ time, open, high, low, close, volume, quoteVolume });
  }
  return out.sort((a, b) => a.time - b.time);
}

// ───────────────────────── Bitget 파서 ─────────────────────────
export interface BitgetContractRow {
  symbol: string; baseCoin: string; quoteCoin: string; symbolStatus: string; symbolType: string;
  minTradeNum: number | null; minTradeUSDT: number | null; takerFeeRate: number | null; makerFeeRate: number | null;
  fundInterval: number | null; maxLever: number | null; launchTime: number | null;
  isRwa: boolean;
}
export function parseBitgetContracts(payload: unknown): BitgetContractRow[] {
  const data = (payload as { data?: unknown })?.data;
  if (!Array.isArray(data)) return [];
  const out: BitgetContractRow[] = [];
  for (const row of data as Record<string, unknown>[]) {
    const symbol = String(row?.symbol ?? '');
    if (!symbol) continue;
    const launch = num(row?.launchTime);
    out.push({
      symbol,
      baseCoin: String(row?.baseCoin ?? ''),
      quoteCoin: String(row?.quoteCoin ?? ''),
      symbolStatus: String(row?.symbolStatus ?? 'UNKNOWN'),
      symbolType: String(row?.symbolType ?? ''),
      minTradeNum: num(row?.minTradeNum), minTradeUSDT: num(row?.minTradeUSDT),
      takerFeeRate: num(row?.takerFeeRate), makerFeeRate: num(row?.makerFeeRate),
      fundInterval: num(row?.fundInterval), maxLever: num(row?.maxLever),
      launchTime: launch !== null && launch > 0 ? launch : null,
      isRwa: String(row?.isRwa ?? '').toUpperCase() === 'YES',
    });
  }
  return out;
}

export interface BitgetTickerRow {
  symbol: string; lastPr: number | null; bidPr: number | null; askPr: number | null;
  bidSz: number | null; askSz: number | null; quoteVolume: number | null; usdtVolume: number | null;
  high24h: number | null; low24h: number | null; change24h: number | null; fundingRate: number | null;
  holdingAmount: number | null; markPrice: number | null; ts: number | null;
}
export function parseBitgetTickers(payload: unknown): BitgetTickerRow[] {
  const data = (payload as { data?: unknown })?.data;
  if (!Array.isArray(data)) return [];
  return (data as Record<string, unknown>[]).map((row) => ({
    symbol: String(row?.symbol ?? ''),
    lastPr: num(row?.lastPr), bidPr: num(row?.bidPr), askPr: num(row?.askPr),
    bidSz: num(row?.bidSz), askSz: num(row?.askSz),
    quoteVolume: num(row?.quoteVolume), usdtVolume: num(row?.usdtVolume),
    high24h: num(row?.high24h), low24h: num(row?.low24h), change24h: num(row?.change24h),
    fundingRate: num(row?.fundingRate), holdingAmount: num(row?.holdingAmount),
    markPrice: num(row?.markPrice), ts: num(row?.ts),
  }));
}
export function parseBitgetTickerListPayload(payload: unknown): BitgetTickerRow[] {
  // tickers 응답은 data 가 배열 또는 중첩 배열일 수 있다.
  const data = (payload as { data?: unknown })?.data;
  if (Array.isArray(data) && data.length > 0 && Array.isArray(data[0])) {
    return (data as unknown[]).flatMap((group) => parseBitgetTickers({ data: group }));
  }
  return parseBitgetTickers(payload);
}

export function parseBitgetDepth(
  payload: unknown, symbol: string, at: number, orderSizeQuote: number,
  fallbackBest?: { bid: number | null; ask: number | null; bidSz: number | null; askSz: number | null },
): CryptoOrderbookSnapshot {
  const data = (payload as { data?: Record<string, unknown> })?.data ?? {};
  const toLevels = (rows: unknown): OrderbookLevel[] => {
    if (!Array.isArray(rows)) return [];
    return (rows as unknown[][]).map((r) => ({ price: num(r?.[0]) ?? 0, size: num(r?.[1]) ?? 0 }))
      .filter((l) => l.price > 0 && l.size > 0);
  };
  let bids = toLevels(data?.bids);
  let asks = toLevels(data?.asks);
  if (!bids.length && fallbackBest?.bid && fallbackBest.bidSz) bids = [{ price: fallbackBest.bid, size: fallbackBest.bidSz }];
  if (!asks.length && fallbackBest?.ask && fallbackBest.askSz) asks = [{ price: fallbackBest.ask, size: fallbackBest.askSz }];
  const est = estimateOrderbook(bids, asks, orderSizeQuote);
  return {
    market: 'FUTURES', symbol, at,
    bestBid: bids[0]?.price ?? null, bestAsk: asks[0]?.price ?? null,
    spreadBps: est.spreadBps, bidDepthQuote: est.bidDepthQuote, askDepthQuote: est.askDepthQuote,
    estBuySlippageBps: est.estBuySlippageBps, estSellSlippageBps: est.estSellSlippageBps,
    estBuyFillRatio: est.estBuyFillRatio, estSellFillRatio: est.estSellFillRatio,
    orderSizeQuote, source: 'bitget-public-merge-depth',
  };
}

export function parseBitgetCandles(payload: unknown): CryptoCandle[] {
  const data = (payload as { data?: unknown })?.data;
  if (!Array.isArray(data)) return [];
  const out: CryptoCandle[] = [];
  for (const row of data as unknown[][]) {
    const time = num(row?.[0]); const open = num(row?.[1]); const high = num(row?.[2]);
    const low = num(row?.[3]); const close = num(row?.[4]); const volume = num(row?.[5]); const quoteVolume = num(row?.[6]);
    if (time === null || open === null || high === null || low === null || close === null
      || volume === null || quoteVolume === null) continue;
    out.push({ time, open, high, low, close, volume, quoteVolume });
  }
  return out.sort((a, b) => a.time - b.time);
}

// ───────────────────────── 체결(taker) 집계 ─────────────────────────
export interface TradeTick { id: string; ts: number; size: number; taker: 'buy' | 'sell' }

export function parseUpbitTicks(payload: unknown): TradeTick[] {
  if (!Array.isArray(payload)) return [];
  const out: TradeTick[] = [];
  for (const row of payload as Record<string, unknown>[]) {
    const ts = num(row?.timestamp); const size = num(row?.trade_volume);
    const side = String(row?.ask_bid ?? '').toUpperCase();
    const id = String(row?.sequential_id ?? '');
    if (ts === null || size === null || !id || (side !== 'ASK' && side !== 'BID')) continue;
    out.push({ id, ts, size, taker: side === 'ASK' ? 'buy' : 'sell' });
  }
  return out.sort((a, b) => (a.ts - b.ts) || compareIds(a.id, b.id));
}

export function parseBitgetFills(payload: unknown): TradeTick[] {
  const data = (payload as { data?: unknown })?.data;
  if (!Array.isArray(data)) return [];
  const out: TradeTick[] = [];
  for (const row of data as Record<string, unknown>[]) {
    const ts = num(row?.ts); const size = num(row?.size); const side = String(row?.side ?? '').toLowerCase();
    const id = String(row?.tradeId ?? '');
    if (ts === null || size === null || !id || (side !== 'buy' && side !== 'sell')) continue;
    out.push({ id, ts, size, taker: side as 'buy' | 'sell' });
  }
  return out.sort((a, b) => (a.ts - b.ts) || compareIds(a.id, b.id));
}

function compareIds(a: string, b: string): number {
  try {
    const ai = BigInt(a); const bi = BigInt(b);
    return ai < bi ? -1 : (ai > bi ? 1 : 0);
  } catch {
    return a < b ? -1 : (a > b ? 1 : 0);
  }
}

/** 아직 마감되지 않은 버킷의 누적값(다음 폴링에서 이어서 집계하기 위해 cursor 에 보존). */
export interface FlowOpenBucket {
  buy: number;
  sell: number;
  trades: number;
  from: number;
  to: number;
}

export interface FlowCursor {
  lastTs: number;
  lastId: string;
  polledAt: number;
  /** 이 시각 이후의 체결은 끊김 없이 관측했다고 보장되는 시점. null 이면 아직 미보장. */
  continuousSince: number | null;
  source: 'UPBIT_TICKS' | 'BITGET_FILLS';
  /** 버킷 키(barTime ms 문자열) → 미완료 누적. 버킷 종료 시각이 지나면 FULL 로 확정된다. */
  open?: Record<string, FlowOpenBucket>;
}

/**
 * 체결 목록을 버킷(5분) 단위 taker buy/sell volume 으로 집계한다.
 * - 페이지가 가득 차 이전 관측 이후 체결이 누락됐을 수 있으면(overflow) continuousSince 를 현재 페이지 최고(最古) 시각으로 올린다.
 * - 버킷 시작이 continuousSince 이후이고 버킷 종료가 관측 시각 이전이면 FULL, 아니면 PARTIAL.
 * - first poll(prev 없음)에서는 continuousSince = polledAt (이전 구간은 보장하지 않음 → 과거 버킷은 PARTIAL).
 */
export function aggregateTradesToFlowBars(
  trades: readonly TradeTick[],
  opts: {
    bucketMs: number; source: 'UPBIT_TICKS' | 'BITGET_FILLS';
    prev: FlowCursor | null; pageCount: number; pageLimit: number; polledAt: number;
  },
): { bars: CryptoFlowBar[]; cursor: FlowCursor } {
  const { bucketMs, source, prev, pageCount, pageLimit, polledAt } = opts;
  const sorted = trades.slice().sort((a, b) => (a.ts - b.ts) || compareIds(a.id, b.id));
  const fresh = prev
    ? sorted.filter((t) => t.ts > prev.lastTs || (t.ts === prev.lastTs && compareIds(t.id, prev.lastId) > 0))
    : sorted;
  const oldest = sorted[0] ?? null;
  const newest = sorted[sorted.length - 1] ?? null;

  let continuousSince = prev ? prev.continuousSince : polledAt;
  if (prev === null) {
    continuousSince = polledAt;
  } else if (pageCount >= pageLimit && oldest !== null && oldest.ts > prev.lastTs) {
    // 페이지가 가득 차 누락 가능성: 관측 연속성은 이번 페이지의 가장 오래된 체결 시점부터 다시 보장된다.
    continuousSince = oldest.ts;
  }

  // 이전 폴링에서 PARTIAL 로 남은 버킷의 누적값을 이어받는다(연속 관측이면 마감 시 FULL 로 확정).
  const buckets = new Map<number, FlowOpenBucket>();
  for (const [key, open] of Object.entries(prev?.open ?? {})) {
    const bucketStart = Number(key);
    if (!Number.isFinite(bucketStart) || !open) continue;
    // 오래된 미완료 버킷은 무한 누적되지 않도록 24시간 이상 지난 것은 버린다(값을 추정하지 않음).
    if (polledAt - (bucketStart + bucketMs) > 24 * 3_600_000) continue;
    buckets.set(bucketStart, { buy: open.buy, sell: open.sell, trades: open.trades, from: open.from, to: open.to });
  }
  const freshBuckets = new Set<number>();
  for (const tick of fresh) {
    const bucket = Math.floor(tick.ts / bucketMs) * bucketMs;
    const agg = buckets.get(bucket) ?? { buy: 0, sell: 0, trades: 0, from: tick.ts, to: tick.ts };
    if (tick.taker === 'buy') agg.buy += tick.size; else agg.sell += tick.size;
    agg.trades += 1;
    agg.from = Math.min(agg.from, tick.ts);
    agg.to = Math.max(agg.to, tick.ts);
    buckets.set(bucket, agg);
    freshBuckets.add(bucket);
  }

  const bars: CryptoFlowBar[] = [];
  const nextOpen: Record<string, FlowOpenBucket> = {};
  for (const [bucketStart, agg] of [...buckets.entries()].sort((a, b) => a[0] - b[0])) {
    const bucketEnd = bucketStart + bucketMs;
    const full = continuousSince !== null && bucketStart >= continuousSince && bucketEnd <= polledAt;
    if (full) {
      // 마감된 버킷: 이전 PARTIAL 누적 + 이번 체결 합계로 FULL 확정(readCryptoFlows 가 최신 updatedAt 우선으로 교체).
      bars.push({
        barTime: bucketStart,
        buyVolume: agg.buy, sellVolume: agg.sell, trades: agg.trades,
        coverage: 'FULL', source,
        samplingFrom: agg.from, samplingTo: agg.to, updatedAt: new Date(polledAt).toISOString(),
      });
      continue;
    }
    // 여기까지 왔으면 full=false: (a) 아직 버킷 종료 전(연속 관측 계속 중) 이거나 (b) 버킷 시작이 연속성 시작 이전(구간 누락 포함).
    // (a) 는 새 체결이 있을 때만 PARTIAL 스냅샷을 갱신하고 누적을 cursor 에 보존해 마감 시 FULL 로 확정한다.
    // (b) 는 FULL 이 될 수 없으므로 누적을 보존하지 않는다(값을 추정하지 않음).
    const stillOpen = continuousSince === null || bucketEnd > polledAt;
    if (stillOpen) {
      if (freshBuckets.has(bucketStart)) {
        bars.push({
          barTime: bucketStart,
          buyVolume: agg.buy, sellVolume: agg.sell, trades: agg.trades,
          coverage: 'PARTIAL', source,
          samplingFrom: agg.from, samplingTo: agg.to, updatedAt: new Date(polledAt).toISOString(),
        });
      }
      nextOpen[String(bucketStart)] = agg;
    } else if (freshBuckets.has(bucketStart)) {
      bars.push({
        barTime: bucketStart,
        buyVolume: agg.buy, sellVolume: agg.sell, trades: agg.trades,
        coverage: 'PARTIAL', source,
        samplingFrom: agg.from, samplingTo: agg.to, updatedAt: new Date(polledAt).toISOString(),
      });
    }
  }
  // 체결이 없지만 완전히 관측된 빈 버킷도 기록한다(0 은 "체결 없음"이 아니라 "관측된 무체결"일 때만).
  if (continuousSince !== null) {
    const firstBucket = Math.ceil(continuousSince / bucketMs) * bucketMs;
    for (let b = firstBucket; b + bucketMs <= polledAt; b += bucketMs) {
      if (buckets.has(b)) continue;
      if (prev && b <= Math.floor((prev.lastTs) / bucketMs) * bucketMs) continue;
      bars.push({
        barTime: b, buyVolume: 0, sellVolume: 0, trades: 0,
        coverage: 'FULL', source, samplingFrom: b, samplingTo: b + bucketMs,
        updatedAt: new Date(polledAt).toISOString(),
      });
    }
    bars.sort((a, b) => a.barTime - b.barTime);
  }
  const cursor: FlowCursor = {
    lastTs: newest && (!prev || newest.ts > prev.lastTs) ? Math.max(newest.ts, prev?.lastTs ?? 0) : (prev?.lastTs ?? 0),
    lastId: newest && (!prev || newest.ts > prev.lastTs || (newest.ts === prev.lastTs && compareIds(newest.id, prev.lastId) > 0))
      ? newest.id : (prev?.lastId ?? ''),
    polledAt, continuousSince, source,
    open: nextOpen,
  };
  return { bars, cursor };
}

// ───────────────────────── URL 빌더 ─────────────────────────
export function upbitCandleUrl(market: string, timeframe: CryptoTimeframe, to?: string): string {
  const toParam = to ? `&to=${encodeURIComponent(to)}` : '';
  if (timeframe === '1D') return `${UPBIT_BASE}/v1/candles/days?market=${encodeURIComponent(market)}&count=200${toParam}`;
  const unit = UPBIT_MINUTE_UNITS[timeframe];
  return `${UPBIT_BASE}/v1/candles/minutes/${unit}?market=${encodeURIComponent(market)}&count=200${toParam}`;
}
export function upbitCandleToParam(timeMs: number): string {
  const iso = new Date(timeMs).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)}`;
}
export function upbitTicksUrl(market: string, limit: number): string {
  return `${UPBIT_BASE}/v1/trades/ticks?market=${encodeURIComponent(market)}&count=${Math.min(500, limit)}`;
}
export function bitgetCandleUrl(symbol: string, timeframe: CryptoTimeframe, endTime?: number): string {
  const base = endTime ? `${BITGET_BASE}/api/v2/mix/market/history-candles` : `${BITGET_BASE}/api/v2/mix/market/candles`;
  const end = endTime ? `&endTime=${endTime}` : '';
  return `${base}?symbol=${encodeURIComponent(symbol)}&productType=USDT-FUTURES&granularity=${BITGET_GRANULARITY[timeframe]}&limit=200${end}`;
}
export function bitgetFillsUrl(symbol: string, limit: number): string {
  return `${BITGET_BASE}/api/v2/mix/market/fills?symbol=${encodeURIComponent(symbol)}&productType=USDT-FUTURES&limit=${Math.min(100, limit)}`;
}
export function bitgetDepthUrl(symbol: string): string {
  return `${BITGET_BASE}/api/v2/mix/market/merge-depth?symbol=${encodeURIComponent(symbol)}&productType=USDT-FUTURES&precision=scale0&limit=20`;
}
export function bitgetOpenInterestUrl(symbol: string): string {
  return `${BITGET_BASE}/api/v2/mix/market/open-interest?symbol=${encodeURIComponent(symbol)}&productType=USDT-FUTURES`;
}
export function bitgetFundingRateUrl(symbol: string): string {
  return `${BITGET_BASE}/api/v2/mix/market/current-fund-rate?symbol=${encodeURIComponent(symbol)}&productType=USDT-FUTURES`;
}

// ───────────────────────── 수집·저장 ─────────────────────────
export interface CollectContext {
  dataRoot: string; nowMs: number; fetchJson: FetchJson;
  log?: (line: string) => void;
}

async function mergeCandleFile(
  dataRoot: string, market: CryptoMarket, symbol: string, timeframe: CryptoTimeframe,
  source: string, newRows: readonly CryptoCandle[], nowMs: number,
): Promise<number> {
  const file = cryptoCandlePath(dataRoot, market, symbol, timeframe);
  const existing = await readJsonFile<CryptoCandleFile>(file);
  const merged = new Map<number, CryptoCandle>();
  for (const row of existing?.rows ?? []) merged.set(row.time, row);
  for (const row of newRows) merged.set(row.time, row);
  const rows = [...merged.values()].sort((a, b) => a.time - b.time).slice(-2500);
  const payload: CryptoCandleFile = {
    schemaVersion: CRYPTO_CANDLE_SCHEMA, market, symbol, timeframe, source,
    fetchedAt: new Date(nowMs).toISOString(), rows,
  };
  await writeJsonAtomic(file, payload);
  return rows.length;
}

/**
 * 유동성 평가용 1D 캔들 부트스트랩(7일 평균 거래대금 · 상장 경과).
 * 1D 캔들은 하루 1봉만 늘어나므로 12시간 캐시(fetchedAt) 를 재사용하고, 오래된/없는 종목만 다시 받는다.
 * 실패한 종목은 실패 목록에 남기고 가짜 값으로 채우지 않는다(평가에서 HISTORY_7D_INSUFFICIENT 로 탈락).
 */
export async function ensureDailyCandles(
  ctx: CollectContext, market: CryptoMarket, symbols: readonly string[], maxAgeMs = 12 * 3600_000,
): Promise<{ fetched: number; skipped: number; failed: { symbol: string; error: string }[] }> {
  const failed: { symbol: string; error: string }[] = [];
  let fetched = 0; let skipped = 0;
  // 927개 계약 일봉도 동시 4개로 제한해 처리한다(전체 유니버스 평가에 필요).
  await runPool(symbols, 4, async (symbol) => {
    const file = cryptoCandlePath(ctx.dataRoot, market, symbol, '1D');
    const existing = await readJsonFile<CryptoCandleFile>(file);
    const fetchedAtMs = existing?.fetchedAt ? Date.parse(existing.fetchedAt) : NaN;
    if (existing && Number.isFinite(fetchedAtMs) && ctx.nowMs - fetchedAtMs < maxAgeMs && existing.rows.length > 0) {
      skipped += 1;
      return;
    }
    try {
      const url = market === 'SPOT'
        ? upbitCandleUrl(symbol, '1D')
        : bitgetCandleUrl(symbol, '1D');
      const rows = market === 'SPOT' ? parseUpbitCandles(await ctx.fetchJson(url)) : parseBitgetCandles(await ctx.fetchJson(url));
      if (!rows.length) throw new Error('DAILY_EMPTY');
      await mergeCandleFile(ctx.dataRoot, market, symbol, '1D', market === 'SPOT' ? 'upbit-public-candles' : 'bitget-public-candles', rows, ctx.nowMs);
      fetched += 1;
    } catch (error) {
      failed.push({ symbol, error: error instanceof Error ? error.message.slice(0, 80) : 'DAILY_FAILED' });
    }
  });
  return { fetched, skipped, failed };
}

export async function collectCandlesForSymbols(
  ctx: CollectContext, market: CryptoMarket, symbols: readonly string[],
  timeframes: readonly CryptoTimeframe[], pagesByTf: Partial<Record<CryptoTimeframe, number>>,
): Promise<{ ok: number; failed: { symbol: string; timeframe: CryptoTimeframe; error: string }[] }> {
  const cfg = CRYPTO_MARKET_CONFIG[market];
  const failed: { symbol: string; timeframe: CryptoTimeframe; error: string }[] = [];
  let ok = 0;
  for (const symbol of symbols) {
    for (const timeframe of timeframes) {
      const pages = Math.max(1, pagesByTf[timeframe] ?? 1);
      try {
        let collected: CryptoCandle[] = [];
        if (market === 'SPOT') {
          let to: string | undefined;
          for (let page = 0; page < pages; page += 1) {
            const rows = parseUpbitCandles(await ctx.fetchJson(upbitCandleUrl(symbol, timeframe, to)));
            if (!rows.length) break;
            collected = collected.concat(rows);
            const oldest = rows[0];
            to = upbitCandleToParam(oldest.time);
          }
        } else {
          let endTime: number | undefined;
          for (let page = 0; page < pages; page += 1) {
            const rows = parseBitgetCandles(await ctx.fetchJson(bitgetCandleUrl(symbol, timeframe, endTime)));
            if (!rows.length) break;
            collected = collected.concat(rows);
            const oldest = rows[0];
            if (!oldest || (endTime !== undefined && oldest.time >= endTime)) break;
            endTime = oldest.time - 1;
          }
        }
        if (!collected.length) throw new Error('EMPTY_CANDLES');
        await mergeCandleFile(ctx.dataRoot, market, symbol, timeframe, cfg.candleSource, collected, ctx.nowMs);
        ok += 1;
      } catch (error) {
        failed.push({ symbol, timeframe, error: error instanceof Error ? error.message.slice(0, 80) : 'COLLECT_FAILED' });
      }
    }
  }
  return { ok, failed };
}

export async function collectFlowsForSymbols(
  ctx: CollectContext, market: CryptoMarket, symbols: readonly string[],
  limit = 500,
): Promise<{ ok: number; failed: { symbol: string; error: string }[]; fullBars: number; partialBars: number }> {
  const cfg = CRYPTO_MARKET_CONFIG[market];
  const bucketMs = cfg.flowBucketMinutes * 60_000;
  const cursorPath = path.join(ctx.dataRoot, 'flows', market, '_cursor.json');
  const cursors = (await readJsonFile<Record<string, FlowCursor>>(cursorPath)) ?? {};
  const failed: { symbol: string; error: string }[] = [];
  let ok = 0; let fullBars = 0; let partialBars = 0;
  for (const symbol of symbols) {
    try {
      const url = market === 'SPOT' ? upbitTicksUrl(symbol, limit) : bitgetFillsUrl(symbol, limit);
      const payload = await ctx.fetchJson(url);
      const trades = market === 'SPOT' ? parseUpbitTicks(payload) : parseBitgetFills(payload);
      const pageLimit = market === 'SPOT' ? Math.min(500, limit) : Math.min(100, limit);
      const prev = cursors[symbol] ?? null;
      const { bars, cursor } = aggregateTradesToFlowBars(trades, {
        bucketMs, source: cfg.flowSource, prev, pageCount: trades.length, pageLimit, polledAt: ctx.nowMs,
      });
      const file = cryptoFlowPath(ctx.dataRoot, market, symbol);
      for (const bar of bars) {
        await appendJsonlLine(file, { schemaVersion: CRYPTO_FLOW_SCHEMA, market, symbol, ...bar });
        if (bar.coverage === 'FULL') fullBars += 1; else partialBars += 1;
      }
      cursors[symbol] = cursor;
      ok += 1;
    } catch (error) {
      failed.push({ symbol, error: error instanceof Error ? error.message.slice(0, 80) : 'COLLECT_FAILED' });
    }
  }
  await writeJsonAtomic(cursorPath, cursors);
  return { ok, failed, fullBars, partialBars };
}

export async function collectDerivativesForSymbols(
  ctx: CollectContext, symbols: readonly string[],
): Promise<{ ok: number; failed: { symbol: string; error: string }[] }> {
  const failed: { symbol: string; error: string }[] = [];
  let ok = 0;
  for (const symbol of symbols) {
    try {
      const oiPayload = await ctx.fetchJson(bitgetOpenInterestUrl(symbol)) as { data?: { openInterestList?: { symbol: string; size: string }[] } };
      const frPayload = await ctx.fetchJson(bitgetFundingRateUrl(symbol)) as { data?: { fundingRate?: string; nextUpdate?: string }[] };
      const oiRaw = oiPayload?.data?.openInterestList?.[0]?.size;
      const frRaw = Array.isArray(frPayload?.data) ? frPayload.data[0] : undefined;
      const openInterest = num(oiRaw);
      const fundingRate = num(frRaw?.fundingRate);
      const nextFundingTime = num(frRaw?.nextUpdate);
      if (openInterest === null && fundingRate === null) throw new Error('DERIVATIVES_EMPTY');
      const snapshot: CryptoDerivativesSnapshot = {
        market: 'FUTURES', symbol, at: ctx.nowMs,
        openInterest, fundingRate, nextFundingTime, markPrice: null,
        liquidation: null,
        liquidationNote: 'Bitget 공개 REST 는 청산 데이터를 제공하지 않음 — 0 이 아니라 미확인(UNKNOWN)으로 기록',
      };
      await appendJsonlLine(cryptoDerivativesPath(ctx.dataRoot, 'FUTURES', symbol), {
        schemaVersion: CRYPTO_DERIVATIVES_SCHEMA, ...snapshot,
      });
      ok += 1;
    } catch (error) {
      failed.push({ symbol, error: error instanceof Error ? error.message.slice(0, 80) : 'COLLECT_FAILED' });
    }
  }
  return { ok, failed };
}

/** 유니버스 스냅샷: 거래 가능 종목 + 유동성 필터 결과를 하루 단위 기록으로 저장한다. */
const NON_CRYPTO_STABLE_BASES = new Set(['USDT', 'USDC', 'USDE', 'DAI', 'FDUSD', 'TUSD', 'USDD', 'USD1', 'RLUSD', 'PYUSD']);
/** Bitget 계약을 암호화폐 / RWA / 스테이블코인으로 결정적으로 분류한다. */
export function classifyContractClass(c: { isRwa?: boolean; baseCoin?: string }): 'CRYPTO' | 'NON_CRYPTO_RWA' | 'NON_CRYPTO_STABLECOIN' | 'UNKNOWN' {
  if (c.isRwa) return 'NON_CRYPTO_RWA';
  const base = String(c.baseCoin ?? '').toUpperCase();
  if (NON_CRYPTO_STABLE_BASES.has(base)) return 'NON_CRYPTO_STABLECOIN';
  return base ? 'CRYPTO' : 'UNKNOWN';
}

/** 동시 처리량 제한 워커 풀(외부 공개 API 예의 + 실패 격리). */
async function runPool<T>(items: readonly T[], concurrency: number, worker: (item: T, index: number) => Promise<void>): Promise<void> {
  let cursor = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      await worker(items[index], index);
    }
  });
  await Promise.all(runners);
}

export async function collectUniverseSnapshot(
  ctx: CollectContext, market: CryptoMarket, symbolLimit?: number,
): Promise<{ snapshot: CryptoUniverseSnapshot; listedCount: number }> {
  const cfg = CRYPTO_MARKET_CONFIG[market];
  const liq = cfg.liquidity;
  const entriesRaw: CryptoUniverseEntry[] = [];
  const unevaluated: { symbol: string; reason: string }[] = [];
  let listedCount = 0;

  if (market === 'SPOT') {
    const markets = parseUpbitMarkets(await ctx.fetchJson(`${UPBIT_BASE}/v1/market/all?isDetails=true`));
    listedCount = markets.length;
    const tickerMap = new Map<string, UpbitTickerRow>();
    for (let i = 0; i < markets.length; i += 100) {
      const chunk = markets.slice(i, i + 100).map((m) => m.market);
      const rows = parseUpbitTickers(await ctx.fetchJson(`${UPBIT_BASE}/v1/ticker?markets=${encodeURIComponent(chunk.join(','))}`));
      for (const row of rows) tickerMap.set(row.market, row);
    }
    const orderbookMap = new Map<string, CryptoOrderbookSnapshot>();
    for (let i = 0; i < markets.length; i += 20) {
      const chunk = markets.slice(i, i + 20).map((m) => m.market);
      const payload = await ctx.fetchJson(`${UPBIT_BASE}/v1/orderbook?markets=${encodeURIComponent(chunk.join(','))}&level=0`);
      if (!Array.isArray(payload)) continue;
      for (const row of payload as Record<string, unknown>[]) {
        const parsed = parseUpbitOrderbookRow(row, liq.orderSizeQuote);
        if (!parsed) continue;
        const est = estimateOrderbook(parsed.bids, parsed.asks, liq.orderSizeQuote);
        orderbookMap.set(parsed.symbol, {
          market, symbol: parsed.symbol, at: parsed.at,
          bestBid: parsed.bids[0]?.price ?? null, bestAsk: parsed.asks[0]?.price ?? null,
          spreadBps: est.spreadBps, bidDepthQuote: est.bidDepthQuote, askDepthQuote: est.askDepthQuote,
          estBuySlippageBps: est.estBuySlippageBps, estSellSlippageBps: est.estSellSlippageBps,
          estBuyFillRatio: est.estBuyFillRatio, estSellFillRatio: est.estSellFillRatio,
          orderSizeQuote: liq.orderSizeQuote, source: 'upbit-public-orderbook',
        });
      }
    }
    // 전 종목 1D 캔들 확보(12h 캐시) — 7일 평균 거래대금·상장 경과 판정에 필요
    await ensureDailyCandles(ctx, 'SPOT', markets.map((m) => m.market));
    for (const m of markets) {
      const t = tickerMap.get(m.market);
      const ob = orderbookMap.get(m.market);
      entriesRaw.push({
        market, symbol: m.market, name: m.koreanName || m.englishName, base: m.market.slice(4), quote: 'KRW',
        supportStatus: m.warningFlag ? 'warning' : 'normal', warningFlag: m.warningFlag, cautionFlags: m.cautionFlags,
        listedAt: null, lastPrice: t?.tradePrice ?? null,
        turnover24hQuote: t?.accTradePrice24h ?? null, change24hPct: t?.signedChangeRate ?? null,
        high24h: t?.high24h ?? null, low24h: t?.low24h ?? null,
        spreadBps: ob?.spreadBps ?? null, bidDepthQuote: ob?.bidDepthQuote ?? null, askDepthQuote: ob?.askDepthQuote ?? null,
        estBuySlippageBps: ob?.estBuySlippageBps ?? null, estSellSlippageBps: ob?.estSellSlippageBps ?? null,
        estBuyFillRatio: ob?.estBuyFillRatio ?? null, estSellFillRatio: ob?.estSellFillRatio ?? null,
        orderSizeQuote: liq.orderSizeQuote, snapshotAt: ob?.at ?? null, tickerAt: t?.timestamp ?? null,
        minTradeAmount: null, takerFeeRate: cfg.takerFeeRate, makerFeeRate: cfg.makerFeeRate,
        fundingIntervalHours: null, maxLeverage: null, source: 'upbit-public-market',
      });
    }
    const existingOb = await readJsonFile<CryptoOrderbookFile>(cryptoOrderbookPath(ctx.dataRoot));
    const obEntries: Record<string, CryptoOrderbookSnapshot> = { ...(existingOb?.entries?.[market] ?? {}) };
    for (const [symbol, snap] of orderbookMap.entries()) obEntries[symbol] = snap;
    await writeJsonAtomic(cryptoOrderbookPath(ctx.dataRoot), {
      schemaVersion: CRYPTO_ORDERBOOK_SCHEMA, generatedAt: new Date(ctx.nowMs).toISOString(),
      entries: { ...(existingOb?.entries ?? {}), [market]: obEntries },
    });
  } else {
    const rawContracts = parseBitgetContracts(await ctx.fetchJson(`${BITGET_BASE}/api/v2/mix/market/contracts?productType=USDT-FUTURES`));
    const contracts: BitgetContractRow[] = [];
    for (const c of rawContracts) {
      if (c.symbolType === 'perpetual' || c.symbolType === '') contracts.push(c);
      else unevaluated.push({ symbol: c.symbol, reason: `CONTRACT_TYPE_${c.symbolType || 'UNKNOWN'}` });
    }
    const tickerRows = parseBitgetTickerListPayload(await ctx.fetchJson(`${BITGET_BASE}/api/v2/mix/market/tickers?productType=USDT-FUTURES`));
    const tickerMap = new Map<string, BitgetTickerRow>();
    for (const row of tickerRows) tickerMap.set(row.symbol, row);
    for (const c of contracts) if (!tickerMap.has(c.symbol)) unevaluated.push({ symbol: c.symbol, reason: 'NO_TICKER' });
    listedCount = contracts.filter((c) => tickerMap.has(c.symbol)).length;
    const prefiltered = contracts
      .map((c) => ({ c, t: tickerMap.get(c.symbol) }))
      .filter((x): x is { c: BitgetContractRow; t: BitgetTickerRow } => Boolean(x.t))
      .sort((a, b) => (b.t.quoteVolume ?? 0) - (a.t.quoteVolume ?? 0));
    const limit = symbolLimit ?? cfg.maxUniverseSymbols;
    const selected = prefiltered.slice(0, limit);
    for (const { c } of prefiltered.slice(limit)) unevaluated.push({ symbol: c.symbol, reason: 'SYMBOL_LIMIT_CAP' });
    const obSnapshots = new Map<string, CryptoOrderbookSnapshot>();
    // 호가 조회는 계약별 개별 호출이므로 동시 4개로 제한해 927개 전체를 안정적으로 처리한다.
    const selectedObs: CryptoOrderbookSnapshot[] = new Array(selected.length);
    await runPool(selected, 4, async ({ c, t }, index) => {
      const best = { bid: t.bidPr, ask: t.askPr, bidSz: t.bidSz, askSz: t.askSz };
      let ob: CryptoOrderbookSnapshot;
      try {
        const payload = await ctx.fetchJson(bitgetDepthUrl(c.symbol));
        ob = parseBitgetDepth(payload, c.symbol, ctx.nowMs, liq.orderSizeQuote, best);
      } catch {
        ob = parseBitgetDepth({ data: {} }, c.symbol, ctx.nowMs, liq.orderSizeQuote, best);
      }
      selectedObs[index] = ob;
      obSnapshots.set(c.symbol, ob);
    });
    for (let index = 0; index < selected.length; index += 1) {
      const { c, t } = selected[index];
      const ob = selectedObs[index];
      if (!ob) continue;
      entriesRaw.push({
        market, symbol: c.symbol, name: c.baseCoin, base: c.baseCoin, quote: c.quoteCoin,
        supportStatus: c.symbolStatus, warningFlag: false, cautionFlags: [],
        listedAt: c.launchTime, lastPrice: t.lastPr,
        turnover24hQuote: t.quoteVolume ?? t.usdtVolume, change24hPct: t.change24h,
        high24h: t.high24h, low24h: t.low24h,
        spreadBps: ob?.spreadBps ?? null, bidDepthQuote: ob?.bidDepthQuote ?? null, askDepthQuote: ob?.askDepthQuote ?? null,
        estBuySlippageBps: ob?.estBuySlippageBps ?? null, estSellSlippageBps: ob?.estSellSlippageBps ?? null,
        estBuyFillRatio: ob?.estBuyFillRatio ?? null, estSellFillRatio: ob?.estSellFillRatio ?? null,
        orderSizeQuote: liq.orderSizeQuote, snapshotAt: ob?.at ?? null, tickerAt: t.ts ?? null,
        minTradeAmount: c.minTradeUSDT ?? c.minTradeNum, takerFeeRate: c.takerFeeRate, makerFeeRate: c.makerFeeRate,
        fundingIntervalHours: c.fundInterval, maxLeverage: c.maxLever, source: 'bitget-public-contract',
        isRwa: c.isRwa, contractClass: classifyContractClass(c),
      });
    }
    // 선정 종목 1D 캔들 확보(12h 캐시) — 7일 평균 거래대금·상장 경과 판정에 필요
    await ensureDailyCandles(ctx, 'FUTURES', selected.map((x) => x.c.symbol));
    // 호가 스냅샷을 파일로 보존한다(스캔 시 슬리피지·체결비율 재사용).
    const existingOb = await readJsonFile<CryptoOrderbookFile>(cryptoOrderbookPath(ctx.dataRoot));
    const obEntries = { ...(existingOb?.entries?.[market] ?? {}) };
    for (const [symbol, snap] of obSnapshots.entries()) obEntries[symbol] = snap;
    await writeJsonAtomic(cryptoOrderbookPath(ctx.dataRoot), {
      schemaVersion: CRYPTO_ORDERBOOK_SCHEMA, generatedAt: new Date(ctx.nowMs).toISOString(),
      entries: { ...(existingOb?.entries ?? {}), [market]: obEntries },
    });
  }

  // 유동성 필터: 1D 캔들(7일 평균 거래대금·상장 경과)과 호가 스냅샷 나이를 함께 평가
  const entries: (CryptoUniverseEntry & { liquidity: ReturnType<typeof evaluateLiquidity> })[] = [];
  for (const entry of entriesRaw) {
    const daily = await readCryptoCandles(ctx.dataRoot, market, entry.symbol, '1D');
    const closedDaily = daily.filter((row) => row.time + CRYPTO_TF_MS['1D'] <= ctx.nowMs).slice(-7);
    const dailyQuoteVolumes7 = closedDaily.length === 7 ? closedDaily.map((r) => r.quoteVolume) : null;
    const snapshotAgeSec = entry.snapshotAt !== null ? Math.max(0, Math.floor((ctx.nowMs - entry.snapshotAt) / 1000)) : null;
    const liquidity = evaluateLiquidity(market, entry, {
      dailyQuoteVolumes7, historyDays: daily.length || null, snapshotAgeSec, nowMs: ctx.nowMs,
    });
    entries.push({ ...entry, liquidity });
  }

  const snapshot: CryptoUniverseSnapshot = {
    schemaVersion: CRYPTO_UNIVERSE_SCHEMA,
    generatedAt: new Date(ctx.nowMs).toISOString(),
    paramsVersion: CRYPTO_PARAMS_VERSION,
    markets: {
      SPOT: market === 'SPOT'
        ? summarizeUniverseMarket('SPOT', entries, listedCount)
        : { market: 'SPOT', listedCount: 0, evaluatedCount: 0, passedCount: 0, excludedCount: 0, quarantinedCount: 0, missingDataCount: 0, reasonCounts: {}, entries: [] },
      FUTURES: market === 'FUTURES'
        ? summarizeUniverseMarket('FUTURES', entries, listedCount)
        : { market: 'FUTURES', listedCount: 0, evaluatedCount: 0, passedCount: 0, excludedCount: 0, quarantinedCount: 0, missingDataCount: 0, reasonCounts: {}, entries: [] },
    },
  };
  // 미평가 계약과 사유(전부 평가되면 0건) + 계약 분류 집계를 스냅샷에 기록한다.
  const marketSnap = snapshot.markets[market];
  const unevaluatedReasons: Record<string, number> = {};
  for (const item of unevaluated) unevaluatedReasons[item.reason] = (unevaluatedReasons[item.reason] ?? 0) + 1;
  marketSnap.unevaluatedCount = unevaluated.length;
  marketSnap.unevaluatedReasons = unevaluatedReasons;
  marketSnap.unevaluated = unevaluated;
  // 다른 시장 결과가 이미 있으면 보존한다.
  const existing = await readJsonFile<CryptoUniverseSnapshot>(cryptoUniversePath(ctx.dataRoot));
  if (existing?.markets) {
    snapshot.markets[market === 'SPOT' ? 'FUTURES' : 'SPOT'] = existing.markets[market === 'SPOT' ? 'FUTURES' : 'SPOT'];
  }
  await writeJsonAtomic(cryptoUniversePath(ctx.dataRoot), snapshot);
  const dateKey = new Date(ctx.nowMs).toISOString().slice(0, 10);
  await writeJsonAtomic(cryptoUniverseDailyPath(ctx.dataRoot, dateKey), {
    ...snapshot,
    dailyRecord: {
      dateKey,
      market,
      listedCount,
      evaluatedCount: entries.length,
      passedCount: entries.filter((e) => e.liquidity.status === 'PASS').length,
      excludedCount: entries.filter((e) => e.liquidity.status === 'EXCLUDED').length,
      quarantinedCount: entries.filter((e) => e.liquidity.status === 'QUARANTINED').length,
      missingDataCount: entries.filter((e) => e.liquidity.reasons.some((r) => r.endsWith('_MISSING') || r.endsWith('_UNKNOWN') || r.endsWith('_INSUFFICIENT'))).length,
    },
  });
  return { snapshot, listedCount };
}

export async function fileExists(file: string): Promise<boolean> {
  try {
    await fsp.access(file);
    return true;
  } catch {
    return false;
  }
}
