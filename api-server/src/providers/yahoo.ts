import type { CatalogEntry } from '../data/catalog';
import type { Candle, Quote } from '../sample/types';

type YahooChartQuote = {
  open?: Array<number | null>;
  high?: Array<number | null>;
  low?: Array<number | null>;
  close?: Array<number | null>;
  volume?: Array<number | null>;
};

type YahooChartResult = {
  meta?: {
    symbol?: string;
    currency?: string;
    regularMarketPrice?: number;
    regularMarketTime?: number;
    regularMarketVolume?: number;
    regularMarketDayHigh?: number;
    regularMarketDayLow?: number;
    previousClose?: number;
    regularMarketPreviousClose?: number;
    /** Close before the requested range starts (about a month ago for 1mo). Never a daily previous close. */
    chartPreviousClose?: number;
    gmtoffset?: number;
  };
  timestamp?: number[];
  indicators?: {
    quote?: YahooChartQuote[];
  };
};

export interface YahooIndexQuote {
  price: number;
  changeAmount: number;
  changePercent: number;
  spark: number[];
  unit?: 'index' | 'krw' | 'usd';
  updatedAt: string;
}

// The stock Scanner has a four-second per-symbol budget. Keep each Yahoo
// public chart attempt below that budget, including the delayed hedge. The
// deadline also terminates non-cooperative transports; abort alone is not enough.
const YAHOO_CHART_BUDGET_MS = 2_800;
// 공개 스캐너는 페이지 예산 45초·아이템 타임아웃 15초를 쓴다. 전역 게이트에서 대기한
// 시간은 아래에서 예산에 포함하지 않고, 실제 네트워크 요청이 시작된 뒤 6초를 허용한다.
// (대기 시간을 포함하면 페이지 후미 종목이 404/정상 응답 전에 YAHOO_CHART_BUDGET_EXCEEDED 로
// 실패해 US_MID_LONG_1D 페이지 전체가 SEARCH_FAILURE 가 된다 — 2026-12-22 AEG·ARR-C·BST·BW-A 실측)
// 예산 초과는 일시적 연결 지연일 수 있으므로 공개 스캐너에 한해 한 번 더 시도한다.
const YAHOO_SCANNER_CHART_BUDGET_MS = 6_000;
const YAHOO_SCANNER_CHART_ATTEMPTS = 2;
const YAHOO_SCANNER_RETRY_DELAY_MS = 150;
// 정상 응답은 0.3~0.6초면 온다. 180ms 면 query2 까지 거의 모든 요청에서 중복 발송되어
// Yahoo 요청량이 2배가 되고 엣지 429(IP 차단)를 유발한다(2026-12-21 실측). 느린 응답·장애 때만 대체 호스트를 붙인다.
const YAHOO_HEDGE_DELAY_MS = 900;

export interface YahooChartRequestOptions {
  signal?: AbortSignal;
  purpose?: 'scanner';
  exchange?: string | null;
}

function cleanTicker(value: unknown) {
  return String(value ?? '').trim().toUpperCase();
}

function safeNumber(value: unknown, fallback = 0) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;

  if (typeof value === 'string') {
    const parsed = Number(value.replace(/[,\s$%]/g, ''));

    if (Number.isFinite(parsed)) return parsed;
  }

  return fallback;
}

function isKrTicker(ticker: string) {
  return /^\d{6}$/.test(ticker);
}

function isQualifiedKrTicker(ticker: string) {
  return /^\d{6}\.(?:KS|KQ)$/u.test(ticker);
}

function getTickerFromEntry(entryOrTicker: CatalogEntry | string) {
  if (typeof entryOrTicker === 'string') return cleanTicker(entryOrTicker);

  return cleanTicker((entryOrTicker as any).ticker);
}

function getNameFromEntry(entryOrTicker: CatalogEntry | string, fallback: string) {
  if (typeof entryOrTicker === 'string') return fallback;

  return String((entryOrTicker as any).name ?? fallback);
}

function yahooSymbol(ticker: string, options: YahooChartRequestOptions = {}) {
  const clean = cleanTicker(ticker);

  // Preserve an already-qualified Korean Yahoo symbol. Without this guard,
  // 005930.KS / 247540.KQ can be mistaken for a US class-share ticker and
  // rewritten to 005930-KS / 247540-KQ, which Yahoo correctly returns as 404.
  if (isQualifiedKrTicker(clean)) return clean;
  if (isKrTicker(clean)) {
    const exchange = String(options.exchange ?? '').toUpperCase();
    if (/KOSDAQ|코스닥/u.test(exchange)) return `${clean}.KQ`;
    // KRX 파인더의 ETF·ETN 상품은 exchange가 'ETF·ETN'으로 온다(유가증권시장 상장).
    // 2026-12-21 공개 사이클에서 069500(KODEX 200)·102110(TIGER 200)이 매핑 거부로
    // KR 3레인 전체가 cursor 80에 고착됐다. ETF·ETN도 .KS로 조회한다.
    const krEtfProduct = /^(?:ETF|ETF[·.]ETN|ETN)$/u.test(exchange);
    if (options.purpose === 'scanner' && !krEtfProduct && !/^(?:KOSPI|코스피|유가증권)$/u.test(exchange)) {
      throw new Error('YAHOO_PROVIDER_KR_EXCHANGE_MAPPING_UNAVAILABLE');
    }
    return `${clean}.KS`;
  }
  if (/^[A-Z0-9]+\.[A-Z0-9]+$/u.test(clean)) return clean.replace(/\./gu, '-');

  return clean;
}

