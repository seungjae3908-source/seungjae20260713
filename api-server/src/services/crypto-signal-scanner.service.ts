import { computeScannerPlanLevels } from './scanner-price-plan-levels';
import { markScanActivity } from './scan-activity';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runBoundedWorkPool } from '../lib/bounded-work-pool';
import { processWideProviderAdmission } from '../lib/provider-admission-control';
import { closedBarCacheFresh } from '../lib/closed-bar-cache';
import { applyScannerSignalLifecycle } from './scanner-signal-lifecycle.service';
import { applyNoiseFilterToCard, loadLearnedSignalFilter } from './scanner-noise-filter.service';
import { applyScannerQuantHardening } from './scanner-quant-hardening.service';
import {
  scannerContextTimeframe,
  scannerStrategyForTimeframe,
  type ScannerStrategyMode,
} from './scanner-quant-strategy.service';
import type {
  ScannerEvidence,
  ScannerFailure,
  ScannerResponse,
  ScannerSignalCard,
  ScannerSignalDirection,
} from './scanner-signal.types';

const UPBIT_BASE = 'https://api.upbit.com';
const BITGET_BASE = 'https://api.bitget.com';
const BITGET_PRODUCT_TYPE = 'USDT-FUTURES';
// Must end well before the browser's 12s app API timeout
// (stock-analyzer/src/lib/auth-bootstrap.ts APP_API_REQUEST_TIMEOUT_MS) so the
// universe fetch + scan can still return partial results instead of the client
// aborting first. It previously equalled the browser timeout.
export const CRYPTO_SCANNER_DEADLINE_MS = 10_000;
const DEADLINE_MS = CRYPTO_SCANNER_DEADLINE_MS;
// 5분·15분 봉 경계가 겹치면 25종목 × (5m+15m) = 50요청이 Upbit 게이트
// (120ms 간격)를 통과해야 한다. 게이트 최소 소요만 6초라 늦게 시작한 종목이
// 6초 아이템 타임아웃에 먼저 잘렸다(실측: 11:00 경계 16/25, 6건 timeout).
// 게이트가 정한 시작 시각을 기다릴 수 있도록 8초로 두고, 동시성은 승인 용량(8)
// 안에서 8로 올려 웨이브 간 대기 누적을 줄인다. 25종목×2요청 게이트 최소 6초 +
// 경계 직후 늦게 시작한 웨이브를 살리기 위해 전체 데드라인을 10초로 둔다(브라우저 12초).
const ITEM_TIMEOUT_MS = 8_000;
const CONCURRENCY = 8;
// 동시성은 프로세스 전역 공급자 승인 용량(기본 6, env 로 조정)을 넘을 수 없다.
// 넘으면 초과 워커가 작업 시작 즉시 CAPACITY_EXHAUSTED 로 거부되어 배치의
// 절반 가까운 종목이 provider_error 로 기록된다(실측: 선물 10종목 중 4건).
function cryptoScanConcurrency(): number {
  const capacity = Number(processWideProviderAdmission.snapshot().configuredProviderCapacity);
  return Number.isSafeInteger(capacity) && capacity > 0 ? Math.min(CONCURRENCY, capacity) : CONCURRENCY;
}
// 서버 로그에는 업스트림 오류 "코드"만 남겨 타임아웃/HTTP/거래소 코드/무데이터를
// 구분할 수 있게 한다(2026-12-22 08:16 FUTURES_SWING_60M 단발 SEARCH_FAILURE 원인 추적).
const CRYPTO_FAILURE_CODE_TOKENS = /\b(?:CRYPTO_[A-Z0-9_]+|UPBIT_[A-Z0-9_]+|BITGET_[A-Z0-9_]+|HTTP_[0-9]{3}|PROVIDER_[A-Z0-9_]+|SCAN_[A-Z0-9_]+|ECONN[A-Z0-9_]*|ETIMEDOUT|ABORT_ERR)\b/gu;
export function safeCryptoScanFailureCode(failure: Pick<ScannerFailure, 'reason' | 'message'>): string {
  if (failure.reason === 'timeout') return 'timeout';
  const tokens = failure.message.match(CRYPTO_FAILURE_CODE_TOKENS);
  if (tokens?.length) return [...new Set(tokens)].slice(0, 3).join('|');
  if (/abort/iu.test(failure.message)) return 'ABORTED';
  return failure.reason === 'invalid_data' ? 'INVALID_DATA' : 'UNKNOWN';
}
const MAX_BATCH_SIZE = 40;
const CACHE_TTL_MS = 5 * 60_000;
// Process-wide start-rate guard for this Scanner's public provider traffic.
// It cannot certify an exchange-wide IP budget shared with other processes.
export class CryptoPublicRequestGate {
  private nextAt = 0;
  private blockedUntil = 0;
  constructor(private readonly spacingMs: number) {}

  backoff(milliseconds: number): void {
    this.blockedUntil = Math.max(this.blockedUntil, performance.now() + Math.max(0, milliseconds));
  }

  blockedRemainingMs(): number {
    return Math.max(0, Math.round(this.blockedUntil - performance.now()));
  }

  async run<T>(signal: AbortSignal, operation: (startedAt: number) => T | Promise<T>): Promise<T> {
    for (;;) {
      if (signal.aborted) throw signal.reason ?? new Error('CRYPTO_PROVIDER_ABORTED');
      const now = performance.now();
      const delay = Math.max(this.nextAt, this.blockedUntil) - now;
      if (delay <= 0) {
        this.nextAt = now + this.spacingMs;
        // Start inside the gate. Returning a permit and awaiting it outside
        // could coalesce starts after a busy event loop delayed the caller.
        return operation(now);
      }
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => signal.removeEventListener('abort', abort);
        const timer = setTimeout(() => { cleanup(); resolve(); }, delay);
        const abort = () => { clearTimeout(timer); cleanup(); reject(signal.reason ?? new Error('CRYPTO_PROVIDER_ABORTED')); };
        signal.addEventListener('abort', abort, { once: true });
      });
      // Recheck after waiting: concurrent waiters and a new 429 cannot steal
      // the same slot or bypass the shared cooldown.
    }
  }
}
// Upbit advertises `remaining-req: group=candles; sec=9` (≈111ms per start);
// 120ms stays just under that budget while fitting a 24-symbol dual-timeframe
// spot page (48 candle requests ≈ 5.8s) inside the 9s scanner deadline.
const upbitRequestGate = new CryptoPublicRequestGate(120);
const bitgetRequestGate = new CryptoPublicRequestGate(100);

type CryptoMarket = 'spot' | 'futures';
type CryptoCondition = 'trend' | 'volume' | 'breakout' | 'pullback';
export type CryptoTimeframe = '1m' | '3m' | '5m' | '15m' | '60m' | '4H' | '1D';

export interface CryptoTicker {
  symbol: string;
  name: string;
  price: number;
  changePercent: number;
  volume: number;
  tradingValue: number;
  bid: number | null;
  ask: number | null;
  fundingRate: number | null;
  openInterest: number | null;
  /** 호가 최우선 매수/매도 잔량(선물 티커 공개값). 수급 불균형 계산에 쓴다. */
  bidSize?: number | null;
  askSize?: number | null;
  timestamp: number | null;
  warning: boolean;
}

/**
 * 스프레드와 함께 계산한 호가 수급 불균형(-1..+1, 양수=매수 잔량 우세).
 * 업비트는 상위 5호가 잔량 합, 비트겟은 티커의 최우선 호가 잔량(bidSz/askSz)을 쓴다.
 */
export interface CryptoSpread {
  bid: number | null;
  ask: number | null;
  orderflowImbalance?: number | null;
}

export function orderflowImbalanceFromSizes(bidSize: number | null | undefined, askSize: number | null | undefined): number | null {
  if (bidSize == null || askSize == null || !Number.isFinite(bidSize) || !Number.isFinite(askSize)) return null;
  if (bidSize < 0 || askSize < 0) return null;
  const total = bidSize + askSize;
  if (!(total > 0)) return null;
  return Math.round(((bidSize - askSize) / total) * 1000) / 1000;
}

/** 업비트 호가 상위 5단계 매수/매도 잔량 합으로 수급 불균형을 계산한다. */
export function upbitOrderbookImbalance(units: readonly { bid_size?: unknown; ask_size?: unknown }[]): number | null {
  const top = units.slice(0, 5);
  if (!top.length) return null;
  let bid = 0;
  let ask = 0;
  let seen = 0;
  for (const unit of top) {
    const bidSize = unit.bid_size == null ? null : finite(unit.bid_size);
    const askSize = unit.ask_size == null ? null : finite(unit.ask_size);
    if (bidSize == null && askSize == null) continue;
    bid += bidSize ?? 0;
    ask += askSize ?? 0;
    seen += 1;
  }
  if (!seen) return null;
  return orderflowImbalanceFromSizes(bid, ask);
}

export interface CryptoCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  quoteVolume: number | null;
}

