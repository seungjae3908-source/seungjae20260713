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
// 동시 슬롯 대기열에서 기다리는 시간은 네트워크 예산과 별개다. 예전에는 대기+응답을
// 합쳐 2.8초로 재서, 스캐너 20종목(동시 10 × 캔들+맥락+시세)이 몰릴 때 슬롯을 기다린
// 요청이 응답 전에 YAHOO_CHART_BUDGET_EXCEEDED 로 실패했다(실측 2026-12-24 KR/US
// 20종목 페이지의 provider_error 3~14건 전부 이 오류). 대기 상한은 호출자 signal
// (아이템 9초 예산)이 이미 자르므로 여기서는 큐 고착 방지용 상한만 둔다.
const YAHOO_QUEUE_WAIT_MS = 8_000;
// 스캐너 백그라운드 사이클은 브라우저 라우트(4초/종목)와 달리 페이지 예산 45초·
// 아이템 9초를 쓴다. 20종목을 동시 10으로 몰면 대체 호스트(hedge) 요청이 900ms 뒤
// 큐에 붙어 실제 응답이 2.8초를 넘는 사례가 남는다(실측 US_15M 5건). 대체 호스트가
// 끝낼 시간을 주되 아이템 예산 안쪽으로 제한한다.
const YAHOO_SCANNER_CHART_BUDGET_MS = 6_000;
// 정상 응답은 0.3~0.6초면 온다. 180ms 로 너무 일찍 두 번째 호스트에 보내면 모든 호출이
// 2배가 되어 동시 상한을 잡아먹고, 오히려 큐 대기로 예산(2.8초)을 넘겼다.
// 느린 응답·장애 때만 대체 호스트를 붙인다.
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
    if (options.purpose === 'scanner' && !/^(?:KOSPI|코스피|유가증권)$/u.test(exchange)) {
      throw new Error('YAHOO_PROVIDER_KR_EXCHANGE_MAPPING_UNAVAILABLE');
    }
    return `${clean}.KS`;
  }
  if (/^[A-Z0-9]+\.[A-Z0-9]+$/u.test(clean)) return clean.replace(/\./gu, '-');

  return clean;
}

// Yahoo 공개 차트 API 는 같은 IP 에서 동시에 몰리면 일부 요청을 429/빈 응답으로 거절한다.
// 스캐너는 6종목 × (원천 캔들 + 맥락 캔들 + 시세)를 한꺼번에 보내므로, 동시 HTTP 수를
// 제한해 순서대로 보낸다. 대기 중 호출자 signal 이 끊기면 큐에서 즉시 빠진다.
// 실측: 10종목 동시 시세 845ms·10종목 동시 15m 캔들 450ms. 8이면 스캔 6종목(캔들+시세
// 12요청)이 2파로 끝나 2.8초 차트 예산 안에 들어온다. 4로 묶으면 대기가 길어져 오히려
// QUOTE_UNAVAILABLE 가 늘었다.
const YAHOO_MAX_CONCURRENT = 8;
// 슬롯은 임대(lease)로 관리한다. fetch 가 abort 신호에도 정리되지 않는 경우가 있어
// (실측: active 8 고정·servedTotal 정지) 임대 만료 시간이 지난 슬롯은 강제 회수한다.
const YAHOO_SLOT_LEASE_MAX_MS = 3_500;
// 429 회로차단: Yahoo 가 IP 단위로 거절하기 시작하면(실측 2026-12-18 전 지수·시세 429)
// 요청을 계속 보내도 대기만 길어지고 큐가 막힌다. 429 를 보면 잠시 Yahoo 를 건너뛰어
// 호출자가 CNBC·네이버 등 대체 공급자로 즉시 넘어가게 한다. 성공하면 즉시 해제한다.
const YAHOO_COOLDOWN_BASE_MS = Math.max(0, Number(process.env.YAHOO_COOLDOWN_BASE_MS || 20_000));
const YAHOO_COOLDOWN_MAX_MS = Math.max(
  YAHOO_COOLDOWN_BASE_MS,
  Number(process.env.YAHOO_COOLDOWN_MAX_MS || 300_000),
);
let yahooCooldownUntil = 0;
let yahooCooldownStep = 0;
let yahooRateLimitTotal = 0;