const YAHOO_RATE_LIMIT_RETRIES = 3;
// 2026-12-21 18:20/18:25 KST 공개 사이클에서 KR_SWING_60M(6건)·US_SWING_60M(7건)이
// 짧은 350/700ms 재시도로도 429를 피하지 못해 페이지 전체가 SEARCH_FAILURE가 됐다.
// 개별 chart 조회 예산(YAHOO_CHART_BUDGET_MS=2800ms) 안에서 429를 3회까지 재시도한다
// (200+500+1000=1.7초, Retry-After는 최대 1.5초까지만 존중). 지속 429는 예산 초과로 실패한다.
const YAHOO_RATE_LIMIT_BACKOFF_MS: readonly number[] = [200, 500, 1000];
const YAHOO_RATE_LIMIT_AFTER_MAX_MS = 1500;

// 2026-12-21 19:30 KST: 공개 스캐너가 5분마다 KR/US 6레인 × 20종목 × (캔들 1~2 + 시세 1)
// 최대 ~280건을 버스트로 보내 Yahoo 엣지가 이 서버 IP 에 지속 HTTP 429
// (Edge: Too Many Requests)를 반환했다. 429 재시도가 트래픽을 증폭시켜 몇 시간 동안
// KR/US 레인이 SEARCH_FAILURE 로 멈췄다. 전역 요청 페이싱 + 서킷브레이커 + scanner 캐시로
// 요청량을 줄이고 차단 중에는 요청을 보내지 않는다.
function envInt(name: string, fallback: number, minimum = 0): number {
  const value = Number(process.env[name]);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(minimum, Math.trunc(value));
}
const YAHOO_MAX_CONCURRENT = envInt('YAHOO_MAX_CONCURRENT', 2, 1);
const YAHOO_MIN_REQUEST_INTERVAL_MS = envInt('YAHOO_MIN_REQUEST_INTERVAL_MS', 300, 0);
const YAHOO_429_BREAKER_COUNT = envInt('YAHOO_429_BREAKER_COUNT', 4, 1);
const YAHOO_429_BREAKER_WINDOW_MS = envInt('YAHOO_429_BREAKER_WINDOW_MS', 10_000, 1_000);
const YAHOO_429_COOLDOWN_MS = envInt('YAHOO_429_COOLDOWN_MS', 30_000, 0);
const YAHOO_SCANNER_CACHE_TTL_MS = envInt('YAHOO_SCANNER_CACHE_TTL_MS', 60_000, 0);