export interface CryptoUniverse {
  rows: CryptoTicker[];
  source: 'upbit-public' | 'bitget-public';
  providerErrorCount: number;
}

export interface CryptoSignalScanRequest {
  memberId: string;
  market: CryptoMarket;
  timeframe: CryptoTimeframe;
  condition: CryptoCondition;
  cursor: number;
  batchSize: number;
  minimumScore?: number;
  maximumRiskScore?: number;
  strategyMode?: ScannerStrategyMode;
  signal?: AbortSignal;
}

export interface CryptoScannerProviders {
  getUniverse(market: CryptoMarket, signal?: AbortSignal): Promise<CryptoUniverse>;
  getCandles(
    market: CryptoMarket,
    symbol: string,
    timeframe: CryptoTimeframe,
    signal: AbortSignal,
  ): Promise<CryptoCandle[]>;
  getSpread(
    market: CryptoMarket,
    ticker: CryptoTicker,
    signal: AbortSignal,
  ): Promise<CryptoSpread>;
  getSpreads?(
    market: CryptoMarket,
    tickers: CryptoTicker[],
    signal: AbortSignal,
  ): Promise<Map<string, CryptoSpread>>;
  now(): number;
}

export class CryptoScannerProviderError extends Error {
  readonly code = 'CRYPTO_SCAN_PROVIDER_ERROR';
  constructor(message: string) {
    super(message);
    this.name = 'CryptoScannerProviderError';
  }
}

interface UpbitMarketRow {
  market?: unknown;
  korean_name?: unknown;
  market_warning?: unknown;
}

interface UpbitTickerRow {
  market?: unknown;
  trade_price?: unknown;
  signed_change_rate?: unknown;
  acc_trade_volume_24h?: unknown;
  acc_trade_price_24h?: unknown;
  timestamp?: unknown;
}

interface UpbitCandleRow {
  timestamp?: unknown;
  candle_date_time_utc?: unknown;
  opening_price?: unknown;
  high_price?: unknown;
  low_price?: unknown;
  trade_price?: unknown;
  candle_acc_trade_volume?: unknown;
  candle_acc_trade_price?: unknown;
}

interface UpbitOrderbookUnit {
  bid_price?: unknown;
  ask_price?: unknown;
  bid_size?: unknown;
  ask_size?: unknown;
}

interface UpbitOrderbookRow {
  market?: unknown;
  orderbook_units?: UpbitOrderbookUnit[];
}

interface BitgetTickerRow {
  symbol?: unknown;
  markPrice?: unknown;
  lastPr?: unknown;
  change24h?: unknown;
  baseVolume?: unknown;
  usdtVolume?: unknown;
  bidPr?: unknown;
  askPr?: unknown;
  bidSz?: unknown;
  askSz?: unknown;
  fundingRate?: unknown;
  holdingAmount?: unknown;
  ts?: unknown;
}

interface BitgetEnvelope<T> {
  code?: unknown;
  data?: T;
}

