import BaseMarketDataService, { closedBarCacheFreshForMarket, readClosedBarCandles, writeCandleDiskCache } from './market-data.base.service';
import type { SearchResult, QuoteRow } from './market-data.base.service';
import {
  getCandles as getTossCandles,
  getCompanyProfile as getTossCompanyProfile,
  getQuote as getTossQuote,
  isTossConfigured,
} from '../providers/toss';
import { getCandles as getYahooCandles, type YahooChartRequestOptions } from '../providers/yahoo';
import { getKiwoomChartCandlesMeta } from '../kiwoom-chart';
import { filterRegularSessionCandles } from './regular-session-candles';
import type { Candle, CompanyProfile, Quote, Timeframe } from '../sample/types';

export type { SearchResult, QuoteRow };

const FALLBACK_PROFILE_DESCRIPTION = '기업 정보를 확인 중입니다.';
// 시간봉마다 페이지 수·응답 시간이 달라 '한도'를 다르게 둔다.
// 1m 600봉은 6페이지(≈2.7초)라 2.5초 예산을 넘겨 빈 차트가 됐다(실측).
const KR_INTERACTIVE_LIMIT_BY_TIMEFRAME: Record<string, number> = {
  '1m': 400,
  '3m': 400,
  '5m': 400,
  '15m': 480,
  '30m': 480,
  '60m': 600,
  '1H': 600,
  '4H': 600,
  '1D': 600,
};
function krInteractiveCandleLimit(timeframe: Timeframe): number {
  return KR_INTERACTIVE_LIMIT_BY_TIMEFRAME[String(timeframe)] ?? 300;
}

// 스캐너는 지표·상위 시간봉(1H/4H) 재구성에 필요한 만큼만 받으면 된다.
// 480봉(8페이지)을 2.5초 예산 안에 받으려다 실패하던 KR 15m 4/10 누락을 줄인다.
// 상위 4H 버킷 6개를 만들려면 5m는 24시간(288봉) 이상이 필요해 360봉을 쓴다.
const KR_SCANNER_LIMIT_BY_TIMEFRAME: Record<string, number> = {
  '5m': 360,
  '15m': 240,
  '30m': 240,
  '60m': 200,
  '1H': 200,
  '4H': 120,
};
function krScannerCandleLimit(timeframe: Timeframe, options: YahooChartRequestOptions): number {
  if (options.purpose !== 'scanner') return krInteractiveCandleLimit(timeframe);
  return KR_SCANNER_LIMIT_BY_TIMEFRAME[String(timeframe)] ?? krInteractiveCandleLimit(timeframe);
}
// 서버 부하가 높을 때(실측 12/21 load 13) 키움·Yahoo 모두 2.5초 안에 못 끝나
// 국내 차트가 빈 응답(provider none)으로 떨어졌다. 넉넉히 기다리되 늦으면 Yahoo 대체를 쓴다.
export const APP_KR_INTRADAY_DEADLINE_MS = 6_000;
const APP_KR_INTERACTIVE_YAHOO_HEDGE_DELAY_MS = 250;
// 키움(정규장+시간외 봉)과 Yahoo(정규장만)가 매번 속도로 경쟁해 이기면
// 같은 종목이라도 새로고침마다 캔들 집합과 지표·신호가 바뀐다(실측: MACD
// +139 ↔ -194, 신호 관찰 ↔ 이탈). 키움이 이 시간 안에 성공하면 키움을
// 우선 채택하고, 늦거나 실패할 때만 이미 함께 출발한 Yahoo 대체를 쓴다.
// 실측(12/15): 분석실이 6개 시간봉을 동시에 요청하면 키움 페이지 요청이
// 겹쳐 5m·15m 이 1.2초를 넘겨 Yahoo 로 떨어지고, 같은 종목인데도 봉 집합이
// 바뀌어 RSI/MACD·신호가 새로고침마다 뒤집혔다. 키움이 데드라인 직전까지
// 완료할 기회를 주고(2.2초), 진짜 실패/초과일 때만 Yahoo 대체를 채택한다.
export const KR_INTERACTIVE_KIWOOM_PREFERENCE_MS = 3_500;
/*
 * 국내 4H = 09:00 KST 기준 4시간 묶음(09:00·13:00·17:00...).
 * 키움에 4H 를 직접 요청하면 60분봉을 4배(2,400행) 받아야 해 2.5초 예산을 자주 넘기고
 * Yahoo 대체(484봉)로 떨어졌다. 화면이 함께 읽는 1H(60분봉 600행) 캐시를 합쳐
 * 4H(약 160봉)를 만들면 추가 요청 없이 즉시 응답한다.
 * 값은 원천 60분봉만으로 합산한다(원천이 없으면 시도하지 않는다).
 */