type YahooWaiter = {
  resolve: () => void;
  reject: (reason: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
};

let yahooActiveRequests = 0;
let yahooIntervalBlocked = false;
let yahooIntervalTimer: ReturnType<typeof setTimeout> | undefined;
const yahooWaiters: YahooWaiter[] = [];
const yahooRecent429: number[] = [];
let yahooCooldownUntil = 0;
const yahooScannerChartCache = new Map<string, { result: YahooChartResult; expiresAt: number }>();
const yahooScannerChartInFlight = new Map<string, Promise<YahooChartResult>>();

function cleanupYahooWaiter(waiter: YahooWaiter): void {
  if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
}

function yahooCooldownActive(): boolean {
  return Date.now() < yahooCooldownUntil;
}

function yahooRecentlyRateLimited(withinMs = 5_000): boolean {
  if (yahooCooldownActive()) return true;
  const now = Date.now();
  return yahooRecent429.some((at) => now - at <= withinMs);
}

function noteYahoo429(): void {
  const now = Date.now();
  yahooRecent429.push(now);
  while (yahooRecent429.length > 0 && now - yahooRecent429[0] > YAHOO_429_BREAKER_WINDOW_MS) yahooRecent429.shift();
  if (yahooRecent429.length >= YAHOO_429_BREAKER_COUNT && YAHOO_429_COOLDOWN_MS > 0) {
    yahooCooldownUntil = Math.max(yahooCooldownUntil, now + YAHOO_429_COOLDOWN_MS);
    yahooRecent429.length = 0;
    console.warn(`[YAHOO_429_BREAKER] open cooldownMs=${YAHOO_429_COOLDOWN_MS}`);
  }
}

function pumpYahooWaiters(): void {
  while (!yahooIntervalBlocked && yahooWaiters.length > 0 && yahooActiveRequests < YAHOO_MAX_CONCURRENT) {
    if (yahooCooldownActive()) {
      // 쿨다운 중에는 대기자 전부를 즉시 실패시켜 Yahoo 로 추가 요청을 보내지 않는다.
      for (const pending of yahooWaiters.splice(0)) {
        cleanupYahooWaiter(pending);
        pending.reject(new Error('YAHOO_RATE_LIMIT_COOLDOWN'));
      }
      return;
    }
    const waiter = yahooWaiters.shift() as YahooWaiter;
    cleanupYahooWaiter(waiter);
    if (waiter.signal?.aborted) {
      waiter.reject(waiter.signal.reason ?? new Error('YAHOO_CHART_ABORTED'));
      continue;
    }
    yahooActiveRequests += 1;
    if (YAHOO_MIN_REQUEST_INTERVAL_MS > 0) {
      yahooIntervalBlocked = true;
      yahooIntervalTimer = setTimeout(() => {
        yahooIntervalTimer = undefined;
        yahooIntervalBlocked = false;
        pumpYahooWaiters();
      }, YAHOO_MIN_REQUEST_INTERVAL_MS);
    }
    waiter.resolve();
  }
}

function acquireYahooRequestSlot(signal?: AbortSignal, priority = false): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('YAHOO_CHART_ABORTED'));
  if (yahooCooldownActive()) return Promise.reject(new Error('YAHOO_RATE_LIMIT_COOLDOWN'));
  return new Promise<void>((resolve, reject) => {
    const waiter: YahooWaiter = { resolve, reject, signal };
    if (signal) {
      waiter.onAbort = () => {
        const index = yahooWaiters.indexOf(waiter);
        if (index >= 0) yahooWaiters.splice(index, 1);
        reject(signal.reason ?? new Error('YAHOO_CHART_ABORTED'));
      };
      signal.addEventListener('abort', waiter.onAbort, { once: true });
    }
    // 429 재시도는 대기열 맨 앞으로 보낸다(재시도가 뒤에 줄 서면 아이템 예산 10초를 넘겨
    // ADC-A 처럼 한 종목만 YAHOO_CHART_BUDGET_EXCEEDED 로 페이지 전체를 실패시켰다).
    if (priority) yahooWaiters.unshift(waiter);
    else yahooWaiters.push(waiter);
    pumpYahooWaiters();
  });
}

function releaseYahooRequestSlot(): void {
  yahooActiveRequests = Math.max(0, yahooActiveRequests - 1);
  pumpYahooWaiters();
}

export function resetYahooRequestGateForTests(): void {
  yahooActiveRequests = 0;
  yahooIntervalBlocked = false;
  if (yahooIntervalTimer) clearTimeout(yahooIntervalTimer);
  yahooIntervalTimer = undefined;
  for (const waiter of yahooWaiters.splice(0)) {
    cleanupYahooWaiter(waiter);
    waiter.reject(new Error('YAHOO_CHART_ABORTED'));
  }
  yahooRecent429.length = 0;
  yahooCooldownUntil = 0;
  yahooScannerChartCache.clear();
  yahooScannerChartInFlight.clear();
}

function waitMs(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error('YAHOO_CHART_ABORTED')); return; }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason ?? new Error('YAHOO_CHART_ABORTED')); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function fetchJson<T>(
  url: string,
  signal?: AbortSignal,
  onNetworkStart?: () => void,
): Promise<T> {
  // Yahoo는 순간적인 레이트리밋(HTTP 429)을 자주 돌려준다. 한 종목이 429를 맞으면
  // 20종목 페이지 전체가 SEARCH_FAILURE가 되어 공개 사이클이 15분간 멈춘다(2026-12-21 KR 069500·102110 실측).
  // 429만 짧게(350ms·700ms) 재시도하고, 그 밖의 상태는 기존처럼 즉시 실패시킨다.
  for (let attempt = 0; ; attempt += 1) {
    if (signal?.aborted) throw signal.reason ?? new Error('YAHOO_CHART_ABORTED');
    await acquireYahooRequestSlot(signal, attempt > 0);
    let retryAfterHeaderMs = 0;
    try {
      // hedge 타이머는 게이트 대기 시간이 아니라 실제 네트워크 시작 시점부터 센다.
      // 대기 시간을 포함하면 정상 요청에서도 query2 가 항상 발사되어 대기열이 폭주한다.
      if (attempt === 0) onNetworkStart?.();
      const res = await fetch(url, {
        redirect: 'follow',
        signal,
        headers: {
          accept: 'application/json,text/plain,*/*',
          'accept-language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
          'user-agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
        },
      });
      if (res.ok) return (await res.json()) as T;
      if (res.status !== 429) throw new Error(`YAHOO_CHART_HTTP_${res.status}`);
      const retryAfterSec = Number(res.headers?.get?.('retry-after'));
      if (Number.isFinite(retryAfterSec) && retryAfterSec >= 0) {
        retryAfterHeaderMs = Math.min(retryAfterSec * 1000, YAHOO_RATE_LIMIT_AFTER_MAX_MS);
      }
    } finally {
      releaseYahooRequestSlot();
    }

    noteYahoo429();
    if (attempt < YAHOO_RATE_LIMIT_RETRIES) {
      const backoff = YAHOO_RATE_LIMIT_BACKOFF_MS[Math.min(attempt, YAHOO_RATE_LIMIT_BACKOFF_MS.length - 1)];
      await waitMs(Math.max(retryAfterHeaderMs, backoff), signal);
      continue;
    }
    throw new Error('YAHOO_CHART_HTTP_429');
  }
}