function clamp(value: number, min = 0, max = 100): number {
  return Math.min(max, Math.max(min, value));
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function finite(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function average(values: number[]): number | null {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function linkedSignal(parent: AbortSignal | undefined, timeoutMs: number): { signal: AbortSignal; clear(): void } {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error('CRYPTO_PROVIDER_TIMEOUT')),
    timeoutMs,
  );
  const abort = () => controller.abort(parent?.reason);
  if (parent?.aborted) abort();
  else parent?.addEventListener('abort', abort, { once: true });
  return {
    signal: controller.signal,
    clear() {
      clearTimeout(timer);
      parent?.removeEventListener('abort', abort);
    },
  };
}

// 업비트는 같은 IP 의 다른 프로세스(자동매매 5m/1H 조회·시그널 워커)와 초당 한도를
// 공유한다. 429 를 받으면 즉시 실패로 끝내는 대신 게이트 백오프가 끝난 뒤 아이템
// 예산(8초) 안에서 제한적으로 재시도해, 단발 429 로 종목이 통째로 timeout 되는 일을 줄인다.
const CRYPTO_RATE_LIMIT_MAX_RETRIES = 2;

async function fetchJson<T>(url: string, signal?: AbortSignal, timeoutMs = ITEM_TIMEOUT_MS): Promise<T> {
  const linked = linkedSignal(signal, timeoutMs);
  const gate = new URL(url).origin === UPBIT_BASE ? upbitRequestGate : bitgetRequestGate;
  try {
    for (let attempt = 0; ; attempt += 1) {
      const queuedAt = performance.now();
      const response = await gate.run(linked.signal, () => {
        const waitMs = Math.round(performance.now() - queuedAt);
        if (waitMs > 600) {
          console.log('[crypto-gate] wait', JSON.stringify({
            host: new URL(url).host, path: new URL(url).pathname,
            waitMs, blockedRemainingMs: gate.blockedRemainingMs(),
          }));
        }
        return fetch(url, {
          headers: { Accept: 'application/json', 'User-Agent': 'seungjae-signal-scanner/1.0' },
          signal: linked.signal,
        });
      });
      if (response.status === 429) {
        const rawRetry = response.headers.get('Retry-After');
        const retry = rawRetry == null ? Number.NaN : Number(rawRetry);
        const backoffMs = Number.isFinite(retry) && retry >= 0 ? Math.min(retry * 1000, 3_000) : 2_000;
        const willRetry = attempt < CRYPTO_RATE_LIMIT_MAX_RETRIES && !linked.signal.aborted;
        console.log('[crypto-gate] 429', JSON.stringify({
          host: new URL(url).host, path: new URL(url).pathname, backoffMs,
          attempt: attempt + 1, retry: willRetry,
        }));
        gate.backoff(backoffMs);
        if (willRetry) {
          // 응답 본문을 비워 연결을 정리하고, 다음 루프에서 게이트가 백오프만큼 대기한다.
          await response.body?.cancel().catch(() => undefined);
          continue;
        }
      }
      if (!response.ok) throw new Error(`HTTP_${response.status}`);
      return await response.json() as T;
    }
  } finally {
    linked.clear();
  }
}
export function normalizeCryptoScannerCandles(rows: CryptoCandle[], now: number, timeframe: CryptoTimeframe): CryptoCandle[] {
  const interval = timeframe === '1D' ? 86_400_000 : timeframe === '4H' ? 14_400_000
    : timeframe === '60m' ? 3_600_000 : Number.parseInt(timeframe, 10) * 60_000;
  // Exclude only the live, unfinished bucket. Preserve duplicate/corrupt/future
  // evidence for the quality gate; repairing OHLC or deduplicating hid outages.
  return rows.filter((row) => !Number.isFinite(row.time) || row.time <= 0
    || row.time > now || row.time + interval <= now)
    .map((row) => ({ ...row }))
    .sort((left, right) => left.time - right.time);
}

export function upbitScannerCandleTimestamp(value: unknown): number {
  const utc = text(value);
  if (!utc) return Number.NaN;
  return Date.parse(/[zZ]$|[+-]\d{2}:?\d{2}$/.test(utc) ? utc : `${utc}Z`);
}

function spotCandlePath(symbol: string, timeframe: CryptoTimeframe): string {
  const market = encodeURIComponent(`KRW-${symbol}`);
  if (timeframe === '1D') return `/v1/candles/days?market=${market}&count=200`;
  const unit = timeframe === '4H'
    ? 240
    : timeframe === '60m'
      ? 60
      : timeframe === '15m'
        ? 15
        : timeframe === '5m'
          ? 5
          : timeframe === '3m'
            ? 3
            : 1;
  return `/v1/candles/minutes/${unit}?market=${market}&count=200`;
}

function bitgetGranularity(timeframe: CryptoTimeframe): string {
  return timeframe === '60m' ? '1H' : timeframe;
}

const UPBIT_MARKET_CACHE_TTL_MS = 5 * 60_000;
let upbitKrwMarketCache: {
  at: number;
  listed: Array<{ market: string; name: string; warning: boolean; symbol: string }>;
} | null = null;

async function loadUpbitKrwMarkets(signal?: AbortSignal) {
  if (upbitKrwMarketCache && Date.now() - upbitKrwMarketCache.at <= UPBIT_MARKET_CACHE_TTL_MS) {
    return upbitKrwMarketCache.listed;
  }
  const markets = await fetchJson<UpbitMarketRow[]>(`${UPBIT_BASE}/v1/market/all?isDetails=true`, signal, 8_000);
  const listed = markets
    .map((row) => ({
      market: text(row.market),
      name: text(row.korean_name),
      warning: text(row.market_warning || 'NONE') !== 'NONE',
    }))
    .filter((row) => row.market.startsWith('KRW-'))
    .map((row) => ({ ...row, symbol: row.market.replace(/^KRW-/, '') }));
  upbitKrwMarketCache = { at: Date.now(), listed };
  return listed;
}

// 현물 유니버스 티커(전 종목 시세·거래대금)는 스캔마다 250여 종목을 다시 받아
// 수 초를 쓰고 Upbit 호출 예산도 소모한다. 마지막 완료봉 스캔이 반복될 때(예:
// 4시장 자동 점검 13초 간격) 같은 순위·거래대금을 재사용하도록 짧게 캐시한다.
// 부분 실패(providerErrorCount>0) 결과는 캐시하지 않는다.
const SPOT_UNIVERSE_CACHE_TTL_MS = 60_000;
let spotUniverseCache: { at: number; universe: CryptoUniverse } | null = null;

async function defaultSpotUniverse(signal?: AbortSignal): Promise<CryptoUniverse> {
  if (spotUniverseCache && Date.now() - spotUniverseCache.at <= SPOT_UNIVERSE_CACHE_TTL_MS) {
    return spotUniverseCache.universe;
  }
  const listed = await loadUpbitKrwMarkets(signal);
  const chunks: Array<typeof listed> = [];
  for (let index = 0; index < listed.length; index += 100) chunks.push(listed.slice(index, index + 100));
  const tickerRows: UpbitTickerRow[] = [];
  let providerErrorCount = 0;
  // Chunks are independent; run them concurrently so the request gate only
  // spaces their start times instead of waiting for each response in turn.
  const chunkResults = await Promise.allSettled(chunks.map((chunk) => fetchJson<UpbitTickerRow[]>(
    `${UPBIT_BASE}/v1/ticker?markets=${encodeURIComponent(chunk.map((row) => row.market).join(','))}`,
    signal,
    8_000,
  )));
  for (const result of chunkResults) {
    if (result.status === 'fulfilled') {
      tickerRows.push(...result.value);
    } else {
      if (signal?.aborted) throw result.reason;
      providerErrorCount += 1;
    }
  }
  const names = new Map(listed.map((row) => [row.market, row]));
  const rows = tickerRows
    .map((row): CryptoTicker | null => {
      const market = text(row.market);
      const meta = names.get(market);
      const price = finite(row.trade_price);
      if (!meta || price == null || price <= 0) return null;
      return {
        symbol: meta.symbol,
        name: meta.name || meta.symbol,
        price,
        changePercent: (finite(row.signed_change_rate) ?? 0) * 100,
        volume: finite(row.acc_trade_volume_24h) ?? 0,
        tradingValue: finite(row.acc_trade_price_24h) ?? 0,
        bid: null,
        ask: null,
        fundingRate: null,
        openInterest: null,
        timestamp: finite(row.timestamp),
        warning: meta.warning,
      };
    })
    .filter((row): row is CryptoTicker => row != null)
    .sort((left, right) => right.tradingValue - left.tradingValue || left.symbol.localeCompare(right.symbol));
  if (!rows.length) throw new CryptoScannerProviderError('UPBIT_TICKERS_UNAVAILABLE');
  const universe: CryptoUniverse = { rows, source: 'upbit-public', providerErrorCount };
  if (providerErrorCount === 0) {
    spotUniverseCache = { at: Date.now(), universe };
  }
  return universe;
}

// 선물 유니버스 티커도 스캔마다 다시 받지 않도록 현물과 같은 짧은 캐시를 둔다.
// 4H 스윙처럼 페이지 전환이 잦은 화면에서 Bitget 티커 호출이 스캔 예산을 잡아먹지 않게 한다.
const FUTURES_UNIVERSE_CACHE_TTL_MS = 60_000;
let futuresUniverseCache: { at: number; universe: CryptoUniverse } | null = null;

async function defaultFuturesUniverse(signal?: AbortSignal): Promise<CryptoUniverse> {
  if (futuresUniverseCache && Date.now() - futuresUniverseCache.at <= FUTURES_UNIVERSE_CACHE_TTL_MS) {
    return futuresUniverseCache.universe;
  }
  const payload = await fetchJson<BitgetEnvelope<BitgetTickerRow[]>>(
    `${BITGET_BASE}/api/v2/mix/market/tickers?productType=${BITGET_PRODUCT_TYPE}`,
    signal,
    8_000,
  );
  if (text(payload.code) !== '00000' || !Array.isArray(payload.data)) {
    throw new CryptoScannerProviderError(`BITGET_${text(payload.code) || 'INVALID'}`);
  }
  const newest = new Map<string, CryptoTicker>();
  for (const row of payload.data) {
    const symbol = text(row.symbol).toUpperCase();
    const price = finite(row.markPrice ?? row.lastPr);
    if (!symbol || price == null || price <= 0) continue;
    const timestamp = finite(row.ts);
    const item: CryptoTicker = {
      symbol,
      name: symbol,
      price,
      changePercent: (finite(row.change24h) ?? 0) * 100,
      volume: finite(row.baseVolume) ?? 0,
      tradingValue: finite(row.usdtVolume) ?? 0,
      bid: finite(row.bidPr),
      ask: finite(row.askPr),
      bidSize: finite(row.bidSz),
      askSize: finite(row.askSz),
      fundingRate: finite(row.fundingRate),
      openInterest: finite(row.holdingAmount),
      timestamp,
      warning: false,
    };
    const previous = newest.get(symbol);
    if (!previous || (timestamp ?? 0) >= (previous.timestamp ?? 0)) newest.set(symbol, item);
  }
  const rows = [...newest.values()]
    .sort((left, right) => right.tradingValue - left.tradingValue || left.symbol.localeCompare(right.symbol));
  if (!rows.length) throw new CryptoScannerProviderError('BITGET_TICKERS_UNAVAILABLE');
  const universe: CryptoUniverse = { rows, source: 'bitget-public', providerErrorCount: 0 };
  futuresUniverseCache = { at: Date.now(), universe };
  return universe;
}

// Closed Upbit candles change only when a new bucket closes. A short,
// timeframe-scaled cache keeps repeated scans (and 5m/1m scans that share the
// 15m context series) from re-spending the Upbit candle-group budget.
const SPOT_CANDLE_CACHE_TTL_MS: Record<CryptoTimeframe, number> = {
  '1m': 15_000,
  '3m': 20_000,
  '5m': 25_000,
  '15m': 45_000,
  '60m': 90_000,
  '4H': 180_000,
  '1D': 600_000,
};
const SPOT_CANDLE_CACHE_MAX = 600;
const spotCandleCache = new Map<string, { at: number; rows: CryptoCandle[] }>();

// 스캐너는 완료된 봉만 사용하므로, 캐시가 마지막 봉 마감 이후에 저장됐다면
// 다음 봉 마감 전까지는 거래소를 다시 부르지 않고 로컬 캔들을 재사용한다(현물·선물 공통).
function readSpotCandleCache(key: string, timeframe: CryptoTimeframe): CryptoCandle[] | null {
  const entry = spotCandleCache.get(key);
  if (!entry) return null;
  const ttlExpired = Date.now() - entry.at > SPOT_CANDLE_CACHE_TTL_MS[timeframe];
  if (ttlExpired && !closedBarCacheFresh(entry.at, timeframe)) {
    spotCandleCache.delete(key);
    return null;
  }
  return entry.rows;
}

function writeSpotCandleCache(key: string, timeframe: CryptoTimeframe, rows: CryptoCandle[]): void {
  if (!rows.length) return;
  if (spotCandleCache.size >= SPOT_CANDLE_CACHE_MAX && !spotCandleCache.has(key)) {
    const oldest = spotCandleCache.keys().next().value;
    if (oldest != null) spotCandleCache.delete(oldest);
  }
  spotCandleCache.set(key, { at: Date.now(), rows });
}

// 코인 캔들 완료봉 캐시를 디스크에도 남겨 서버 재시작 뒤에도 같은 봉 구간에서는
// 거래소를 다시 부르지 않는다(현물·선물 공통). 손상·만료 파일은 없는 것으로 본다.
function cryptoCandleCacheDir(): string {
  const configured = process.env.CRYPTO_CANDLE_CACHE_DIR?.trim();
  return configured ? path.resolve(configured) : path.resolve(process.cwd(), 'data', 'crypto-candle-cache');
}

function cryptoCandleCacheFile(key: string): string {
  return path.join(cryptoCandleCacheDir(), `${key.replace(/[^0-9A-Za-z_-]/gu, '_')}.json`);
}

async function readCryptoCandleDiskCache(key: string, timeframe: CryptoTimeframe): Promise<CryptoCandle[] | null> {
  try {
    const parsed = JSON.parse(await readFile(cryptoCandleCacheFile(key), 'utf8')) as { savedAt?: number; rows?: CryptoCandle[] };
    const savedAt = Number(parsed.savedAt ?? 0);
    if (!Array.isArray(parsed.rows) || parsed.rows.length < 2) return null;
    if (!closedBarCacheFresh(savedAt, timeframe)) return null;
    return parsed.rows;
  } catch {
    return null;
  }
}

async function writeCryptoCandleDiskCache(key: string, timeframe: CryptoTimeframe, rows: CryptoCandle[]): Promise<void> {
  if (rows.length < 2) return;
  try {
    await mkdir(cryptoCandleCacheDir(), { recursive: true });
    await writeFile(cryptoCandleCacheFile(key), JSON.stringify({ savedAt: Date.now(), key, timeframe, rows }), 'utf8');
  } catch { /* 디스크 캐시는 보조 수단이다. 실패해도 조회는 계속한다. */ }
}

const defaultProviders: CryptoScannerProviders = {
  async getUniverse(market, signal) {
    return market === 'spot' ? defaultSpotUniverse(signal) : defaultFuturesUniverse(signal);
  },
  async getCandles(market, symbol, timeframe, signal) {
    if (market === 'spot') {
      const cacheKey = `spot:${symbol}:${timeframe}`;
      const cachedRows = readSpotCandleCache(cacheKey, timeframe);
      if (cachedRows) return cachedRows;
      const diskRows = await readCryptoCandleDiskCache(cacheKey, timeframe);
      if (diskRows) {
        writeSpotCandleCache(cacheKey, timeframe, diskRows);
        return diskRows;
      }
      const rows = await fetchJson<UpbitCandleRow[]>(`${UPBIT_BASE}${spotCandlePath(symbol, timeframe)}`, signal);
      const normalized = normalizeCryptoScannerCandles(rows.map((row) => ({
        // timestamp is the last trade time; the UTC field is the bar's start.
        time: upbitScannerCandleTimestamp(row.candle_date_time_utc),
        open: finite(row.opening_price) ?? Number.NaN,
        high: finite(row.high_price) ?? Number.NaN,
        low: finite(row.low_price) ?? Number.NaN,
        close: finite(row.trade_price) ?? Number.NaN,
        volume: finite(row.candle_acc_trade_volume) ?? Number.NaN,
        quoteVolume: finite(row.candle_acc_trade_price),
      })), Date.now(), timeframe);
      writeSpotCandleCache(`spot:${symbol}:${timeframe}`, timeframe, normalized);
      void writeCryptoCandleDiskCache(`spot:${symbol}:${timeframe}`, timeframe, normalized);
      return normalized;
    }
    const futuresKey = `futures:${symbol}:${timeframe}`;
    const cachedFutures = readSpotCandleCache(futuresKey, timeframe);
    if (cachedFutures) return cachedFutures;
    const diskFutures = await readCryptoCandleDiskCache(futuresKey, timeframe);
    if (diskFutures) {
      writeSpotCandleCache(futuresKey, timeframe, diskFutures);
      return diskFutures;
    }
    const payload = await fetchJson<BitgetEnvelope<unknown[]>>(
      `${BITGET_BASE}/api/v2/mix/market/candles?symbol=${encodeURIComponent(symbol)}&productType=${BITGET_PRODUCT_TYPE}&granularity=${encodeURIComponent(bitgetGranularity(timeframe))}&limit=200`,
      signal,
    );
    if (text(payload.code) !== '00000' || !Array.isArray(payload.data)) {
      throw new Error(`BITGET_${text(payload.code) || 'INVALID'}`);
    }
    const candles: CryptoCandle[] = [];
    for (const raw of payload.data) {
      if (!Array.isArray(raw)) continue;
      candles.push({
        time: finite(raw[0]) ?? Number.NaN,
        open: finite(raw[1]) ?? Number.NaN,
        high: finite(raw[2]) ?? Number.NaN,
        low: finite(raw[3]) ?? Number.NaN,
        close: finite(raw[4]) ?? Number.NaN,
        volume: finite(raw[5]) ?? Number.NaN,
        quoteVolume: finite(raw[6]),
      });
    }
    const normalizedFutures = normalizeCryptoScannerCandles(candles, Date.now(), timeframe);
    writeSpotCandleCache(futuresKey, timeframe, normalizedFutures);
    void writeCryptoCandleDiskCache(futuresKey, timeframe, normalizedFutures);
    return normalizedFutures;
  },
  async getSpread(market, ticker, signal) {
    if (market === 'futures') {
      return {
        bid: ticker.bid,
        ask: ticker.ask,
        orderflowImbalance: orderflowImbalanceFromSizes(ticker.bidSize, ticker.askSize),
      };
    }
    const rows = await fetchJson<UpbitOrderbookRow[]>(
      `${UPBIT_BASE}/v1/orderbook?markets=${encodeURIComponent(`KRW-${ticker.symbol}`)}&level=0`,
      signal,
    );
    const units = rows[0]?.orderbook_units ?? [];
    const unit = units[0];
    return {
      bid: finite(unit?.bid_price),
      ask: finite(unit?.ask_price),
      orderflowImbalance: upbitOrderbookImbalance(units),
    };
  },
  async getSpreads(market, tickers, signal) {
    const spreads = new Map<string, CryptoSpread>();
    if (!tickers.length) return spreads;
    if (market === 'futures') {
      for (const ticker of tickers) {
        spreads.set(ticker.symbol, {
          bid: ticker.bid,
          ask: ticker.ask,
          orderflowImbalance: orderflowImbalanceFromSizes(ticker.bidSize, ticker.askSize),
        });
      }
      return spreads;
    }
    const markets = tickers.map((ticker) => `KRW-${ticker.symbol}`).join(',');
    const rows = await fetchJson<UpbitOrderbookRow[]>(
      `${UPBIT_BASE}/v1/orderbook?markets=${encodeURIComponent(markets)}&level=0`,
      signal,
    );
    for (const row of rows) {
      const symbol = text(row.market).replace(/^KRW-/, '');
      const units = row.orderbook_units ?? [];
      const unit = units[0];
      if (symbol) {
        spreads.set(symbol, {
          bid: finite(unit?.bid_price),
          ask: finite(unit?.ask_price),
          orderflowImbalance: upbitOrderbookImbalance(units),
        });
      }
    }
    return spreads;
  },
  now: Date.now,
};

function sma(values: number[], period: number): number | null {
  return values.length >= period ? average(values.slice(-period)) : null;
}

function rsi(values: number[], period = 14): number | null {
  if (values.length <= period) return null;
  let gain = 0;
  let loss = 0;
  for (let index = values.length - period; index < values.length; index += 1) {
    const difference = values[index] - values[index - 1];
    if (difference >= 0) gain += difference;
    else loss += Math.abs(difference);
  }
  if (loss === 0) return 100;
  const ratio = gain / loss;
  return 100 - 100 / (1 + ratio);
}

function atr(candles: CryptoCandle[], period = 14): number | null {
  if (candles.length < 2) return null;
  const rows = candles.slice(-Math.min(period + 1, candles.length));
  const ranges: number[] = [];
  for (let index = 1; index < rows.length; index += 1) {
    const current = rows[index];
    const previous = rows[index - 1];
    ranges.push(Math.max(
      current.high - current.low,
      Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close),
    ));
  }
  return average(ranges);
}