function yahooInCooldown(now = Date.now()): boolean {
  return now < yahooCooldownUntil;
}

function noteYahooRateLimit(now = Date.now()): void {
  yahooCooldownStep = Math.min(yahooCooldownStep + 1, 5);
  const waitMs = Math.min(
    YAHOO_COOLDOWN_MAX_MS,
    YAHOO_COOLDOWN_BASE_MS * 2 ** (yahooCooldownStep - 1),
  );
  yahooCooldownUntil = Math.max(yahooCooldownUntil, now + waitMs);
  yahooRateLimitTotal += 1;
}

function noteYahooSuccess(): void {
  yahooCooldownStep = 0;
  yahooCooldownUntil = 0;
}

/** 운영 진단용: 429 회로차단 상태. */
export function yahooCooldownSnapshot(): {
  active: boolean;
  remainingMs: number;
  step: number;
  rateLimitTotal: number;
} {
  const now = Date.now();
  return {
    active: yahooInCooldown(now),
    remainingMs: Math.max(0, yahooCooldownUntil - now),
    step: yahooCooldownStep,
    rateLimitTotal: yahooRateLimitTotal,
  };
}

let yahooLeaseSeq = 0;
let yahooServedTotal = 0;
let yahooQueueTimeoutTotal = 0;
let yahooQueueWaitMsTotal = 0;
let yahooReclaimedTotal = 0;
const yahooActiveLeases = new Map<number, { url: string; at: number }>();
const yahooWaiters: Array<{ run: () => void; queuedAt: number }> = [];

/** 운영 진단용: Yahoo 동시 요청 게이트 상태. 값이 새면 active·oldestActiveAgeMs 가 계속 커진다. */
export function yahooGateSnapshot(): {
  active: number; waiting: number; max: number; servedTotal: number; queueTimeouts: number;
  avgQueueWaitMs: number; reclaimed: number; oldestActiveAgeMs: number; oldestActiveUrl: string | null;
} {
  const now = Date.now();
  let oldest: { url: string; at: number } | null = null;
  for (const lease of yahooActiveLeases.values()) {
    if (!oldest || lease.at < oldest.at) oldest = lease;
  }
  return {
    active: yahooActiveLeases.size,
    waiting: yahooWaiters.length,
    max: YAHOO_MAX_CONCURRENT,
    servedTotal: yahooServedTotal,
    queueTimeouts: yahooQueueTimeoutTotal,
    avgQueueWaitMs: yahooServedTotal > 0 ? Math.round(yahooQueueWaitMsTotal / yahooServedTotal) : 0,
    reclaimed: yahooReclaimedTotal,
    oldestActiveAgeMs: oldest ? now - oldest.at : 0,
    oldestActiveUrl: oldest ? oldest.url.slice(0, 90) : null,
  };
}

function grantYahooLease(url: string): number {
  const leaseId = ++yahooLeaseSeq;
  yahooActiveLeases.set(leaseId, { url, at: Date.now() });
  return leaseId;
}

function serveNextYahooWaiter(): void {
  if (yahooActiveLeases.size >= YAHOO_MAX_CONCURRENT) return;
  const next = yahooWaiters.shift();
  if (!next) return;
  yahooQueueWaitMsTotal += Math.max(0, Date.now() - next.queuedAt);
  next.run();
}

function releaseYahooSlot(leaseId: number): void {
  if (!yahooActiveLeases.delete(leaseId)) return;
  yahooServedTotal += 1;
  serveNextYahooWaiter();
}

function reclaimExpiredYahooLeases(): void {
  const cutoff = Date.now() - YAHOO_SLOT_LEASE_MAX_MS;
  for (const [leaseId, lease] of yahooActiveLeases) {
    if (lease.at <= cutoff) {
      yahooActiveLeases.delete(leaseId);
      yahooReclaimedTotal += 1;
      yahooServedTotal += 1;
    }
  }
  while (yahooWaiters.length > 0 && yahooActiveLeases.size < YAHOO_MAX_CONCURRENT) {
    const next = yahooWaiters.shift();
    if (!next) break;
    yahooQueueWaitMsTotal += Math.max(0, Date.now() - next.queuedAt);
    next.run();
  }
}
const yahooLeaseWatchdog = setInterval(reclaimExpiredYahooLeases, 1_000);
yahooLeaseWatchdog.unref?.();