async function validChart(
  url: string,
  signal: AbortSignal,
  onNetworkStart?: () => void,
): Promise<YahooChartResult> {
  const data = await fetchJson<any>(url, signal, onNetworkStart);
  const result = data?.chart?.result?.[0];
  if (!result?.indicators?.quote?.[0]) throw new Error(`YAHOO_CHART_EMPTY_RESULT:${url}`);
  return result as YahooChartResult;
}

async function hedgedYahooChart(
  urls: [string, string],
  signal?: AbortSignal,
  budgetMs: number = YAHOO_CHART_BUDGET_MS,
  options: { budgetStartsOnNetwork?: boolean } = {},
): Promise<YahooChartResult> {
  if (signal?.aborted) throw signal.reason ?? new Error('YAHOO_CHART_ABORTED');
  const controllers = [new AbortController(), new AbortController()];
  let finished = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let hedgeTimer: ReturnType<typeof setTimeout> | undefined;
  let rejectDeadline: (reason: unknown) => void = () => {};
  const deadline = new Promise<never>((_resolve, reject) => { rejectDeadline = reject; });
  const abort = (reason: unknown) => {
    controllers.forEach(controller => controller.abort(reason));
    rejectDeadline(reason);
  };
  const onAbort = () => abort(signal?.reason ?? new Error('YAHOO_CHART_ABORTED'));
  signal?.addEventListener('abort', onAbort, { once: true });
  const startBudget = () => {
    if (timer || finished) return;
    timer = setTimeout(() => abort(new Error('YAHOO_CHART_BUDGET_EXCEEDED')), budgetMs);
  };
  if (!options.budgetStartsOnNetwork) startBudget();
  let signalStart: (outcome: 'started' | 'failed') => void = () => {};
  const startEvent = new Promise<'started' | 'failed'>((resolve) => { signalStart = resolve; });
  const first = validChart(urls[0], controllers[0].signal, () => { startBudget(); signalStart('started'); });
  const second = new Promise<YahooChartResult>((resolve, reject) => {
    startEvent.then((outcome) => {
      if (finished || signal?.aborted) return;
      // 첫 요청이 네트워크에 나가기도 전에 실패(예: 429 쿨다운)하면 대체 호스트도 보내지 않는다.
      if (outcome === 'failed') { reject(new Error('YAHOO_HEDGE_SKIPPED')); return; }
      hedgeTimer = setTimeout(() => {
        if (finished || signal?.aborted) return;
        // 방금 429 를 받았다면 대체 호스트 요청을 보내지 않는다(429 중 트래픽 2배 증폭 방지).
        if (yahooRecentlyRateLimited()) { reject(new Error('YAHOO_HEDGE_SKIPPED')); return; }
        validChart(urls[1], controllers[1].signal).then(resolve, reject);
      }, YAHOO_HEDGE_DELAY_MS);
    });
  });
  first.then(() => undefined, () => signalStart('failed'));

  try {
    return await Promise.race([Promise.any([first, second]), deadline]);
  } catch (error) {
    if (error instanceof AggregateError) {
      const details = error.errors.map((item) => item instanceof Error ? item.message : String(item)).join('|');
      throw new Error(`YAHOO_HEDGED_PAIR_FAILED:${details}`);
    }
    throw error;
  } finally {
    finished = true;
    clearTimeout(timer);
    clearTimeout(hedgeTimer);
    signal?.removeEventListener('abort', onAbort);
    controllers[0].abort();
    controllers[1].abort();
  }
}