function staleAfter(timeframe: CryptoTimeframe): number {
  if (timeframe === '1m') return 5 * 60_000;
  if (timeframe === '3m') return 12 * 60_000;
  if (timeframe === '5m') return 20 * 60_000;
  if (timeframe === '15m') return 45 * 60_000;
  if (timeframe === '60m') return 3 * 60 * 60_000;
  if (timeframe === '4H') return 12 * 60 * 60_000;
  return 3 * 24 * 60 * 60_000;
}

function expiry(timeframe: CryptoTimeframe, now: number): string {
  const ttl = timeframe === '1m'
    ? 3 * 60_000
    : timeframe === '3m'
      ? 9 * 60_000
      : timeframe === '5m'
        ? 15 * 60_000
        : timeframe === '15m'
          ? 45 * 60_000
          : timeframe === '60m'
            ? 3 * 60 * 60_000
            : timeframe === '4H'
              ? 12 * 60 * 60_000
              : 3 * 24 * 60 * 60_000;
  return new Date(now + ttl).toISOString();
}

function pricePlan(
  ticker: CryptoTicker,
  candles: CryptoCandle[],
  direction: ScannerSignalDirection,
  market: CryptoMarket,
) {
  const currentAtr = atr(candles);
  const empty = {
    pricePlan: { entryZone: null, invalidation: null, stopLoss: null, targets: [] as number[], riskReward: null },
    volatilityPercent: currentAtr != null && ticker.price > 0 ? round(currentAtr / ticker.price * 100) : null,
  };
  if (currentAtr == null || currentAtr <= 0 || candles.length < 20 || direction === 'NEUTRAL') return empty;
  const recent = candles.slice(-20);
  const support = Math.min(...recent.map((row) => row.low));
  const resistance = Math.max(...recent.map((row) => row.high));
  const digits = market === 'spot'
    ? ticker.price >= 1_000 ? 0 : ticker.price >= 1 ? 4 : 8
    : ticker.price >= 1 ? 4 : 8;
  const format = (value: number) => round(Math.max(0, value), digits);
  // 손절 1.25 ATR(최소 0.8%) 검증값 유지 + 목표는 비용 후 순 RR 1.0을 만족하도록 역산한다.
  const tickerSpreadPercent = ticker.bid != null && ticker.ask != null
    && ticker.bid > 0 && ticker.ask >= ticker.bid
    ? (ticker.ask - ticker.bid) / ((ticker.ask + ticker.bid) / 2) * 100
    : null;
  const levels = computeScannerPlanLevels({
    price: ticker.price, atr: currentAtr, direction, spreadPercent: tickerSpreadPercent,
  });
  if (!levels) return empty;
  if (direction === 'LONG') {
    return {
      pricePlan: {
        entryZone: { from: format(Math.max(support, ticker.price - currentAtr * 0.35)), to: format(ticker.price) },
        invalidation: format(levels.stopPrice),
        stopLoss: format(levels.stopPrice),
        targets: [format(levels.target1), format(levels.target2)],
        riskReward: round(levels.rewardRisk),
      },
      volatilityPercent: round(currentAtr / ticker.price * 100),
    };
  }
  return {
    pricePlan: {
      entryZone: { from: format(ticker.price), to: format(Math.min(resistance, ticker.price + currentAtr * 0.35)) },
      invalidation: format(levels.stopPrice),
      stopLoss: format(levels.stopPrice),
      targets: [format(levels.target1), format(levels.target2)],
      riskReward: round(levels.rewardRisk),
    },
    volatilityPercent: round(currentAtr / ticker.price * 100),
  };
}