async function acquireYahooSlot(url: string, signal?: AbortSignal): Promise<number> {
  if (signal?.aborted) throw signal.reason ?? new Error('YAHOO_CHART_ABORTED');
  if (yahooActiveLeases.size < YAHOO_MAX_CONCURRENT && yahooWaiters.length === 0) {
    return grantYahooLease(url);
  }
  return await new Promise<number>((resolve, reject) => {
    const waiter = {
      queuedAt: Date.now(),
      run: () => {
        cleanup();
        resolve(grantYahooLease(url));
      },
    };
    const onAbort = () => {
      cleanup();
      reject(signal?.reason ?? new Error('YAHOO_CHART_ABORTED'));
    };
    const cleanup = () => {
      const index = yahooWaiters.indexOf(waiter);
      if (index >= 0) yahooWaiters.splice(index, 1);
      signal?.removeEventListener('abort', onAbort);
      clearTimeout(timeout);
    };
    // 신호가 없는 호출자도 큐에서 영원히 기다리지 않도록 별도 상한을 둔다.
    const timeout = setTimeout(() => {
      cleanup();
      yahooQueueTimeoutTotal += 1;
      reject(new Error('YAHOO_QUEUE_TIMEOUT'));
    }, YAHOO_QUEUE_WAIT_MS);
    timeout.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    yahooWaiters.push(waiter);
  });
}

type YahooFetchHooks = {
  // 실제 HTTP 가 시작되는 순간(슬롯 획득 직후). 대기열에서 보낸 시간은 네트워크 예산에서 뺀다.
  onNetworkStart?: () => void;
  // 슬롯을 얻기 전에 실패(쿨다운·대기열 타임아웃·중단). 보조 호스트를 즉시 띄우는 데 쓴다.
  onPreNetworkFailure?: (error: unknown) => void;
};

async function fetchJson<T>(url: string, signal?: AbortSignal, hooks?: YahooFetchHooks, budgetMs: number = YAHOO_CHART_BUDGET_MS): Promise<T> {
  if (yahooInCooldown()) {
    const error = new Error('YAHOO_RATE_LIMIT_COOLDOWN');
    hooks?.onPreNetworkFailure?.(error);
    throw error;
  }
  if (signal?.aborted) {
    const error = signal.reason ?? new Error('YAHOO_CHART_ABORTED');
    hooks?.onPreNetworkFailure?.(error);
    throw error;
  }
  // 슬롯이 비어 있으면 마이크로태스크도 거치지 않고 바로 잡는다. 네트워크 시작
  // 콜백(응답 예산 타이머)이 호출 시점에 동기적으로 걸려야 호출자 타이머 계약과 순서가 맞는다.
  let leaseId: number | null = yahooActiveLeases.size < YAHOO_MAX_CONCURRENT && yahooWaiters.length === 0
    ? grantYahooLease(url)
    : null;
  if (leaseId == null) {
    try {
      leaseId = await acquireYahooSlot(url, signal);
    } catch (error) {
      hooks?.onPreNetworkFailure?.(error);
      throw error;
    }
  }
  hooks?.onNetworkStart?.();
  // 슬롯을 잡은 뒤에는 반드시 유한 시간 안에 반환한다. Node fetch 는 abort 신호를 받아도
  // 큰 응답 본문 파싱 중 드물게 promise 가 정리되지 않는 사례가 있었다(실측: hard-timeout
  // 이후 finally 미도달). 그래서 abort 와 별개로 Promise.race 로 시간을 끊고 슬롯을 반납한다.
  const hardTimeoutController = new AbortController();
  const combinedSignal = signal
    ? AbortSignal.any([signal, hardTimeoutController.signal])
    : hardTimeoutController.signal;
  const attempt = (async () => {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: combinedSignal,
      headers: {
        accept: 'application/json,text/plain,*/*',
        'accept-language': 'ko-KR,ko;q=0.9,en-US;q=0.8,en;q=0.7',
        'user-agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
      },
    });

    if (res.status === 429) {
      noteYahooRateLimit();
      throw new Error('YAHOO_CHART_HTTP_429');
    }

    if (!res.ok) {
      throw new Error(`YAHOO_CHART_HTTP_${res.status}`);
    }

    const parsed = (await res.json()) as T;
    noteYahooSuccess();
    return parsed;
  })();
  // race 를 먼저 떠난 attempt 의 늦은 거절이 unhandledRejection 이 되지 않게 한다.
  attempt.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const guard = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = new Error('YAHOO_FETCH_TIMEOUT');
        hardTimeoutController.abort(error);
        reject(error);
      }, budgetMs);
      timer.unref?.();
      if (signal) {
        onAbort = () => {
          hardTimeoutController.abort(signal.reason);
          reject(signal.reason ?? new Error('YAHOO_CHART_ABORTED'));
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
      }
    });
    return await Promise.race([attempt, guard]);
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    releaseYahooSlot(leaseId);
  }
}