async function fetchYahooChart(
  symbol: string,
  params?: { range: string; interval: string },
  signal?: AbortSignal,
  purpose?: 'scanner',
): Promise<YahooChartResult> {
  const encoded = encodeURIComponent(symbol);

  // A single 1mo/1d request is sufficient for quote/previous-close fields and
  // avoids spending a second full network budget on a 5d fallback. Explicit
  // candle requests still use their requested timeframe/range.
  const query = params
    ? [
        params.range
          ? `range=${params.range}&interval=${params.interval}`
          : `period1=0&period2=9999999999&interval=${params.interval}`,
      ]
    : ['range=1mo&interval=1d'];
  const cacheable = purpose === 'scanner' && YAHOO_SCANNER_CACHE_TTL_MS > 0;

  const scanner = purpose === 'scanner';
  const errors: string[] = [];
  for (const q of query) {
    const cacheKey = `${symbol}|${q}`;
    if (cacheable) {
      const cached = yahooScannerChartCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        if (signal?.aborted) throw signal.reason ?? new Error('YAHOO_CHART_ABORTED');
        return cached.result;
      }
      if (cached) yahooScannerChartCache.delete(cacheKey);
    }
    try {
      // 같은 scanner 차트 요청(예: 15m 캔들과 그 meta 를 쓰는 시세)이 동시에 오면 in-flight 로 합친다.
      let pending = cacheable ? yahooScannerChartInFlight.get(cacheKey) : undefined;
      if (!pending) {
        const urls: [string, string] = [
          `https://query1.finance.yahoo.com/v8/finance/chart/${encoded}?${q}`,
          `https://query2.finance.yahoo.com/v8/finance/chart/${encoded}?${q}`,
        ];
        const budgetMs = scanner ? YAHOO_SCANNER_CHART_BUDGET_MS : YAHOO_CHART_BUDGET_MS;
        const attempts = scanner ? YAHOO_SCANNER_CHART_ATTEMPTS : 1;
        pending = (async () => {
          let lastError: unknown;
          for (let attempt = 0; attempt < attempts; attempt += 1) {
            try {
              return await hedgedYahooChart(urls, signal, budgetMs, { budgetStartsOnNetwork: scanner });
            } catch (error) {
              lastError = error;
              const message = error instanceof Error ? error.message : String(error);
              const retryable = attempt + 1 < attempts
                && !signal?.aborted
                && message.includes('YAHOO_CHART_BUDGET_EXCEEDED');
              if (!retryable) throw error;
              await waitMs(YAHOO_SCANNER_RETRY_DELAY_MS, signal);
            }
          }
          throw lastError;
        })().then(result => {
          if (result.meta?.symbol && cleanTicker(result.meta.symbol) !== cleanTicker(symbol)) {
            throw new Error('YAHOO_PROVIDER_SYMBOL_MISMATCH');
          }
          return result;
        });
        if (cacheable) {
          yahooScannerChartInFlight.set(cacheKey, pending);
          const settle = () => {
            if (yahooScannerChartInFlight.get(cacheKey) === pending) yahooScannerChartInFlight.delete(cacheKey);
          };
          pending.then(settle, settle);
        }
      }
      const result = await pending;
      if (cacheable) {
        if (yahooScannerChartCache.size >= 500) {
          const now = Date.now();
          for (const [key, entry] of yahooScannerChartCache) {
            if (entry.expiresAt <= now) yahooScannerChartCache.delete(key);
          }
          if (yahooScannerChartCache.size >= 500) yahooScannerChartCache.clear();
        }
        yahooScannerChartCache.set(cacheKey, { result, expiresAt: Date.now() + YAHOO_SCANNER_CACHE_TTL_MS });
      }
      return result;
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
    }
  }

  throw new Error(`YAHOO_PROVIDER_MARKER_20260711_FAILED:${symbol}:${errors.join('|')}`);
}

function lastValidIndex(values: Array<number | null | undefined>) {
  for (let index = values.length - 1; index >= 0; index -= 1) {
    const value = values[index];

    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return index;
    }
  }

  return -1;
}

function exchangeDayKey(epochSeconds: number, gmtOffsetSeconds: number): string {
  return new Date((epochSeconds + gmtOffsetSeconds) * 1000).toISOString().slice(0, 10);
}

/**
 * Daily previous close for a quote built from a daily-bar chart response.
 *
 * `meta.chartPreviousClose` is the close *before the requested range starts*
 * (about one month ago for range=1mo), so using it as the previous close turns
 * the daily change into a monthly change. Instead:
 * - when the last valid bar is today's session bar, use the prior valid bar's close;
 * - when today's bar is not in the series yet (regularMarketTime is on a later
 *   exchange day than the last bar), the last bar itself is the previous close;
 * - otherwise fall back to meta.regularMarketPreviousClose / meta.previousClose.
 */