const KR_4H_BUCKET_MS = 4 * 60 * 60 * 1000;
const KR_4H_SESSION_ANCHOR_MS = 9 * 60 * 60 * 1000;
const KR_4H_FROM_1H_MIN_BARS = 4;

function compactWallClockDigits(time: unknown): string | null {
  const digits = String(time ?? '').replace(/\D/g, '');
  if (digits.length < 12 || digits.length > 14) return null;
  return digits;
}

function formatCompactWallClock(wallMs: number): string {
  const date = new Date(wallMs);
  const pad = (value: number, size = 2) => String(value).padStart(size, '0');
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

/**
 * 키움 60분봉('YYYYMMDDHHmmss', KST 벽시계)을 09:00 KST 기준 4시간 묶음으로 합친다.
 * 시가=첫 봉 시가, 고가=최대, 저가=최소, 종가=마지막 봉 종가, 거래량=합계.
 * 60분봉이 아닌 시각 형식(ISO/에폭)은 합치지 않는다(형식을 모르면 값을 만들지 않는다).
 */
export function aggregateKrHourlyCandlesTo4h(candles: Candle[]): Candle[] {
  const buckets = new Map<string, {
    wallStartMs: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
  }>();
  const rows = candles
    .map((candle) => ({ candle, digits: compactWallClockDigits(candle.time) }))
    .filter((row): row is { candle: Candle; digits: string } => row.digits != null)
    .map((row) => ({ candle: row.candle, digits: row.digits.padEnd(14, '0') }))
    .sort((left, right) => Number(left.digits) - Number(right.digits));

  for (const { candle, digits } of rows) {
    const wallMs = Date.UTC(
      Number(digits.slice(0, 4)),
      Number(digits.slice(4, 6)) - 1,
      Number(digits.slice(6, 8)),
      Number(digits.slice(8, 10)),
      Number(digits.slice(10, 12)),
      Number(digits.slice(12, 14)),
    );
    if (!Number.isFinite(wallMs)) continue;
    const volume = Number.isFinite(candle.volume) ? Math.max(0, candle.volume) : 0;
    if (![candle.open, candle.high, candle.low, candle.close].every((value) => Number.isFinite(value))) continue;

    const bucketStartMs = Math.floor((wallMs - KR_4H_SESSION_ANCHOR_MS) / KR_4H_BUCKET_MS) * KR_4H_BUCKET_MS + KR_4H_SESSION_ANCHOR_MS;
    const key = formatCompactWallClock(bucketStartMs);
    const current = buckets.get(key);
    if (!current) {
      buckets.set(key, {
        wallStartMs: bucketStartMs,
        open: candle.open,
        high: candle.high,
        low: candle.low,
        close: candle.close,
        volume,
      });
      continue;
    }
    current.high = Math.max(current.high, candle.high);
    current.low = Math.min(current.low, candle.low);
    current.close = candle.close;
    current.volume += volume;
  }

  return [...buckets.entries()]
    .sort((left, right) => left[1].wallStartMs - right[1].wallStartMs)
    .map(([time, bucket]) => ({
      time,
      open: bucket.open,
      high: bucket.high,
      low: bucket.low,
      close: bucket.close,
      volume: bucket.volume,
    }));
}
const KR_TOSS_SUCCESS_TAIL_MS = 10_000;
const MAX_PROVIDER_CLOCK_SKEW_MS = 5 * 60 * 1000;
const krTossCandlesInFlight = new Map<string, Promise<Candle[]>>();
const krTossCandlesSuccessTail = new Map<string, { candles: Candle[]; expiresAt: number }>();
/*
 * 같은 화면이 같은 캔들을 여러 경로(/candles·/chart·다중 시간봉 분석)로
 * 동시에 요청한다. 캐시가 없으면 6개 시간봉 × 2경로가 한꺼번에 공급자에
 * 몰려 2초 데드라인을 넘기고 빈 차트(provider: none)가 된다.
 * 실제 공급자 응답만, 짧은 TTL 로 재사용한다(빈 응답은 캐시하지 않는다).
 */
const KR_INTERACTIVE_META_TTL_MS = 20_000;
const krInteractiveMetaCache = new Map<string, { at: number; meta: MarketDataCandlesMeta }>();
const krInteractiveMetaInFlight = new Map<string, Promise<MarketDataCandlesMeta>>();
const scannerYahooInflight = new Map<string, Promise<MarketDataCandlesMeta>>();
// 완료봉 디스크 캐시가 봉 경계에서 만료된 직후에도 Yahoo 가 느리면 매 스캔이 수 초를 기다린다.
// 스캐너는 완료봉만 쓰므로 같은 봉 구간에서는 30초 메모리 캐시를 재사용한다(실측 US 4.1초 단축).
const SCANNER_YAHOO_MEMORY_TTL_MS = 120_000;
const scannerYahooMemory = new Map<string, { at: number; meta: MarketDataCandlesMeta }>();
const KR_INTERACTIVE_TIMEFRAMES = new Set([
  '1m',
  '3m',
  '5m',
  '15m',
  '30m',
  '60m',
  '1H',
  '4H',
  '1D',
]);

export interface CandleEvidenceMeta {
  completeness: 'complete' | 'partial';
  reason: string;
  pagesFetched: number | null;
  targetCandles: number | null;
}

export interface CandleProviderFallbackMeta {
  provider: 'kiwoom';
  reason: string;
}

export interface MarketDataCandlesMeta {
  candles: Candle[];
  provider: string;
  fetchedAt: string;
  evidence?: CandleEvidenceMeta;
  fallbackFrom?: CandleProviderFallbackMeta;
}

export function normalizeQuoteEvidenceTimestamp(
  value: unknown,
  nowMs = Date.now(),
): string | null {
  if (typeof value !== 'string' || value.trim().length === 0) return null;

  const timestampMs = Date.parse(value.trim());
  if (!Number.isFinite(timestampMs)) return null;
  if (timestampMs > nowMs + MAX_PROVIDER_CLOCK_SKEW_MS) return null;

  return new Date(timestampMs).toISOString();
}

// 시세 응답이 공급자 소켓 고착으로 무한 대기하지 않도록 서비스 경계에서도 상한을 건다.
// 캐시의 오래된 in-flight 폐기(IN_FLIGHT_STALE_MS)와 함께 이중 방어다.
export const QUOTE_RESPONSE_DEADLINE_MS = 8_000;
function withQuoteDeadline<T>(promise: Promise<T>, ms = QUOTE_RESPONSE_DEADLINE_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('QUOTE_RESPONSE_DEADLINE_EXCEEDED')), ms);
  });
  return Promise.race([promise, deadline]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function requireQuoteEvidenceTimestamp(quote: Quote): Quote {
  const updatedAt = normalizeQuoteEvidenceTimestamp((quote as { updatedAt?: unknown }).updatedAt);
  if (!updatedAt) {
    throw new Error('QUOTE_PROVIDER_TIMESTAMP_INVALID');
  }

  return {
    ...quote,
    updatedAt,
  } as Quote;
}

function minimumUsefulCandles(timeframe: Timeframe): number {
  return timeframe === '1D' ? 30 : 2;
}

function isBoundedKrInteractiveRequest(ticker: string, timeframe: Timeframe): boolean {
  return /^\d{6}$/.test(String(ticker ?? '').trim())
    && KR_INTERACTIVE_TIMEFRAMES.has(String(timeframe));
}

function isBoundedKrIntradayRequest(ticker: string, timeframe: Timeframe): boolean {
  return isBoundedKrInteractiveRequest(ticker, timeframe)
    && String(timeframe) !== '1D';
}

export function resolveKrInteractiveMaxPages(timeframe: Timeframe): number {
  const tf = String(timeframe);

  if (tf === '1m' || tf === '3m') return 6;
  if (tf === '5m' || tf === '15m' || tf === '30m') return 8;
  if (tf === '60m' || tf === '1H') return 10;
  if (tf === '4H') return 10;
  if (tf === '1D') return 6;

  return 8;
}

function normalizeKiwoomInteractiveFailure(error: unknown, deadlineReached: boolean): string {
  if (deadlineReached) return 'DEADLINE_REACHED';

  if (error instanceof Error) {
    if (error.name === 'AbortError') return 'ABORTED';
    if (/INSUFFICIENT_CANDLES|차트 데이터가 부족/.test(error.message)) return 'INSUFFICIENT_CANDLES';
    if (/시간이 초과되었습니다/.test(error.message)) return 'UPSTREAM_TIMEOUT';
    return `UPSTREAM_ERROR:${error.message}`;
  }

  return 'UPSTREAM_ERROR:UNKNOWN';
}

function interactiveAbortError(): Error {
  const error = new Error('KR_INTERACTIVE_PROVIDER_ABORTED');
  error.name = 'AbortError';
  return error;
}

function getSharedKrTossCandles(
  ticker: string,
  timeframe: Timeframe,
): Promise<Candle[]> {
  const key = `${ticker}:${String(timeframe)}`;
  const recent = krTossCandlesSuccessTail.get(key);
  if (recent && recent.expiresAt > Date.now()) return Promise.resolve(recent.candles);
  if (recent) krTossCandlesSuccessTail.delete(key);

  const existing = krTossCandlesInFlight.get(key);
  if (existing) return existing;

  const request = (async () => {
    const entry = await BaseMarketDataService.getCatalogEntry(ticker);
    return getTossCandles(entry, timeframe, 200);
  })().then((candles) => {
    if (candles.length >= minimumUsefulCandles(timeframe)) {
      krTossCandlesSuccessTail.set(key, {
        candles,
        expiresAt: Date.now() + KR_TOSS_SUCCESS_TAIL_MS,
      });
    }
    return candles;
  });
  krTossCandlesInFlight.set(key, request);
  void request.finally(() => {
    if (krTossCandlesInFlight.get(key) === request) {
      krTossCandlesInFlight.delete(key);
    }
  }).catch(() => undefined);
  return request;
}

async function getBoundedKrInteractiveCandlesMeta(
  ticker: string,
  timeframe: Timeframe,
  options: YahooChartRequestOptions = {},
): Promise<MarketDataCandlesMeta> {
  if (options.signal?.aborted) throw interactiveAbortError();
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener('abort', onParentAbort, { once: true });
  const deadlineAt = Date.now() + APP_KR_INTRADAY_DEADLINE_MS;
  const deadlineError = new Error('KR_INTERACTIVE_PROVIDER_DEADLINE');
  deadlineError.name = 'TimeoutError';
  const timeout = setTimeout(
    () => controller.abort(deadlineError),
    APP_KR_INTRADAY_DEADLINE_MS,
  );
  const terminalDeadline = new Promise<never>((_resolve, reject) => {
    const rejectFromSignal = () => {
      reject(controller.signal.reason instanceof Error ? controller.signal.reason : deadlineError);
    };
    if (controller.signal.aborted) rejectFromSignal();
    else controller.signal.addEventListener('abort', rejectFromSignal, { once: true });
  });
  // 조기 반환(키움 우선 채택) 후 finally 의 abort() 가 이 promise 를 거부로 만들지만
  // 아무도 기다리지 않아 unhandledRejection 이 된다. 항상 처리된 것으로 표시한다.
  void terminalDeadline.catch(() => undefined);
  let kiwoomFailure: string | null = null;
  // 스캐너 4H 는 60분봉 캐시 합산이 정답이다(위 주석). 키움 4H 직접 요청(60분봉 2,400행)을
  // 동시에 쏘면 같은 종목 1H 캐시 요청까지 키움 큐에 밀려 4초 아이템 예산을 넘겼다.
  // 스캐너 purpose 에서는 1H 합산 경로를 키움 우선 결과로 사용한다.
  const scannerAggregated4h = String(timeframe) === '4H' && options.purpose === 'scanner';

  const kiwoomAttempt = (async (): Promise<MarketDataCandlesMeta> => {
    if (scannerAggregated4h) {
      try {
        const hourly = await getCachedKrInteractiveCandlesMeta(
          String(ticker).trim(),
          '1H' as Timeframe,
          { ...options, signal: undefined },
        );
        if (controller.signal.aborted) throw interactiveAbortError();
        if (hourly.provider !== 'kiwoom' || hourly.candles.length < KR_4H_FROM_1H_MIN_BARS) {
          kiwoomFailure = `KR_4H_1H_SOURCE_UNAVAILABLE:${hourly.provider}`;
          throw new Error(kiwoomFailure);
        }
        // 스캔 계산에는 정규장(09:00~15:30) 60분봉만 합산한다(장외 봉이 마지막
        // 4H 버킷을 차지해 거래량이 극소로 보이던 문제).
        const candles = aggregateKrHourlyCandlesTo4h(
          filterRegularSessionCandles(hourly.candles as Candle[], 'Asia/Seoul'),
        );
        if (candles.length < minimumUsefulCandles(timeframe)) {
          kiwoomFailure = 'KR_4H_1H_AGGREGATE_INSUFFICIENT';
          throw new Error(kiwoomFailure);
        }
        return {
          candles,
          provider: 'kiwoom',
          fetchedAt: new Date().toISOString(),
          evidence: {
            completeness: hourly.evidence?.completeness ?? 'partial',
            reason: 'AGGREGATED_FROM_1H_KIWOOM',
            pagesFetched: hourly.evidence?.pagesFetched ?? null,
            targetCandles: hourly.evidence?.targetCandles ?? null,
          },
        };
      } catch (error) {
        if (!kiwoomFailure) {
          kiwoomFailure = normalizeKiwoomInteractiveFailure(error, Date.now() >= deadlineAt);
        }
        throw error;
      }
    }
    try {
      const result = await getKiwoomChartCandlesMeta(
        String(ticker).trim(),
        String(timeframe),
        krScannerCandleLimit(timeframe, options),
        {
          signal: controller.signal,
          deadlineAt,
          maxPages: resolveKrInteractiveMaxPages(timeframe),
        },
      );

      if (result.candles.length < minimumUsefulCandles(timeframe)) {
        kiwoomFailure = `INSUFFICIENT_CANDLES:${result.stopReason}`;
        throw new Error(kiwoomFailure);
      }

      return {
        candles: result.candles as Candle[],
        provider: 'kiwoom',
        fetchedAt: new Date().toISOString(),
        evidence: {
          completeness: result.completeness,
          reason: result.stopReason,
          pagesFetched: result.pagesFetched,
          targetCandles: result.targetCandles,
        },
      };
    } catch (error) {
      if (!kiwoomFailure) {
        kiwoomFailure = normalizeKiwoomInteractiveFailure(
          error,
          Date.now() >= deadlineAt,
        );
      }
      throw error;
    }
  })();

  const yahooAttempt = (async (): Promise<MarketDataCandlesMeta> => {
    await new Promise((resolve) => setTimeout(resolve, APP_KR_INTERACTIVE_YAHOO_HEDGE_DELAY_MS));
    if (controller.signal.aborted) throw interactiveAbortError();

    const rawCandles = await getYahooCandles(String(ticker).trim(), String(timeframe), { ...options, signal: controller.signal });
    // 경쟁에서 Yahoo 가 이기면 1H 2899봉처럼 제한보다 긴 이력을 그대로 돌려줘
    // 키움(600봉)과 응답 봉 수가 번갈아 바뀌고 차트 창이 튀었다. 두 공급자를
    // 같은 상한으로 맞춰 화면 이력을 일정하게 유지한다.
    const limit = krScannerCandleLimit(timeframe, options);
    const candles = rawCandles.length > limit ? rawCandles.slice(-limit) : rawCandles;
    if (candles.length < minimumUsefulCandles(timeframe)) {
      throw new Error('YAHOO_INSUFFICIENT_CANDLES');
    }

    return {
      candles,
      provider: 'yahoo',
      fetchedAt: new Date().toISOString(),
      fallbackFrom: {
        provider: 'kiwoom',
        reason: kiwoomFailure ?? 'HEDGE_WON_BEFORE_KIWOOM_TERMINAL',
      },
    };
  })();

  // Toss is already an approved read-only stock-data provider and supports
  // native 1m/1D candles. Include it in the same bounded interactive race so a
  // slow Kiwoom/Yahoo pair does not turn real available KR 1m evidence into a
  // misleading 200 + empty response. No synthetic candles are created.
  const tossTimeframeSupported = String(timeframe) === '1m' || String(timeframe) === '1D';
  const tossAttempt: Promise<MarketDataCandlesMeta> | null =
    isTossConfigured() && tossTimeframeSupported
      ? (async () => {
          if (controller.signal.aborted) throw interactiveAbortError();
          // The UI deliberately falls back from /candles to /chart when the
          // first bounded request returns truthful empty evidence. Reuse the
          // still-running read-only Toss request across that fallback instead
          // of starting a second cold token+candle request that can miss the
          // same 2s boundary. Only genuine provider candles are shared.
          const candles = await getSharedKrTossCandles(String(ticker).trim(), timeframe);
          if (candles.length < minimumUsefulCandles(timeframe)) {
            throw new Error('TOSS_INSUFFICIENT_CANDLES');
          }
          return {
            candles,
            provider: 'toss',
            fetchedAt: new Date().toISOString(),
            fallbackFrom: {
              provider: 'kiwoom',
              reason: kiwoomFailure ?? 'TOSS_HEDGE_WON_BEFORE_KIWOOM_TERMINAL',
            },
          };
        })()
      : null;

  // 국내 4H 전용: 화면이 함께 읽는 1H(키움 60분봉) 캐시를 4시간 묶음으로 합친다.
  // 1H 원천이 키움이 아니거나 부족하면 시도하지 않고 기존 경로(키움 4H·Yahoo)에 맡긴다.
  const kr4hAttempt: Promise<MarketDataCandlesMeta> | null = String(timeframe) === '4H'
    ? (async () => {
        // 화면·라우트가 쓰는 시간봉 키는 '1H'다(제공처 계약). 같은 캐시 키를 공유해야 재사용이 된다.
        const hourly = await getCachedKrInteractiveCandlesMeta(String(ticker).trim(), '1H' as Timeframe, { ...options, signal: undefined });
        if (controller.signal.aborted) throw interactiveAbortError();
        if (hourly.provider !== 'kiwoom' || hourly.candles.length < KR_4H_FROM_1H_MIN_BARS) {
          throw new Error(`KR_4H_1H_SOURCE_UNAVAILABLE:${hourly.provider}`);
        }
        const candles = aggregateKrHourlyCandlesTo4h(hourly.candles as Candle[]);
        if (candles.length < minimumUsefulCandles(timeframe)) {
          throw new Error('KR_4H_1H_AGGREGATE_INSUFFICIENT');
        }
        return {
          candles,
          provider: 'kiwoom',
          fetchedAt: new Date().toISOString(),
          evidence: {
            completeness: hourly.evidence?.completeness ?? 'partial',
            reason: 'AGGREGATED_FROM_1H_KIWOOM',
            pagesFetched: hourly.evidence?.pagesFetched ?? null,
            targetCandles: hourly.evidence?.targetCandles ?? null,
          },
        };
      })()
    : null;

  const providerAttempts: Promise<MarketDataCandlesMeta>[] = [
    kiwoomAttempt,
    yahooAttempt,
    ...(tossAttempt ? [tossAttempt] : []),
    ...(kr4hAttempt ? [kr4hAttempt] : []),
  ];

  try {
    const anyProvider = Promise.any(providerAttempts);
    // 키움 우선 결과를 채택하면 anyProvider 는 버려지므로 거부도 함께 처리한다.
    void anyProvider.catch(() => undefined);
    let preferenceTimer: ReturnType<typeof setTimeout> | undefined;
    const preferred = await Promise.race([
      kiwoomAttempt.then(
        (value) => ({ ok: true as const, value }),
        () => ({ ok: false as const }),
      ),
      new Promise<{ ok: false }>((resolve) => {
        preferenceTimer = setTimeout(
          () => resolve({ ok: false }),
          KR_INTERACTIVE_KIWOOM_PREFERENCE_MS,
        );
      }),
    ]);
    if (preferenceTimer) clearTimeout(preferenceTimer);
    if (preferred.ok) return preferred.value;
    return await Promise.race([anyProvider, terminalDeadline]);
  } catch (error) {
    // 데드라인 타이머가 controller를 abort하면 진행 중이던 공급자 요청이
    // AbortError/AggregateError로 먼저 거부될 수 있다. 이때도 원인은 데드라인
    // 초과이므로 INSUFFICIENT_CANDLES 같은 직전 실패 사유로 덮지 않는다.
    if (error === deadlineError
      || (error instanceof Error && error.message === deadlineError.message)
      || Date.now() >= deadlineAt) {
      kiwoomFailure = 'DEADLINE_REACHED';
    }
    return {
      candles: [],
      provider: 'none',
      fetchedAt: new Date().toISOString(),
      fallbackFrom: {
        provider: 'kiwoom',
        reason: kiwoomFailure ?? 'INTERACTIVE_PROVIDERS_UNAVAILABLE',
      },
    };
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener('abort', onParentAbort);
    controller.abort();
  }
}

async function getBoundedKrIntradayCandlesMeta(
  ticker: string,
  timeframe: Timeframe,
  options: YahooChartRequestOptions = {},
): Promise<MarketDataCandlesMeta> {
  return getBoundedKrInteractiveCandlesMeta(ticker, timeframe, options);
}

/**
 * 짧은 TTL 캐시 + 동시요청 병합.
 * - 빈 응답(provider: none)은 캐시하지 않는다. 다음 요청이 다시 공급자를 시도해야 한다.
 * - 캐시의 fetchedAt 은 실제 공급자 수신 시각이므로 화면의 '갱신' 표시가 정직하다.
 * - 진행 중 요청은 공유하되 호출자 signal 은 넘기지 않는다(한 화면의 취소가 다른 화면을 막지 않게).
 */
async function getCachedKrInteractiveCandlesMeta(
  ticker: string,
  timeframe: Timeframe,
  options: YahooChartRequestOptions = {},
): Promise<MarketDataCandlesMeta> {
  const key = `${String(ticker).trim()}:${String(timeframe)}`;
  const hit = krInteractiveMetaCache.get(key);
  const reusableByClosedBar = options.purpose === 'scanner'
    && hit != null && hit.meta.candles.length > 0 && closedBarCacheFreshForMarket(hit.at, String(timeframe), 'KR');
  if (hit && (Date.now() - hit.at < KR_INTERACTIVE_META_TTL_MS || reusableByClosedBar)) return hit.meta;
  const inFlight = krInteractiveMetaInFlight.get(key);
  if (inFlight) return inFlight;

  const request = (async () => {
    const meta = await getBoundedKrInteractiveCandlesMeta(ticker, timeframe, { ...options, signal: undefined });
    if (Array.isArray(meta.candles) && meta.candles.length > 0) {
      krInteractiveMetaCache.set(key, { at: Date.now(), meta });
    }
    return meta;
  })();
  krInteractiveMetaInFlight.set(key, request);
  try {
    return await request;
  } finally {
    if (krInteractiveMetaInFlight.get(key) === request) krInteractiveMetaInFlight.delete(key);
  }
}

/** 테스트 격리 전용: 인터랙티브 캔들 20초 캐시를 비운다. 운영 코드에서는 부르지 않는다. */
export function clearKrInteractiveCandleCacheForTest(): void {
  krInteractiveMetaCache.clear();
  krInteractiveMetaInFlight.clear();
}

export class MarketDataService extends BaseMarketDataService {
  static async getQuote(ticker: string): Promise<Quote> {
    try {
      const quote = await withQuoteDeadline(super.getQuote(ticker));
      return requireQuoteEvidenceTimestamp(quote);
    } catch (primaryError) {
      if (!isTossConfigured()) throw primaryError;
      try {
        const entry = await super.getCatalogEntry(ticker);
        const quote = await withQuoteDeadline(getTossQuote(entry)) as unknown as Quote;
        return requireQuoteEvidenceTimestamp(quote);
      } catch {
        throw primaryError;
      }
    }
  }

  /**
   * 스캐너 전용 캔들 조회: 완료봉 기준으로 다음 봉 마감 전까지 로컬 캐시를 재사용한다.
   * 같은 봉 구간 안에서 반복 스캔할 때 공급자를 다시 호출하지 않아 지연·레이트리밋 오류를 줄인다.
   * 캐시가 없거나 마지막 완료봉을 포함하지 못했으면 기존 공급자 경로로 조회한다(값을 지어내지 않음).
   */
  static async getScanCandles(ticker: string, timeframe: Timeframe = '1D'): Promise<Candle[]> {
    const tfText = String(timeframe);
    if (isBoundedKrInteractiveRequest(ticker, timeframe)) {
      const key = `${String(ticker).trim()}:${tfText}`;
      const hit = krInteractiveMetaCache.get(key);
      if (hit && hit.meta.candles.length > 0
        && (Date.now() - hit.at < KR_INTERACTIVE_META_TTL_MS
          || closedBarCacheFreshForMarket(hit.at, tfText, 'KR'))) {
        return hit.meta.candles;
      }
      const meta = await getCachedKrInteractiveCandlesMeta(ticker, timeframe, { purpose: 'scanner' });
      return meta.candles;
    }
    const stockMarket = /^\d{6}$/u.test(String(ticker).trim()) ? 'KR' as const : 'US' as const;
    const local = await readClosedBarCandles(ticker, tfText, Date.now(), stockMarket);
    if (local && local.length > 0) return local;
    // 스캐너 purpose 를 넘겨야 Yahoo 결과를 완료봉 디스크 캐시에 저장하고 다음 조회에서 재사용한다.
    const meta = await this.getCandlesMeta(ticker, timeframe, { purpose: 'scanner' });
    return meta.candles;
  }

  static async getCandles(ticker: string, timeframe: Timeframe = '1D'): Promise<Candle[]> {
    const result = await this.getCandlesMeta(ticker, timeframe);
    return result.candles;
  }

  static async getCandlesMeta(
    ticker: string,
    timeframe: Timeframe = '1D',
    options: YahooChartRequestOptions = {},
  ): Promise<MarketDataCandlesMeta> {
    if (options.purpose === 'scanner' && !/^\d{6}$/u.test(ticker)) {
      // 미국 4H 스윙은 원천(4H→60m 합산)과 상위 맥락(60m)이 같은 60m 캔들을 두 번 요청한다.
      // 디스크 캐시 확인까지 포함해 같은 종목·시간봉 진행 중 요청을 공유한다(레이스 방지).
      const key = `${String(ticker).trim()}:${String(timeframe)}`;
      const memHit = scannerYahooMemory.get(key);
      if (memHit && Date.now() - memHit.at < SCANNER_YAHOO_MEMORY_TTL_MS) return memHit.meta;
      const pending = scannerYahooInflight.get(key);
      if (pending) return pending;
      const request = (async (): Promise<MarketDataCandlesMeta> => {
        const local = await readClosedBarCandles(ticker, String(timeframe), Date.now(), 'US');
        if (local) {
          const meta = { candles: local, provider: 'local-closed-bar-cache', fetchedAt: new Date().toISOString() };
          scannerYahooMemory.set(key, { at: Date.now(), meta });
          return meta;
        }
        const candles = await getYahooCandles(ticker, timeframe, { ...options, signal: undefined });
        await writeCandleDiskCache(ticker, String(timeframe), candles, 'yahoo');
        const meta = { candles, provider: 'yahoo', fetchedAt: new Date().toISOString() };
        scannerYahooMemory.set(key, { at: Date.now(), meta });
        return meta;
      })();
      scannerYahooInflight.set(key, request);
      try {
        return await request;
      } finally {
        if (scannerYahooInflight.get(key) === request) scannerYahooInflight.delete(key);
      }
    }
    /*
     * App-facing KR interactive charts must terminate inside the browser's
     * primary endpoint budget. Kiwoom and the public Yahoo fallback therefore
     * race under one bounded deadline for both intraday and daily visible
     * windows. If both fail, return truthful empty evidence instead of falling
     * back into BaseMarketDataService's deep/unbounded Kiwoom history path.
     * Research/long-history callers continue to use the lower-level APIs
     * directly and keep their deep pagination semantics.
     */
    if (isBoundedKrIntradayRequest(ticker, timeframe)) {
      return getCachedKrInteractiveCandlesMeta(ticker, timeframe, options);
    }

    if (isBoundedKrInteractiveRequest(ticker, timeframe)) {
      return getCachedKrInteractiveCandlesMeta(ticker, timeframe, options);
    }

    let primaryResult: MarketDataCandlesMeta | null = null;
    let primaryError: unknown = null;
    try {
      primaryResult = await super.getCandlesMeta(ticker, timeframe);
      if (primaryResult.candles.length > 0) {
        return primaryResult;
      }
    } catch (error) {
      primaryError = error;
    }

    if (isTossConfigured()) {
      try {
        const entry = await super.getCatalogEntry(ticker);
        const candles = await getTossCandles(entry, timeframe, 200);
        if (candles.length >= minimumUsefulCandles(timeframe)) {
          return {
            candles,
            provider: 'toss',
            fetchedAt: new Date().toISOString(),
          };
        }
      } catch {
        // Preserve the pre-Toss failure/empty-data contract below.
      }
    }

    if (primaryError) throw primaryError;
    return primaryResult ?? {
      candles: [],
      provider: 'none',
      fetchedAt: new Date().toISOString(),
    };
  }

  static async getCompanyProfile(ticker: string): Promise<CompanyProfile> {
    const primary = await super.getCompanyProfile(ticker);
    if (primary.description !== FALLBACK_PROFILE_DESCRIPTION || !isTossConfigured()) return primary;
    try {
      const entry = await super.getCatalogEntry(ticker);
      return await getTossCompanyProfile(entry);
    } catch {
      return primary;
    }
  }
}

export default MarketDataService;