async function validChart(url: string, signal: AbortSignal, hooks?: YahooFetchHooks, budgetMs: number = YAHOO_CHART_BUDGET_MS): Promise<YahooChartResult> {
  const data = await fetchJson<any>(url, signal, hooks, budgetMs);
  const result = data?.chart?.result?.[0];
  if (!result?.indicators?.quote?.[0]) throw new Error(`YAHOO_CHART_EMPTY_RESULT:${url}`);
  return result as YahooChartResult;
}

async function hedgedYahooChart(
  urls: [string, string],
  signal?: AbortSignal,
  budgetMs: number = YAHOO_CHART_BUDGET_MS,
): Promise<YahooChartResult> {
  if (signal?.aborted) throw signal.reason ?? new Error('YAHOO_CHART_ABORTED');
  const controllers = [new AbortController(), new AbortController()];
  let finished = false;
  let hedgeTimer: ReturnType<typeof setTimeout> | undefined;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let rejectDeadline: (reason: unknown) => void = () => {};
  const deadline = new Promise<never>((_resolve, reject) => { rejectDeadline = reject; });
  const abort = (reason: unknown) => {
    controllers.forEach(controller => controller.abort(reason));
    rejectDeadline(reason);
  };
  const onAbort = () => abort(signal?.reason ?? new Error('YAHOO_CHART_ABORTED'));
  signal?.addEventListener('abort', onAbort, { once: true });
  // 네트워크 예산(2.8초)과 대체 호스트 지연(900ms)은 첫 요청이 실제로 슬롯을 얻어
  // HTTP 를 시작한 뒤부터 잰다. 슬롯 대기 중에 타이머를 걸면 대기열이 길어질 때
  // 아무 요청도 보내지 못한 채 예산 초과로 실패하고, 대체 호스트 요청까지 미리
  // 대기열에 쌓여 혼잡을 두 배로 키운다.
  const armNetworkBudget = () => {
    if (finished || deadlineTimer) return;
    deadlineTimer = setTimeout(() => abort(new Error('YAHOO_CHART_BUDGET_EXCEEDED')), budgetMs);
    hedgeTimer = setTimeout(() => startSecond(), YAHOO_HEDGE_DELAY_MS);
  };
  let resolveSecond: (value: YahooChartResult) => void = () => {};
  let rejectSecond: (reason: unknown) => void = () => {};
  const second = new Promise<YahooChartResult>((resolve, reject) => {
    resolveSecond = resolve;
    rejectSecond = reject;
  });
  let secondStarted = false;
  function startSecond() {
    if (secondStarted || finished || signal?.aborted) return;
    secondStarted = true;
    validChart(urls[1], controllers[1].signal, { onNetworkStart: armNetworkBudget }, budgetMs).then(resolveSecond, rejectSecond);
  }
  const onPreNetworkFailure = (error: unknown) => {
    if (finished) return;
    // 쿨다운은 IP 단위 차단이라 보조 호스트도 즉시 실패한다. 두 번 기다리지 않고 끝낸다.
    if (error instanceof Error && error.message === 'YAHOO_RATE_LIMIT_COOLDOWN') {
      abort(error);
      return;
    }
    // 대기열 타임아웃 등으로 첫 요청이 HTTP 전에 끝나면 기다리지 않고 보조 호스트를 띄운다.
    startSecond();
  };
  const first = validChart(urls[0], controllers[0].signal, {
    onNetworkStart: armNetworkBudget,
    onPreNetworkFailure,
  }, budgetMs);
  // 보조 호스트가 시작되지 않은 채 첫 요청만 거절돼도 Promise.any 가 빈손으로 끝나지
  // 않도록, 첫 요청의 사전 실패 경로에서 두 번째 요청을 만들고 그 결과를 같은 race 에 넣는다.
  first.catch((error) => {
    if (finished) return;
    if (error instanceof Error && error.message === 'YAHOO_RATE_LIMIT_COOLDOWN') abort(error);
    else startSecond();
  });
  second.catch(() => undefined);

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
    clearTimeout(deadlineTimer);
    clearTimeout(hedgeTimer);
    signal?.removeEventListener('abort', onAbort);
    controllers[0].abort();
    controllers[1].abort();
  }
}