export function resolveYahooDailyPreviousClose(
  result: YahooChartResult,
  closes: Array<number | null | undefined>,
  lastIndex: number,
): number {
  const gmtOffset = safeNumber(result.meta?.gmtoffset, 0);
  const marketTime = safeNumber(result.meta?.regularMarketTime, Number.NaN);
  const lastBarTime = safeNumber(result.timestamp?.[lastIndex], Number.NaN);
  const marketPrice = safeNumber(result.meta?.regularMarketPrice);

  if (
    lastIndex >= 0
    && Number.isFinite(marketTime) && marketTime > 0
    && Number.isFinite(lastBarTime) && lastBarTime > 0
    && marketPrice > 0
    && exchangeDayKey(marketTime, gmtOffset) > exchangeDayKey(lastBarTime, gmtOffset)
  ) {
    const lastClose = safeNumber(closes[lastIndex]);
    if (lastClose > 0) return lastClose;
  }

  for (let i = lastIndex - 1; i >= 0; i -= 1) {
    const candidate = safeNumber(closes[i]);
    if (candidate > 0) return candidate;
  }

  return safeNumber(result.meta?.regularMarketPreviousClose)
    || safeNumber(result.meta?.previousClose);
}

function yahooProviderTimestamp(result: YahooChartResult, index: number): string {
  const regularMarketTime = safeNumber(result.meta?.regularMarketTime, Number.NaN);
  const candleTime = safeNumber(result.timestamp?.[index], Number.NaN);
  const providerSeconds = Number.isFinite(regularMarketTime) && regularMarketTime > 0
    ? regularMarketTime
    : candleTime;
  const providerMs = providerSeconds * 1000;

  if (
    !Number.isFinite(providerMs)
    || providerMs <= 0
    || providerMs > Date.now() + 5 * 60 * 1000
  ) {
    throw new Error('YAHOO_PROVIDER_TIMESTAMP_INVALID');
  }

  return new Date(providerMs).toISOString();
}

function normalizeYahooCandles(result: YahooChartResult): Candle[] {
  const quote = result.indicators?.quote?.[0];
  if (!result.timestamp?.length || !quote) return [];

  return result.timestamp
    .map((timestamp, index) => {
      const close = safeNumber(quote.close?.[index]);

      return {
        time: new Date(timestamp * 1000).toISOString(),
        open: safeNumber(quote.open?.[index]),
        high: safeNumber(quote.high?.[index]),
        low: safeNumber(quote.low?.[index]),
        close,
        volume: safeNumber(quote.volume?.[index]),
      } as Candle;
    })
    .filter((candle) => candle.close > 0);
}

function aggregateContinuousCandles(
  rows: Candle[],
  size: number,
  maximumGapMs: number,
): Candle[] {
  if (size <= 1) return rows;

  const output: Candle[] = [];
  let chunk: Candle[] = [];

  const flush = () => {
    if (chunk.length === size) {
      output.push({
        time: chunk[0].time,
        open: chunk[0].open,
        high: Math.max(...chunk.map((item) => item.high)),
        low: Math.min(...chunk.map((item) => item.low)),
        close: chunk[chunk.length - 1].close,
        volume: chunk.reduce((sum, item) => sum + item.volume, 0),
      });
    }
    chunk = [];
  };

  for (const row of rows) {
    if (chunk.length > 0) {
      const previousMs = Date.parse(String(chunk[chunk.length - 1].time));
      const currentMs = Date.parse(String(row.time));
      const contiguous = Number.isFinite(previousMs)
        && Number.isFinite(currentMs)
        && currentMs > previousMs
        && currentMs - previousMs <= maximumGapMs;

      if (!contiguous) flush();
    }

    chunk.push(row);
    if (chunk.length === size) flush();
  }

  flush();
  return output;
}

export function aggregateYahooDerivedTimeframe(timeframe: string, rows: Candle[]): Candle[] {
  switch (String(timeframe)) {
    case '3m':
      return aggregateContinuousCandles(rows, 3, 90_000);
    case '4H':
      return aggregateContinuousCandles(rows, 4, 90 * 60_000);
    default:
      return rows;
  }
}