function signalId(request: CryptoSignalScanRequest, ticker: CryptoTicker, direction: ScannerSignalDirection): string {
  const digest = createHash('sha256')
    .update([
      request.memberId,
      request.market,
      ticker.symbol,
      direction,
      request.strategyMode ?? scannerStrategyForTimeframe(request.timeframe),
      request.timeframe,
      request.condition,
    ].join(':'))
    .digest('hex')
    .slice(0, 24);
  return `signal:${digest}`;
}

function analyze(
  request: CryptoSignalScanRequest,
  ticker: CryptoTicker,
  candles: CryptoCandle[],
  spread: CryptoSpread,
  now: number,
): ScannerSignalCard | null {
  const closes = candles.map((row) => row.close);
  const latest = candles.at(-1);
  if (!latest || closes.length < 5) return null;
  const ma5 = sma(closes, 5);
  const ma20 = sma(closes, 20);
  const currentRsi = rsi(closes);
  const currentAtr = atr(candles);
  const baselineVolume = average(candles.slice(-21, -1).map((row) => row.volume));
  const volumeRatio = baselineVolume != null && baselineVolume > 0 ? latest.volume / baselineVolume : null;
  const prior = candles.slice(-21, -1);
  const resistance = prior.length ? Math.max(...prior.map((row) => row.high)) : null;
  const support = prior.length ? Math.min(...prior.map((row) => row.low)) : null;
  const breakout = resistance != null && ticker.price >= resistance;
  const supportBreak = support != null && ticker.price <= support;
  const pullbackLong = ma20 != null && ma5 != null && ma5 > ma20 && ticker.price >= ma20 * 0.98 && ticker.price <= ma20 * 1.03;
  const pullbackShort = ma20 != null && ma5 != null && ma5 < ma20 && ticker.price <= ma20 * 1.02 && ticker.price >= ma20 * 0.97;
  const mid = spread.bid != null && spread.ask != null && spread.bid > 0 && spread.ask >= spread.bid
    ? (spread.bid + spread.ask) / 2
    : null;
  const spreadPercent = mid != null && spread.ask != null && spread.bid != null
    ? (spread.ask - spread.bid) / mid * 100
    : null;
  const volatilityPercent = currentAtr != null ? currentAtr / ticker.price * 100 : null;
  const stale = now - latest.time > staleAfter(request.timeframe)
    || (ticker.timestamp != null && now - ticker.timestamp > 10 * 60_000);

  let longScore = 35;
  let shortScore = 35;
  const longReasons: string[] = [];
  const shortReasons: string[] = [];
  if (ma20 != null) {
    if (ticker.price > ma20) { longScore += 15; longReasons.push('현재가가 20기간 평균 위'); }
    else { shortScore += 15; shortReasons.push('현재가가 20기간 평균 아래'); }
  }
  if (ma5 != null && ma20 != null) {
    if (ma5 > ma20) { longScore += 12; longReasons.push('단기 평균이 중기 평균 위'); }
    else if (ma5 < ma20) { shortScore += 12; shortReasons.push('단기 평균이 중기 평균 아래'); }
  }
  if (currentRsi != null) {
    if (currentRsi >= 45 && currentRsi <= 68) { longScore += 8; longReasons.push(`RSI ${currentRsi.toFixed(1)} 상승 여유`); }
    if (currentRsi <= 35) { longScore += 6; longReasons.push(`RSI ${currentRsi.toFixed(1)} 과매도 반등 관찰`); }
    if (currentRsi >= 72) { shortScore += 7; shortReasons.push(`RSI ${currentRsi.toFixed(1)} 과열`); }
  }
  if (volumeRatio != null && volumeRatio >= 1.3) {
    if (latest.close >= latest.open) { longScore += 10; longReasons.push(`거래량 ${volumeRatio.toFixed(2)}배 양봉`); }
    else { shortScore += 10; shortReasons.push(`거래량 ${volumeRatio.toFixed(2)}배 음봉`); }
  }
  if (breakout) { longScore += 12; longReasons.push('20기간 고가 돌파'); }
  if (supportBreak) { shortScore += 12; shortReasons.push('20기간 저가 이탈'); }
  if (ticker.changePercent > 0) longScore += Math.min(6, ticker.changePercent / 2);
  if (ticker.changePercent < 0) shortScore += Math.min(6, Math.abs(ticker.changePercent) / 2);
  if (request.market === 'futures' && ticker.fundingRate != null) {
    if (ticker.fundingRate > 0.0006) { shortScore += 4; shortReasons.push('양(+) 펀딩 과열'); }
    if (ticker.fundingRate < -0.0006) { longScore += 4; longReasons.push('음(-) 펀딩 과열'); }
  }
  // 수급(호가 잔량 불균형): 매수 잔량이 두터우면 롱, 매도 잔량이 두터우면 숏 가점. ±0.15 미만은 잡음으로 본다.
  const orderflow = spread.orderflowImbalance != null && Number.isFinite(spread.orderflowImbalance)
    ? spread.orderflowImbalance
    : null;
  if (orderflow != null) {
    const buyPct = Math.round(((orderflow + 1) / 2) * 100);
    if (orderflow >= 0.15) {
      const points = orderflow >= 0.35 ? 10 : 6;
      longScore += points;
      longReasons.push(`호가 매수세 우위 ${buyPct}%(불균형 +${orderflow.toFixed(2)})`);
    } else if (orderflow <= -0.15) {
      const points = orderflow <= -0.35 ? 10 : 6;
      shortScore += points;
      shortReasons.push(`호가 매도세 우위 ${100 - buyPct}%(불균형 ${orderflow.toFixed(2)})`);
    }
  }
  longScore = Math.round(clamp(longScore));
  shortScore = Math.round(clamp(shortScore));

  const conditionMatched = request.condition === 'volume'
    ? volumeRatio != null && volumeRatio >= 1.3
    : request.condition === 'breakout'
      ? breakout || (request.market === 'futures' && supportBreak)
      : request.condition === 'pullback'
        ? pullbackLong || (request.market === 'futures' && pullbackShort)
        : ma5 != null && ma20 != null && ma5 !== ma20;
  let direction: ScannerSignalDirection = 'NEUTRAL';
  if (request.market === 'spot') {
    if (longScore >= 70 && conditionMatched) direction = 'LONG';
  } else if (conditionMatched) {
    if (longScore >= 70 && longScore - shortScore >= 10) direction = 'LONG';
    else if (shortScore >= 70 && shortScore - longScore >= 10) direction = 'SHORT';
  }

  let dataCompleteness = 0;
  if (request.market === 'spot') {
    dataCompleteness += ticker.price > 0 ? 15 : 0;
    dataCompleteness += candles.length >= 30 ? 30 : Math.min(20, candles.length / 30 * 20);
    dataCompleteness += ticker.volume > 0 && ticker.tradingValue > 0 ? 15 : 0;
    dataCompleteness += !stale ? 15 : 0;
    dataCompleteness += spreadPercent != null ? 15 : 0;
    dataCompleteness += conditionMatched ? 10 : 0;
  } else {
    dataCompleteness += ticker.price > 0 ? 10 : 0;
    dataCompleteness += candles.length >= 30 ? 25 : Math.min(18, candles.length / 30 * 18);
    dataCompleteness += ticker.volume > 0 && ticker.tradingValue > 0 ? 10 : 0;
    dataCompleteness += !stale ? 15 : 0;
    dataCompleteness += spreadPercent != null ? 10 : 0;
    dataCompleteness += ticker.fundingRate != null ? 10 : 0;
    dataCompleteness += ticker.openInterest != null && ticker.openInterest > 0 ? 10 : 0;
    dataCompleteness += conditionMatched ? 10 : 0;
  }
  dataCompleteness = Math.round(clamp(dataCompleteness));

  let riskScore = 0;
  if (spreadPercent == null) riskScore += 20;
  else if (spreadPercent > 0.6) riskScore += 35;
  else if (spreadPercent > 0.25) riskScore += 18;
  if (volatilityPercent == null) riskScore += 15;
  else if (volatilityPercent > 6) riskScore += 30;
  else if (volatilityPercent > 3) riskScore += 15;
  if (Math.abs(ticker.changePercent) > 25) riskScore += 30;
  else if (Math.abs(ticker.changePercent) > 12) riskScore += 15;
  if (ticker.warning) riskScore += 45;
  if (stale) riskScore += 30;
  const liquidityFloor = request.market === 'spot' ? 1_000_000_000 : 5_000_000;
  if (ticker.tradingValue < liquidityFloor) riskScore += 20;
  if (request.market === 'futures' && ticker.fundingRate != null && Math.abs(ticker.fundingRate) > 0.001) riskScore += 15;
  riskScore = Math.round(clamp(riskScore));

  const strongest = Math.max(longScore, shortScore);
  let scoreCap = 100;
  if (dataCompleteness < 50) scoreCap = 49;
  else if (dataCompleteness < 65) scoreCap = 59;
  else if (dataCompleteness < 80) scoreCap = 69;
  if (stale) scoreCap = Math.min(scoreCap, 49);
  if (riskScore > 60) scoreCap = Math.min(scoreCap, 64);
  const score = Math.round(Math.min(strongest, scoreCap));
  const scoreGap = Math.abs(longScore - shortScore);
  const confidence = Math.round(Math.min(
    dataCompleteness,
    scoreGap >= 20 ? 90 : scoreGap >= 10 ? 75 : 55,
    stale ? 49 : 100,
  ));
  const dataState = stale
    ? 'stale' as const
    : candles.length < 20
      ? 'insufficient' as const
      : dataCompleteness < 80
        ? 'partial' as const
        : 'complete' as const;
  const observedTimestamp = Math.max(latest.time, ticker.timestamp ?? 0);
  const observedAt = new Date(observedTimestamp).toISOString();
  const conditionLabel = request.condition === 'volume'
    ? '거래량 증가'
    : request.condition === 'breakout'
      ? '돌파·이탈'
      : request.condition === 'pullback'
        ? '눌림·반등 실패'
        : '추세 일치';
  const evidence: ScannerEvidence[] = [
    {
      key: request.condition,
      label: conditionLabel,
      status: conditionMatched ? 'matched' : 'not_matched',
      source: 'public-candles',
      observedAt,
      reasons: conditionMatched ? ['선택한 기술 조건을 실제 캔들로 확인했습니다.'] : ['선택한 기술 조건을 충족하지 않았습니다.'],
    },
    {
      key: 'volume',
      label: '거래량',
      status: volumeRatio == null ? 'unverified' : volumeRatio >= 1.3 ? 'matched' : 'not_matched',
      source: 'public-candles',
      observedAt,
      reasons: [volumeRatio == null ? '평균 거래량을 계산할 봉이 부족합니다.' : `최근 평균 대비 ${volumeRatio.toFixed(2)}배`],
    },
    {
      key: 'liquidity',
      label: '유동성·거래대금',
      status: ticker.tradingValue > 0 ? 'matched' : 'unverified',
      source: request.market === 'spot' ? 'upbit-public-ticker' : 'bitget-public-ticker',
      observedAt,
      reasons: [ticker.tradingValue > 0 ? `24시간 거래대금 ${round(ticker.tradingValue, 2)}` : '거래대금 데이터가 없습니다.'],
    },
    {
      key: 'spread',
      label: '스프레드',
      status: spreadPercent == null ? 'unverified' : spreadPercent <= 0.25 ? 'matched' : 'not_matched',
      source: request.market === 'spot' ? 'upbit-public-orderbook' : 'bitget-public-ticker',
      observedAt,
      reasons: [spreadPercent == null ? '호가 스프레드를 확인하지 못했습니다.' : `스프레드 ${spreadPercent.toFixed(3)}%`],
    },
    {
      key: 'orderflow',
      label: '수급·호가 불균형',
      status: orderflow == null ? 'unverified' : Math.abs(orderflow) >= 0.15 ? 'matched' : 'not_matched',
      source: request.market === 'spot' ? 'upbit-public-orderbook' : 'bitget-public-ticker',
      observedAt,
      reasons: [orderflow == null
        ? '호가 잔량 불균형을 계산하지 못했습니다.'
        : `매수 잔량 ${Math.round(((orderflow + 1) / 2) * 100)}% 대 매도 ${100 - Math.round(((orderflow + 1) / 2) * 100)}% (불균형 ${orderflow > 0 ? '+' : ''}${orderflow.toFixed(2)})`],
    },
    {
      key: 'risk',
      label: '변동성·추격 위험',
      status: riskScore <= 45 ? 'matched' : 'not_matched',
      source: 'deterministic-risk-policy',
      observedAt,
      reasons: [`위험 점수 ${riskScore}`, volatilityPercent == null ? 'ATR 미확인' : `ATR 변동성 ${volatilityPercent.toFixed(2)}%`],
    },
  ];
  if (request.market === 'futures') {
    evidence.push({
      key: 'funding-open-interest',
      label: '펀딩비·미결제약정',
      status: ticker.fundingRate != null && ticker.openInterest != null ? 'matched' : 'unverified',
      source: 'bitget-public-ticker',
      observedAt,
      reasons: [
        ticker.fundingRate == null ? '펀딩비 미확인' : `펀딩비 ${(ticker.fundingRate * 100).toFixed(4)}%`,
        ticker.openInterest == null ? '미결제약정 미확인' : `미결제약정 ${round(ticker.openInterest, 2)}`,
      ],
    });
  }
  const technicalPlan = pricePlan(ticker, candles, direction, request.market);
  const strongSignalEligible = direction !== 'NEUTRAL'
    && conditionMatched
    && score >= 75
    && confidence >= 70
    && dataCompleteness >= 80
    && riskScore <= 45
    && dataState === 'complete'
    && technicalPlan.pricePlan.riskReward != null
    && technicalPlan.pricePlan.riskReward >= 1.5;
  const warnings: string[] = [];
  if (stale) warnings.push('시세 또는 캔들이 오래됐습니다.');
  if (ticker.warning) warnings.push('업비트 유의 종목입니다.');
  if (Math.abs(ticker.changePercent) > 12) warnings.push('24시간 급변으로 추격 위험이 큽니다.');
  if (spreadPercent == null) warnings.push('스프레드 미확인');
  if (request.market === 'spot') warnings.push('현물 Scanner에는 숏·레버리지를 적용하지 않습니다.');
  const selectedReasons = direction === 'SHORT' ? shortReasons : longReasons;

  return {
    signalId: signalId(request, ticker, direction),
    assetClass: request.market === 'spot' ? 'coin_spot' : 'coin_futures',
    market: request.market === 'spot' ? 'UPBIT_KRW' : 'BITGET_USDT_FUTURES',
    exchange: request.market === 'spot' ? 'UPBIT' : 'BITGET',
    symbol: ticker.symbol,
    name: ticker.name,
    currency: request.market === 'spot' ? 'KRW' : 'USDT',
    assetType: request.market === 'spot' ? 'CRYPTO_SPOT' : 'CRYPTO_FUTURES',
    listingStatus: 'LISTED',
    price: ticker.price,
    changePercent: ticker.changePercent,
    direction,
    signalState: strongSignalEligible ? 'WATCHING' : 'DETECTED',
    score,
    confidence,
    dataCompleteness,
    riskScore,
    riskLevel: riskScore >= 60 ? 'HIGH' : riskScore >= 30 ? 'MEDIUM' : 'LOW',
    liquidity: ticker.tradingValue,
    volume: ticker.volume,
    tradingValue: ticker.tradingValue,
    spreadPercent: spreadPercent == null ? null : round(spreadPercent, 4),
    orderflowImbalance: orderflow,
    volatilityPercent: technicalPlan.volatilityPercent,
    matched: evidence.filter((item) => item.status === 'matched').map((item) => item.label),
    notMatched: evidence.filter((item) => item.status === 'not_matched').map((item) => item.label),
    unverified: evidence.filter((item) => item.status === 'unverified').map((item) => item.label),
    evidence: evidence.map((item) => item.key === request.condition && selectedReasons.length
      ? { ...item, reasons: selectedReasons.slice(0, 6) }
      : item),
    pricePlan: technicalPlan.pricePlan,
    dataState,
    dataSources: request.market === 'spot'
      ? ['upbit-public-market', 'upbit-public-ticker', 'upbit-public-candles', 'upbit-public-orderbook']
      : ['bitget-public-ticker', 'bitget-public-candles'],
    observedAt,
    expiresAt: expiry(request.timeframe, observedTimestamp),
    strongSignalEligible,
    warnings,
  };
}