function alternateYahooChartSymbol(symbol: string): string | null {
  const clean = cleanTicker(symbol);
  // 나스닥 디렉토리의 우선주 표기(ABR-D)는 Yahoo 에서 ABR-PD 로 제공된다.
  // BRK-B 같은 클래스 주식은 그대로 존재하므로 직접 기호를 먼저 시도하고
  // not-found 결과일 때만 이 대체 기호를 사용한다.
  const preferred = /^([A-Z0-9]+)-([A-Z])$/u.exec(clean);
  if (preferred) return `${preferred[1]}-P${preferred[2]}`;
  // 한국 ETF 등 일부 상품은 거래소 접미사(.KS/.KQ)가 다르게 조회될 수 있다.
  const kr = /^(\d{6})\.(KS|KQ)$/u.exec(clean);
  if (kr) return `${kr[1]}.${kr[2] === 'KS' ? 'KQ' : 'KS'}`;
  return null;
}

function isYahooSymbolNotFound(message: string | null): boolean {
  if (!message) return false;
  return /YAHOO_CHART_HTTP_404|YAHOO_CHART_EMPTY_RESULT|YAHOO_HEDGED_PAIR_FAILED:.*(?:404|EMPTY_RESULT)/u.test(message);
}

async function fetchYahooChart(
  symbol: string,
  params?: { range: string; interval: string },
  signal?: AbortSignal,
  budgetMs: number = YAHOO_CHART_BUDGET_MS,
): Promise<YahooChartResult> {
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

  const alternate = alternateYahooChartSymbol(symbol);
  const candidates = alternate && alternate !== symbol ? [symbol, alternate] : [symbol];
  const errors: string[] = [];
  let lastMessage: string | null = null;
  for (const candidate of candidates) {
    const encoded = encodeURIComponent(candidate);
    let candidateFailed = false;
    for (const q of query) {
      try {
        return await hedgedYahooChart([
          `https://query1.finance.yahoo.com/v8/finance/chart/${encoded}?${q}`,
          `https://query2.finance.yahoo.com/v8/finance/chart/${encoded}?${q}`,
        ], signal, budgetMs).then(result => {
          if (result.meta?.symbol && cleanTicker(result.meta.symbol) !== cleanTicker(candidate)) {
            throw new Error('YAHOO_PROVIDER_SYMBOL_MISMATCH');
          }
          return result;
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        errors.push(message);
        lastMessage = message;
        candidateFailed = true;
      }
    }
    // 시간초과·429 같은 일시 오류로 대체 기호를 추가 소비하지 않는다.
    if (!candidateFailed || !isYahooSymbolNotFound(lastMessage)) break;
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

  const rows = result.timestamp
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

  // Yahoo often appends a placeholder trailing bar after the session/hours:
  // open=high=low=close and volume=0 (verified live: 005930 1H 15:00 KST and
  // AAPL 1H 16:00 ET). It is not a traded candle; keeping it as a closed bar
  // turned volumeRatio20 into 0 and added a flat bar to ATR/pattern inputs.
  // Only strip degenerate bars at the tail; a real zero-volume flat bar in the
  // middle of history is preserved.
  while (rows.length > 0) {
    const last = rows[rows.length - 1];
    const placeholder = last.volume === 0
      && last.open === last.high
      && last.high === last.low
      && last.low === last.close;
    if (!placeholder) break;
    rows.pop();
  }
  return rows;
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

/**
 * Session-anchored 4H aggregation for Yahoo 60m rows.
 *
 * Grouping from the start of a contiguous run and dropping anything short of
 * four bars lost the entire afternoon session every day (KR hourly rows are
 * 09:00..15:00 = 7 bars, so 13/14/15 were flushed away and a two-year 4H
 * chart held only one bar per day). Buckets now start at the run's first bar
 * (09:00 KST for KR, 09:30 ET for US) and keep a short closing bucket when it
 * has at least 2 real bars. A 1-bar tail is more likely a data gap than a
 * session segment, so it stays dropped instead of fabricating a 4H bar.
 */
function aggregateSessionAnchoredCandles(
  rows: Candle[],
  size: number,
  maximumGapMs: number,
): Candle[] {
  if (size <= 1) return rows;
  const output: Candle[] = [];
  let run: Candle[] = [];

  const emit = (chunk: Candle[]) => {
    output.push({
      time: chunk[0].time,
      open: chunk[0].open,
      high: Math.max(...chunk.map((item) => item.high)),
      low: Math.min(...chunk.map((item) => item.low)),
      close: chunk[chunk.length - 1].close,
      volume: chunk.reduce((sum, item) => sum + item.volume, 0),
    });
  };

  const flushRun = () => {
    for (let start = 0; start < run.length; start += size) {
      const chunk = run.slice(start, start + size);
      const isTail = start + size >= run.length;
      if (chunk.length === size || (isTail && chunk.length >= 2)) emit(chunk);
    }
    run = [];
  };

  for (const row of rows) {
    if (run.length > 0) {
      const previousMs = Date.parse(String(run[run.length - 1].time));
      const currentMs = Date.parse(String(row.time));
      const contiguous = Number.isFinite(previousMs)
        && Number.isFinite(currentMs)
        && currentMs > previousMs
        && currentMs - previousMs <= maximumGapMs;
      if (!contiguous) flushRun();
    }
    run.push(row);
  }
  flushRun();
  return output;
}

export function aggregateYahooDerivedTimeframe(timeframe: string, rows: Candle[]): Candle[] {
  switch (String(timeframe)) {
    case '3m':
      return aggregateContinuousCandles(rows, 3, 90_000);
    case '4H':
      return aggregateSessionAnchoredCandles(rows, 4, 90 * 60_000);
    default:
      return rows;
  }
}

export async function getQuote(
  entryOrTicker: CatalogEntry | string,
  options: YahooChartRequestOptions = {},
): Promise<Partial<Quote>> {
  const ticker = getTickerFromEntry(entryOrTicker);
  const symbol = yahooSymbol(ticker, options);
  const budgetMs = options.purpose === 'scanner' ? YAHOO_SCANNER_CHART_BUDGET_MS : YAHOO_CHART_BUDGET_MS;
  const result = await fetchYahooChart(symbol, undefined, options.signal, budgetMs);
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
      // Yahoo 5분봉은 최근 60일까지 허용(실측 4,646봉). 1개월(1,525봉)에서
      // 과거 봉이 잘려 보이던 문제를 줄인다.
      return { range: '60d', interval: '5m' };
    case '15m':
      return { range: '60d', interval: '15m' };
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
    // 스캐너는 지표·상위 시간봉(4H) 재구성에 필요한 만큼만 받는다. 60일치 15m(4,600봉)나
    // 6개월치 60m(4,300봉)을 6종목 동시에 받으면 한 건이 4초 예산을 넘겨 휴장 시간대
    // 미국주식 스캔이 통째로 비워졌다.
    if (sourceTimeframe === '1D') params.range = '1y';
    if (sourceTimeframe === '60m' || sourceTimeframe === '1H') params.range = '2mo';
    if (sourceTimeframe === '30m') params.range = '30d';
    if (sourceTimeframe === '15m') params.range = '15d';
    if (sourceTimeframe === '5m') params.range = '10d';
    if (sourceTimeframe === '1m') params.range = '5d';
  }
  const budgetMs = options.purpose === 'scanner' ? YAHOO_SCANNER_CHART_BUDGET_MS : YAHOO_CHART_BUDGET_MS;
  const result = await fetchYahooChart(symbol, params, options.signal, budgetMs);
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

// ---- 다종목 배치 시세 (v7 quote + crumb) ----------------------------------
// v8 chart 는 종목당 1요청이라 250종목 x ~1s/동시6 이면 목록 예산(6초)을 넘기고,
// 6레인 동시 타임아웃이 provider 서킷을 열어 NYSE 후보 전체가 거부됐다(실측 0/250).
// v7 quote 는 crumb 쿠키 세션으로 250종목을 1요청(~0.8초)에 돌려준다.
const YAHOO_QUOTE_BATCH_TIMEOUT_MS = 4_000;
const YAHOO_QUOTE_BATCH_CHUNK_SIZE = 250;
const YAHOO_QUOTE_SESSION_TTL_MS = 30 * 60_000;

let yahooQuoteSession: { cookie: string; crumb: string; expiresAt: number } | null = null;

async function fetchYahooQuoteSession(force = false) {
  if (!force && yahooQuoteSession && Date.now() < yahooQuoteSession.expiresAt) {
    return yahooQuoteSession;
  }

  const userAgent =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';
  const cookieResponse = await fetch('https://fc.yahoo.com', {
    redirect: 'manual',
    signal: AbortSignal.timeout(YAHOO_QUOTE_BATCH_TIMEOUT_MS),
    headers: { accept: 'text/html,*/*', 'user-agent': userAgent },
  });
  const headers = cookieResponse.headers as Headers & { getSetCookie?: () => string[] };
  const rawCookies = typeof headers.getSetCookie === 'function'
    ? headers.getSetCookie()
    : [cookieResponse.headers.get('set-cookie') ?? ''];
  const cookie = rawCookies
    .map((value) => value.split(';')[0])
    .filter(Boolean)
    .join('; ');

  if (!cookie) throw new Error('YAHOO_QUOTE_SESSION_COOKIE_MISSING');

  const crumbResponse = await fetch('https://query1.finance.yahoo.com/v1/test/getcrumb', {
    signal: AbortSignal.timeout(YAHOO_QUOTE_BATCH_TIMEOUT_MS),
    headers: { accept: 'text/plain,*/*', cookie, 'user-agent': userAgent },
  });
  const crumb = (await crumbResponse.text()).trim();

  if (!crumbResponse.ok || !crumb) {
    throw new Error(`YAHOO_QUOTE_CRUMB_HTTP_${crumbResponse.status}`);
  }

  yahooQuoteSession = { cookie, crumb, expiresAt: Date.now() + YAHOO_QUOTE_SESSION_TTL_MS };
  return yahooQuoteSession;
}

type YahooBatchItem = { ticker: string; symbol: string; querySymbol: string; name: string };

async function requestYahooQuoteChunk(
  session: { cookie: string; crumb: string },
  chunk: YahooBatchItem[],
  quotes: Map<string, Partial<Quote>>,
): Promise<void> {
  const userAgent =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36';

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const url =
        `https://query1.finance.yahoo.com/v7/finance/quote?symbols=${encodeURIComponent(chunk.map((item) => item.querySymbol).join(','))}`
        + `&crumb=${encodeURIComponent(session.crumb)}`;
      const response = await fetch(url, {
        signal: AbortSignal.timeout(YAHOO_QUOTE_BATCH_TIMEOUT_MS),
        headers: { accept: 'application/json,text/plain,*/*', 'user-agent': userAgent, cookie: session.cookie },
      });

      if (response.status === 401 && attempt === 0) {
        yahooQuoteSession = null;
        const refreshed = await fetchYahooQuoteSession(true);
        session.cookie = refreshed.cookie;
        session.crumb = refreshed.crumb;
        continue;
      }
      if (!response.ok) throw new Error(`YAHOO_QUOTE_BATCH_HTTP_${response.status}`);

      const data = await response.json() as any;
      const results: any[] = Array.isArray(data?.quoteResponse?.result) ? data.quoteResponse.result : [];
      const byQuerySymbol = new Map(chunk.map((item) => [item.querySymbol, item]));

      for (const row of results) {
        const matched = byQuerySymbol.get(cleanTicker(row?.symbol));
        if (!matched || quotes.has(matched.ticker)) continue;
        const price = safeNumber(row?.regularMarketPrice);
        if (!(price > 0)) continue;
        const previousClose = safeNumber(row?.regularMarketPreviousClose) || price;
        const changeAmount = row?.regularMarketChange != null
          ? safeNumber(row.regularMarketChange)
          : price - previousClose;
        const changePercent = row?.regularMarketChangePercent != null
          ? safeNumber(row.regularMarketChangePercent)
          : (previousClose ? (changeAmount / previousClose) * 100 : 0);
        const volume = safeNumber(row?.regularMarketVolume);
        const marketTime = safeNumber(row?.regularMarketTime);

        quotes.set(matched.ticker, {
          ticker: matched.ticker,
          symbol: matched.symbol,
          name: matched.name,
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
          open: safeNumber(row?.regularMarketOpen),
          high: safeNumber(row?.regularMarketDayHigh),
          low: safeNumber(row?.regularMarketDayLow),
          updatedAt: marketTime > 0 ? new Date(marketTime * 1000).toISOString() : new Date().toISOString(),
        } as Partial<Quote>);
      }
      return;
    } catch {
      if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
}

export async function getQuotesBatch(
  entries: ReadonlyArray<CatalogEntry | string>,
): Promise<Map<string, Partial<Quote>>> {
  const quotes = new Map<string, Partial<Quote>>();
  const seen = new Set<string>();
  const items: YahooBatchItem[] = [];

  for (const entry of entries) {
    const ticker = getTickerFromEntry(entry);
    if (isKrTicker(ticker) || isQualifiedKrTicker(ticker)) continue;
    let symbol: string;
    try {
      symbol = yahooSymbol(ticker, { exchange: (entry as any)?.exchange });
    } catch {
      continue;
    }
    if (!symbol || seen.has(symbol)) continue;
    seen.add(symbol);
    items.push({ ticker, symbol, querySymbol: symbol, name: getNameFromEntry(entry, ticker) });
  }

  if (!items.length) return quotes;

  let session: { cookie: string; crumb: string } | null = null;
  try {
    session = await fetchYahooQuoteSession();
  } catch {
    return quotes;
  }

  const runChunks = async (list: YahooBatchItem[]) => {
    const chunks: YahooBatchItem[][] = [];
    for (let offset = 0; offset < list.length; offset += YAHOO_QUOTE_BATCH_CHUNK_SIZE) {
      chunks.push(list.slice(offset, offset + YAHOO_QUOTE_BATCH_CHUNK_SIZE));
    }
    // 청크는 병렬로 보낸다(순차 재시도 누적으로 목록 로딩이 수십 초 걸리던 문제).
    await Promise.all(chunks.map((chunk) => requestYahooQuoteChunk(session!, chunk, quotes)));
  };

  await runChunks(items);

  // 미국 우선주는 Yahoo 가 'ABR-D' 대신 'ABR-PD' 표기를 쓴다. 원 표기로 빠진
  // 종목만 '-P<letter>' 로 한 번 더 조회한다(BRK-B 같은 클래스주는 첫 조회에서 이미 채워짐).
  const retryItems = items
    .filter((item) => !quotes.has(item.ticker))
    .map((item) => {
      const match = /^(.+)-([A-Z])$/.exec(item.symbol);
      return match ? { ...item, querySymbol: `${match[1]}-P${match[2]}` } : null;
    })
    .filter((item): item is YahooBatchItem => item !== null && item.querySymbol !== item.symbol);

  if (retryItems.length) await runChunks(retryItems);

  return quotes;
}