// 공개 스캐너 전용: 15m 차트 응답의 meta 만으로 시세를 만든다.
// 15m 캔들 요청과 URL 이 같아 in-flight/캐시로 합쳐지므로 종목당 시세 요청 1건이 사라진다.
function yahooIntradayScannerQuote(
  result: YahooChartResult,
  ticker: string,
  symbol: string,
  entryOrTicker: CatalogEntry | string,
): Partial<Quote> | null {
  const meta = result.meta;
  const quote = result.indicators?.quote?.[0];
  const closes = quote?.close ?? [];
  const index = lastValidIndex(closes);
  if (index < 0) return null;
  const price = safeNumber(meta?.regularMarketPrice) || safeNumber(closes[index]);
  const previousClose = safeNumber(meta?.regularMarketPreviousClose) || safeNumber(meta?.previousClose);
  if (!price || !previousClose) return null;

  const timestamps = result.timestamp ?? [];
  const marketTime = safeNumber(meta?.regularMarketTime);
  const gmtOffset = safeNumber(meta?.gmtoffset);
  const marketDay = marketTime > 0 ? exchangeDayKey(marketTime, gmtOffset) : null;
  const dayBars: Array<{ open: number; high: number; low: number; volume: number }> = [];
  for (let i = 0; i < timestamps.length && i < closes.length; i += 1) {
    if (!(safeNumber(closes[i]) > 0)) continue;
    const ts = safeNumber(timestamps[i]);
    if (marketDay && exchangeDayKey(ts, gmtOffset) !== marketDay) continue;
    dayBars.push({
      open: safeNumber(quote?.open?.[i]),
      high: safeNumber(quote?.high?.[i]),
      low: safeNumber(quote?.low?.[i]),
      volume: safeNumber(quote?.volume?.[i]),
    });
  }
  const dayHighs = dayBars.map((bar) => bar.high).filter((value) => value > 0);
  const dayLows = dayBars.map((bar) => bar.low).filter((value) => value > 0);
  const open = dayBars.length ? dayBars[0].open : safeNumber(quote?.open?.[index]);
  const high = safeNumber(meta?.regularMarketDayHigh)
    || (dayHighs.length ? Math.max(...dayHighs) : safeNumber(quote?.high?.[index]));
  const low = safeNumber(meta?.regularMarketDayLow)
    || (dayLows.length ? Math.min(...dayLows) : safeNumber(quote?.low?.[index]));
  const volume = safeNumber(meta?.regularMarketVolume)
    || dayBars.reduce((sum, bar) => sum + bar.volume, 0)
    || safeNumber(quote?.volume?.[index]);
  const changeAmount = price - previousClose;
  const changePercent = previousClose ? (changeAmount / previousClose) * 100 : 0;

  return {
    ticker,
    symbol,
    name: getNameFromEntry(entryOrTicker, ticker),
    price,
    currentPrice: price,
    regularMarketPrice: price,
    close: price,
    previousClose,
    prevClose: previousClose,
    change: changeAmount,
    changeAmount,
    changePercent,
    regularMarketChangePercent: changePercent,
    volume,
    tradingValue: price * volume,
    open,
    high,
    low,
    updatedAt: yahooProviderTimestamp(result, index),
  } as Partial<Quote>;
}

export async function getQuote(
  entryOrTicker: CatalogEntry | string,
  options: YahooChartRequestOptions = {},
): Promise<Partial<Quote>> {
  const ticker = getTickerFromEntry(entryOrTicker);
  const symbol = yahooSymbol(ticker, options);
  if (options.purpose === 'scanner') {
    // 공개 스캐너 시세는 15m 캔들과 같은 차트를 공유한다(사이클당 시세 요청 약 40건 절감,
    // 429 노출 감소). 15m meta 에 전일 종가가 없으면 기존 일봉 시세 경로로 폴백한다.
    const intraday = await fetchYahooChart(symbol, yahooChartParams('15m'), options.signal, 'scanner');
    const derived = yahooIntradayScannerQuote(intraday, ticker, symbol, entryOrTicker);
    if (derived) return derived;
  }
  const result = await fetchYahooChart(symbol, undefined, options.signal, options.purpose);
  const quote = result.indicators?.quote?.[0];

  if (!quote?.close?.length) {
    throw new Error(`YAHOO_PROVIDER_MARKER_20260711_NO_CLOSE:${symbol}`);
  }

  const index = lastValidIndex(quote.close);

  if (index < 0) {
    throw new Error(`YAHOO_PROVIDER_MARKER_20260711_NO_VALID_PRICE:${symbol}`);
  }

  const price =
    safeNumber(result.meta?.regularMarketPrice) ||
    safeNumber(quote.close[index]);

  if (!price) {
    throw new Error(`YAHOO_PROVIDER_MARKER_20260711_ZERO_PRICE:${symbol}`);
  }

  let previousClose = resolveYahooDailyPreviousClose(result, quote.close, index);

  if (!previousClose) previousClose = price;

  const changeAmount = price - previousClose;
  const changePercent = previousClose ? (changeAmount / previousClose) * 100 : 0;
  const volume = safeNumber(quote.volume?.[index]);
  const tradingValue = price * volume;

  return {
    ticker,
    symbol,
    name: getNameFromEntry(entryOrTicker, ticker),
    price,
    currentPrice: price,
    regularMarketPrice: price,
    close: price,
    previousClose,
    prevClose: previousClose,
    change: changeAmount,
    changeAmount,
    changePercent,
    regularMarketChangePercent: changePercent,
    volume,
    tradingValue,
    open: safeNumber(quote.open?.[index]),
    high: safeNumber(quote.high?.[index]),
    low: safeNumber(quote.low?.[index]),
    updatedAt: yahooProviderTimestamp(result, index),
  } as Partial<Quote>;
}