function cacheKey(request: CryptoSignalScanRequest): string {
  return [
    request.memberId,
    request.market,
    request.strategyMode ?? scannerStrategyForTimeframe(request.timeframe),
    request.timeframe,
    request.condition,
    request.cursor,
    request.batchSize,
  ].join(':');
}

function staleFallback(response: ScannerResponse, message: string, now: number): ScannerResponse {
  return {
    ...response,
    requestId: randomUUID(),
    cards: response.cards.map((card) => ({
      ...card,
      score: Math.min(card.score, 49),
      confidence: Math.min(card.confidence, 49),
      dataState: 'stale',
      signalState: 'INVALIDATED',
      strongSignalEligible: false,
      dataQuality: card.dataQuality
        ? {
          ...card.dataQuality,
          state: 'DATA_UNTRUSTED',
          score: Math.min(card.dataQuality.score, 49),
          strongSignalAllowed: false,
          issues: [
            ...card.dataQuality.issues,
            {
              code: 'STALE_TIMESTAMP',
              severity: 'blocking',
              message: '공급자 장애로 마지막 정상 결과를 stale fallback으로 사용합니다.',
            },
          ],
        }
        : card.dataQuality,
      warnings: [...new Set([...card.warnings, '마지막 정상 결과 fallback'])],
    })),
    alerts: [],
    failures: [{ symbol: '*', reason: 'provider_error', message }],
    execution: {
      ...response.execution,
      providerErrorCount: response.execution.providerErrorCount + 1,
      partial: true,
      timedOut: false,
      cancelled: false,
    },
    universe: { ...response.universe, partial: true, stale: true, source: 'last-good-cache' },
    dataState: 'stale',
    message,
    generatedAt: new Date(now).toISOString(),
    orderSubmitted: false,
    exchangeRequestSent: false,
  };
}

export interface CryptoSignalScanner {
  scan(request: CryptoSignalScanRequest): Promise<ScannerResponse>;
  clearCache(): void;
}

export function createCryptoSignalScannerService(
  providers: CryptoScannerProviders = defaultProviders,
): CryptoSignalScanner {
  const lastGood = new Map<string, { at: number; response: ScannerResponse }>();
  return {
    clearCache() {
      lastGood.clear();
    },
    async scan(request) {
      markScanActivity();
      const startedAt = providers.now();
      const strategyMode = request.strategyMode ?? scannerStrategyForTimeframe(request.timeframe);
      const contextTimeframe = scannerContextTimeframe(strategyMode) as CryptoTimeframe;
      const key = cacheKey({ ...request, strategyMode });
      let universeMs = 0;
      let spreadMs = 0;
      let filterMs = 0;
      let universe: CryptoUniverse;
      try {
        const universeStartedAt = providers.now();
        universe = await providers.getUniverse(request.market, request.signal);
        universeMs = Math.max(0, providers.now() - universeStartedAt);
      } catch (error) {
        if (request.signal?.aborted) throw error;
        const cached = lastGood.get(key);
        if (cached && providers.now() - cached.at <= CACHE_TTL_MS) {
          return staleFallback(cached.response, '공급자 오류로 마지막 정상 Scanner 결과를 stale 상태로 표시합니다.', providers.now());
        }
        throw error instanceof CryptoScannerProviderError
          ? error
          : new CryptoScannerProviderError(error instanceof Error ? error.message : 'CRYPTO_UNIVERSE_UNAVAILABLE');
      }

      const requestedBatchSize = Math.floor(request.batchSize) || 24;
      const forwardPublicSpot = request.market === 'spot'
        && request.memberId === 'forward-observer-public-only';
      // The Forward 60m Spot lane loads a primary candle series plus a context
      // candle series per symbol. Keep that public-only cycle at five symbols so
      // it performs at most ten Upbit candle-group requests before advancing the
      // cursor, without relaxing provider timeouts or Forward admission gates.
      const effectiveMaxBatchSize = forwardPublicSpot ? 5 : MAX_BATCH_SIZE;
      const batchSize = Math.max(5, Math.min(effectiveMaxBatchSize, requestedBatchSize));
      // Cursor position cannot depend on changing 24h volume ranks. Refresh
      // ticker values freely, but keep the same symbol order across pages.
      const orderedRows = [...universe.rows].sort((left, right) => left.symbol.localeCompare(right.symbol));
      const rosterId = createHash('sha256').update(JSON.stringify([request.market, universe.source,
        orderedRows.map(row => row.symbol)])).digest('hex');
      const cursor = Math.max(0, Math.min(orderedRows.length, Math.floor(request.cursor) || 0));
      const batch = orderedRows.slice(cursor, cursor + batchSize);
      const nextCursor = cursor + batch.length < universe.rows.length ? cursor + batch.length : null;
      // One batched orderbook request for the whole page avoids one provider
      // round trip per symbol, which otherwise serializes behind the public
      // request gate and pushes the scan past its deadline.
      let prefetchedSpreads: Map<string, CryptoSpread> | null = null;
      if (providers.getSpreads && batch.length > 0) {
        const spreadStartedAt = providers.now();
        const spreadPrefetch = linkedSignal(request.signal, Math.min(DEADLINE_MS, 2_500));
        try {
          prefetchedSpreads = await providers.getSpreads(request.market, batch, spreadPrefetch.signal);
        } catch (error) {
          if (request.signal?.aborted) throw request.signal.reason ?? error;
          prefetchedSpreads = null;
        } finally {
          spreadPrefetch.clear();
          spreadMs = Math.max(0, providers.now() - spreadStartedAt);
        }
      }
      const filterStartedAt = providers.now();
      const learnedNoiseFilter = await loadLearnedSignalFilter(request.market === 'spot' ? 'SPOT' : 'FUTURES').catch(() => null);
      filterMs = Math.max(0, providers.now() - filterStartedAt);
      // 유니버스·호가 프리페치에 쓴 시간도 전체 9초 예산에 포함한다. 그렇지 않으면
      // 브라우저 12초 타임아웃 직전까지 응답이 밀릴 수 있다(실측 11.9초).
      const prePoolElapsedMs = Math.max(0, providers.now() - startedAt);
      const workDeadlineMs = Math.max(1_000, Math.floor(DEADLINE_MS - prePoolElapsedMs));
      const scanSymbol = async (ticker: CryptoTicker, _index: number, signal: AbortSignal) => {
        const prefetchedSpread = prefetchedSpreads?.get(ticker.symbol);
        const [candles, contextCandles, spread] = await Promise.all([
          providers.getCandles(request.market, ticker.symbol, request.timeframe, signal),
          request.timeframe === contextTimeframe
            ? Promise.resolve<CryptoCandle[] | null>(null)
            : providers.getCandles(request.market, ticker.symbol, contextTimeframe, signal).catch(() => []),
          prefetchedSpread ? Promise.resolve(prefetchedSpread) : providers.getSpread(request.market, ticker, signal),
        ]);
        const candidate = analyze(
          { ...request, strategyMode },
          { ...ticker, ...spread },
          candles,
          spread,
          providers.now(),
        );
        if (!candidate) return null;
        const hardened = applyScannerQuantHardening({
          card: candidate,
          timeframe: request.timeframe,
          candles,
          contextCandles: contextCandles ?? candles,
          contextTimeframe,
          strategyMode,
          allowShort: request.market === 'futures',
          now: providers.now(),
        });
        return applyNoiseFilterToCard({
          card: hardened,
          lane: request.market === 'spot' ? 'SPOT' : 'FUTURES',
          timeframe: request.timeframe,
          candles,
          contextCandles: contextCandles?.length ? contextCandles : candles,
          nowMs: providers.now(),
          learnedFilter: learnedNoiseFilter,
        });
      };
      let work = await runBoundedWorkPool(
        batch,
        scanSymbol,
        {
          concurrency: cryptoScanConcurrency(),
          deadlineMs: workDeadlineMs,
          itemTimeoutMs: ITEM_TIMEOUT_MS,
          signal: request.signal,
          now: providers.now,
          admission: {
            identity: {
              provider: 'crypto-scanner',
              domain: request.market,
              operationClass: 'asset-scan',
            },
          },
        },
      );
      // 타임아웃 종목은 남은 예산 안에서 한 번만 다시 시도한다(2026-12-24 실측:
      // 선물 1D 한 페이지 10종목 중 5종목이 일시 timeout → 해당 레인 미검증 →
      // 전체 스냅샷 신선도 false → 신호검색기 멈춤 알림). 실패가 확정된 종목·남은
      // 시간이 부족한 경우는 재시도하지 않고 기존 실패 기록을 그대로 유지한다.
      if (work.timedOutCount > 0 && !work.deadlineReached && !work.aborted && !request.signal?.aborted) {
        const retryIndexes = work.outcomes
          .filter((outcome) => outcome.status === 'timed_out')
          .map((outcome) => outcome.index);
        const remainingMs = DEADLINE_MS - Math.max(0, providers.now() - startedAt);
        if (retryIndexes.length > 0 && remainingMs > 300) {
          const retryBatch = retryIndexes.map((index) => batch[index]);
          const retryWork = await runBoundedWorkPool(
            retryBatch,
            (ticker, retryIndex, signal) => scanSymbol(ticker, retryIndexes[retryIndex] ?? 0, signal),
            {
              concurrency: cryptoScanConcurrency(),
              deadlineMs: Math.max(1, Math.floor(Math.min(ITEM_TIMEOUT_MS + 500, remainingMs))),
              itemTimeoutMs: ITEM_TIMEOUT_MS,
              signal: request.signal,
              now: providers.now,
              admission: {
                identity: {
                  provider: 'crypto-scanner',
                  domain: request.market,
                  operationClass: 'asset-scan',
                },
              },
            },
          );
          // 재시도가 성공한 종목만 교체한다. 다시 timeout·거부된 종목은 첫 시도의
          // 실패 기록을 그대로 남겨 실패 원인을 잃지 않는다.
          const recovered = new Map<number, typeof work.outcomes[number]>();
          for (const outcome of retryWork.outcomes) {
            const originalIndex = retryIndexes[outcome.index];
            if (originalIndex == null || outcome.status !== 'fulfilled') continue;
            recovered.set(originalIndex, { ...outcome, index: originalIndex });
          }
          if (recovered.size > 0) {
            const outcomes = work.outcomes.map((outcome) => recovered.get(outcome.index) ?? outcome);
            work = {
              ...work,
              outcomes,
              startedCount: outcomes.length,
              fulfilledCount: outcomes.filter((outcome) => outcome.status === 'fulfilled').length,
              rejectedCount: outcomes.filter((outcome) => outcome.status === 'rejected').length,
              timedOutCount: outcomes.filter((outcome) => outcome.status === 'timed_out').length,
              elapsedMs: work.elapsedMs + retryWork.elapsedMs,
            };
          }
        }
      }
      const scanElapsedMs = Math.max(0, providers.now() - startedAt);
      if (scanElapsedMs > 8_000 || work.elapsedMs > 7_000 || work.timedOutCount > 3) {
        console.log('[crypto-scan] scan-phases', JSON.stringify({
          market: request.market, timeframe: request.timeframe, batch: batch.length,
          scanElapsedMs, universeMs, spreadMs, filterMs, poolMs: work.elapsedMs,
          workDeadlineMs, started: work.startedCount, completed: work.fulfilledCount,
          rejected: work.rejectedCount, timeout: work.timedOutCount,
        }));
      }
      if (request.signal?.aborted || work.aborted) throw request.signal?.reason ?? new Error('CRYPTO_SCAN_ABORTED');

      const failures: ScannerFailure[] = work.outcomes
        .filter((outcome) => outcome.status !== 'fulfilled' || outcome.value == null)
        .map((outcome) => ({
          symbol: batch[outcome.index]?.symbol ?? 'UNKNOWN',
          reason: outcome.status === 'timed_out'
            ? 'timeout' as const
            : outcome.status === 'rejected'
              ? 'provider_error' as const
              : 'invalid_data' as const,
          message: outcome.status === 'timed_out'
            ? `종목별 ${ITEM_TIMEOUT_MS}ms timeout`
            : outcome.reason instanceof Error
              ? outcome.reason.message.slice(0, 180)
              : '유효한 캔들·시세를 만들지 못했습니다.',
        }));
      if (failures.length > 0) {
        const codes = failures.slice(0, 8)
          .map((failure) => `${failure.symbol}:${safeCryptoScanFailureCode(failure)}`);
        console.warn(`[SCANNER_FAILURES] market=${request.market} timeframe=${request.timeframe} failed=${failures.length}/${batch.length} ${codes.join(',')}`);
      }
      const evaluatedCards = work.outcomes
        .filter((outcome): outcome is typeof outcome & { value: ScannerSignalCard } => (
          outcome.status === 'fulfilled' && outcome.value != null
        ))
        .map((outcome) => outcome.value)
        .filter((card) => request.minimumScore == null || card.score >= request.minimumScore)
        .filter((card) => request.maximumRiskScore == null
          || (card.riskScore != null && card.riskScore <= request.maximumRiskScore))
        .sort((left, right) => right.score - left.score
          || right.confidence - left.confidence
          || right.dataCompleteness - left.dataCompleteness
          || (right.tradingValue ?? -1) - (left.tradingValue ?? -1)
          || left.symbol.localeCompare(right.symbol));
      // 데이터 품질 게이트가 차단한 카드(예: 공개 거래소 피드의 저유동성 시간봉 공백)는
      // 어떤 신호·랭킹에도 쓸 수 없다. 응답 카드 목록에서 제외하고 분석 데이터 부족으로
      // 집계해 근거를 남긴다. 안전 규칙(strongSignalAllowed=false)은 그대로 유지된다.
      const qualityExcludedCount = evaluatedCards
        .filter((card) => card.dataQuality?.state === 'DATA_UNTRUSTED').length;
      const cards = evaluatedCards
        .filter((card) => card.dataQuality?.state !== 'DATA_UNTRUSTED');
      const lifecycle = applyScannerSignalLifecycle(request.memberId, cards, providers.now());
      const partial = work.deadlineReached
        || work.startedCount < batch.length
        || work.rejectedCount > 0
        || work.timedOutCount > 0
        || universe.providerErrorCount > 0;
      const timedOut = work.deadlineReached || work.timedOutCount > 0;
      if (batch.length > 0 && work.fulfilledCount === 0) {
        const cached = lastGood.get(key);
        if (cached && providers.now() - cached.at <= CACHE_TTL_MS) {
          return staleFallback(cached.response, '모든 종목 분석이 실패해 마지막 정상 결과를 stale 상태로 표시합니다.', providers.now());
        }
        // 제한 시간 초과로 한 종목도 못 마친 경우는 502 공급자 장애가 아니라
        // 분석 보류(REQUEST_TIMEOUT) 응답으로 돌려줘야 화면이 원인을 잘못 안내하지 않는다.
        if (!timedOut) throw new CryptoScannerProviderError('CRYPTO_BATCH_UNAVAILABLE');
      }
      const hasUntrusted = lifecycle.cards.some((card) => card.dataQuality?.state === 'DATA_UNTRUSTED');
      const response: ScannerResponse = {
        ok: true,
        requestId: randomUUID(),
        assetClass: request.market === 'spot' ? 'coin_spot' : 'coin_futures',
        market: request.market === 'spot' ? 'UPBIT_KRW' : 'BITGET_USDT_FUTURES',
        timeframe: request.timeframe,
        cards: lifecycle.cards,
        alerts: lifecycle.alerts,
        failures,
        execution: {
          requestedCount: batch.length,
          startedCount: work.startedCount,
          completedCount: work.fulfilledCount,
          excludedCount: Math.max(0, work.fulfilledCount - lifecycle.cards.length),
          insufficientDataCount: qualityExcludedCount,
          providerErrorCount: work.rejectedCount + universe.providerErrorCount,
          timeoutCount: work.timedOutCount,
          partial,
          timedOut,
          cancelled: false,
          duplicate: false,
          elapsedMs: Math.max(work.elapsedMs, providers.now() - startedAt),
          deadlineMs: DEADLINE_MS,
          itemTimeoutMs: ITEM_TIMEOUT_MS,
          maxConcurrency: work.maxConcurrency,
        },
        universe: {
          rosterId,
          totalCount: universe.rows.length,
          cursor,
          nextCursor,
          source: universe.source,
          partial: universe.providerErrorCount > 0,
          stale: false,
          listingStatusCoverage: 'listed-or-unknown',
        },
        dataState: hasUntrusted ? 'untrusted' : partial ? 'partial' : 'complete',
        message: hasUntrusted
          ? 'Data Quality Gate가 신뢰할 수 없는 코인 데이터를 강한 신호에서 제외했습니다.'
          : partial
            ? timedOut
              ? `제한 시간(${Math.round(DEADLINE_MS / 1000)}초) 안에 ${work.fulfilledCount}/${batch.length}종목만 분석을 마쳤습니다${work.timedOutCount > 0 ? ` · ${work.timedOutCount}종목 보류` : ''}. 확인된 후보만 표시합니다.`
              : `일부 종목은 시장데이터를 받지 못해 ${work.fulfilledCount}/${batch.length}종목의 확인된 결과만 표시합니다.`
            : lifecycle.cards.length
              ? `${work.fulfilledCount}종목 ${strategyMode === 'scalping' ? '단타' : '스윙'} 공개 데이터 분석을 완료했습니다.`
              : '현재 묶음에서 선택 조건을 충족한 결과가 없습니다.',
        generatedAt: new Date(providers.now()).toISOString(),
        orderSubmitted: false,
        exchangeRequestSent: false,
      };
      if (work.fulfilledCount > 0) lastGood.set(key, { at: providers.now(), response });
      return response;
    },
  };
}

export const CryptoSignalScannerService = createCryptoSignalScannerService();

export function clearCryptoScannerCacheForTests(): void {
  CryptoSignalScannerService.clearCache();
}