export const quote = getQuote;

export function yahooChartParams(tf?: string): { range: string; interval: string } {
  switch (String(tf ?? '1D')) {
    case '1m':
      return { range: '7d', interval: '1m' };
    case '5m':
      return { range: '1mo', interval: '5m' };
    case '15m':
      return { range: '1mo', interval: '15m' };
    case '30m':
      return { range: '1mo', interval: '30m' };
    case '60m':
    case '1H':
      return { range: '2y', interval: '60m' };
    case '3m':
    case '4H':
      throw new Error(`YAHOO_UNSUPPORTED_TIMEFRAME:${String(tf)}`);
    case '1W':
      return { range: '', interval: '1wk' };
    case '1M':
      return { range: '', interval: '1mo' };
    case '1D':
      return { range: '10y', interval: '1d' };
    default:
      throw new Error(`YAHOO_UNSUPPORTED_TIMEFRAME:${String(tf)}`);
  }
}

export async function getCandles(
  entryOrTicker: CatalogEntry | string,
  timeframe?: string,
  options: YahooChartRequestOptions = {},
): Promise<Candle[]> {
  const ticker = getTickerFromEntry(entryOrTicker);
  const symbol = yahooSymbol(ticker, options);
  const requestedTimeframe = String(timeframe ?? '1D');
  const sourceTimeframe = requestedTimeframe === '3m'
    ? '1m'
    : requestedTimeframe === '4H'
      ? '60m'
      : requestedTimeframe;
  const params = yahooChartParams(sourceTimeframe);
  // Scanning current signals does not need ten years of daily or two years of
  // hourly history per symbol. Long-history chart/research callers are unchanged.
  if (options.purpose === 'scanner') {
    if (sourceTimeframe === '1D') params.range = '1y';
    if (sourceTimeframe === '60m' || sourceTimeframe === '1H') params.range = '6mo';
  }
  const result = await fetchYahooChart(symbol, params, options.signal, options.purpose);
  const rows = normalizeYahooCandles(result);

  return aggregateYahooDerivedTimeframe(requestedTimeframe, rows);
}

export const candles = getCandles;

export async function getIndexQuote(symbol: string): Promise<YahooIndexQuote> {
  const clean = cleanTicker(symbol);
  const result = await fetchYahooChart(clean);
  const quote = result.indicators?.quote?.[0];

  if (!quote?.close?.length) {
    throw new Error(`YAHOO_INDEX_NO_CLOSE:${clean}`);
  }

  const index = lastValidIndex(quote.close);
  if (index < 0) {
    throw new Error(`YAHOO_INDEX_NO_VALID_PRICE:${clean}`);
  }

  const price =
    safeNumber(result.meta?.regularMarketPrice) || safeNumber(quote.close[index]);
  const previousClose = resolveYahooDailyPreviousClose(result, quote.close, index);

  if (!price || !previousClose) {
    throw new Error(`YAHOO_INDEX_INCOMPLETE:${clean}`);
  }

  const changeAmount = price - previousClose;
  return {
    price,
    changeAmount,
    changePercent: (changeAmount / previousClose) * 100,
    spark: quote.close
      .map((value) => safeNumber(value))
      .filter((value) => value > 0),
    updatedAt: yahooProviderTimestamp(result, index),
  };
}

export async function getCompanyProfile(
  entryOrTicker: CatalogEntry | string,
): Promise<any> {
  const ticker = getTickerFromEntry(entryOrTicker);
  const kr = isKrTicker(ticker) || isQualifiedKrTicker(ticker);

  return {
    ticker,
    name: getNameFromEntry(entryOrTicker, ticker),
    market: kr ? 'KR' : 'US',
    currency: kr ? 'KRW' : 'USD',
    description: `${getNameFromEntry(entryOrTicker, ticker)} 기업 정보입니다.`,
    sector: '',
    industry: '',
    website: '',
  };
}

export const companyProfile = getCompanyProfile;

export async function getYahooSector(ticker: string): Promise<string | null> {
  const clean = cleanTicker(ticker);
  if (!clean || isKrTicker(clean) || isQualifiedKrTicker(clean)) return null;

  const encoded = encodeURIComponent(yahooSymbol(clean));
  const urls = [
    `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encoded}?modules=assetProfile`,
    `https://query2.finance.yahoo.com/v10/finance/quoteSummary/${encoded}?modules=assetProfile`,
  ];

  for (const url of urls) {
    try {
      const data = await fetchJson<any>(url);
      const sector = data?.quoteSummary?.result?.[0]?.assetProfile?.sector;
      const value = String(sector ?? '').trim();
      if (value) return value;
    } catch {
      // best-effort — try next host / give up silently
    }
  }

  return null;
}
