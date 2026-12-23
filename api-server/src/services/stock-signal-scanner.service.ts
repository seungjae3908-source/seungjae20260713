import { markScanActivity } from './scan-activity';
import { randomUUID } from 'node:crypto';
import type { Candle, Timeframe } from '../sample/types';
import {
  ScanProviderUnavailableError,
  createBoundedScannerService,
  type ScanExecutionOptions,
} from './bounded-scanner.service';
import { buildContext, type ScanFilters } from './signal.service';
import { finalizeScannerCandidateOrder, rankScannerCandidates } from './scanner-candidate-ranking.service';
import { loadScannerShadowRankingCalibration } from './scanner-shadow-ranking-calibration.service';
import { buildScannerDiscoveryView } from './scanner-discovery-view.service';
import { applyStockSignalPolicy } from './scanner-signal-policy.service';
import { applyScannerSignalLifecycle, scannerCardAlertEligible } from './scanner-signal-lifecycle.service';
import { applyScannerQuantHardening } from './scanner-quant-hardening.service';
import { applyScannerMarketProfile } from './scanner-market-profile-overlay.service';
import { enrichStockScannerCardsWithNewsDisclosureIntelligence } from './scanner-news-disclosure-intelligence.service';
import { ScannerProviderHealthTracker } from './scanner-provider-health.service';
import {
  scannerContextTimeframe,
  scannerStrategyForTimeframe,
  type ScannerStrategyMode,
} from './scanner-quant-strategy.service';
import type { ScannerBacktestQualitySummary, ScannerResponse, ScannerSignalCard } from './scanner-signal.types';
import { ScannerUniverseService } from './scanner-universe.service';
import { getQuotesBatch as getNaverQuotesBatch } from '../providers/naver';
import { scannerTimestampMs } from './scanner-data-quality.service';
import { filterRegularSessionCandles } from './regular-session-candles';
import { applyNoiseFilterToCard, loadLearnedSignalFilter } from './scanner-noise-filter.service';
import { applyKrFlowOverlay, applyUsVolumeFlowOverlay, loadKrFlowSnapshots } from './scanner-kr-flow-overlay.service';

export interface StockSignalScanRequest {
  memberId: string;
  market: 'KR' | 'US';
  indicators: string[];
  filters: ScanFilters;
  cursor: number;
  batchSize: number;
  strategyMode?: ScannerStrategyMode;
  /** Exact, digest-verified research quality keyed by scanner symbol. */
  backtests?: Readonly<Record<string, ScannerBacktestQualitySummary | undefined>>;
  signal?: AbortSignal;
  /**
   * 백그라운드 공개 스캐너(신호 인텔리전스 사이클) 전용 스캔 예산.
   * 브라우저 라우트는 지정하지 않아 기존 10초 라우트 예산을 그대로 쓴다.
   */
  scanBudgetMs?: number;
}

type UsTradingSession = {
  name: 'premarket' | 'regular' | 'after-hours';
  startMinute: number;
  endMinute: number;
};

const US_TRADING_SESSIONS: readonly UsTradingSession[] = [
  { name: 'premarket', startMinute: 4 * 60, endMinute: 9 * 60 + 30 },
  { name: 'regular', startMinute: 9 * 60 + 30, endMinute: 16 * 60 },
  { name: 'after-hours', startMinute: 16 * 60, endMinute: 20 * 60 },
];

function applyUniverseStaleness(card: ScannerSignalCard, stale: boolean): ScannerSignalCard {
  if (!stale) return card;
  return {
    ...card,
    score: Math.min(card.score, 49),
    confidence: Math.min(card.confidence, 49),
    dataState: 'stale',
    strongSignalEligible: false,
    signalState: 'INVALIDATED',
    pricePlan: { entryZone: null, invalidation: null, stopLoss: null, targets: [], riskReward: null },
    dataQuality: card.dataQuality ? {
      ...card.dataQuality,
      state: 'DATA_UNTRUSTED',
      score: Math.min(card.dataQuality.score, 49),
      strongSignalAllowed: false,
      issues: [...card.dataQuality.issues, {
        code: 'PROVIDER_DISAGREEMENT', severity: 'blocking', message: '종목 마스터가 마지막 정상 캐시 또는 fallback입니다.',
      }],
    } : undefined,
    warnings: [...new Set([...card.warnings, '종목 마스터가 마지막 정상 캐시 또는 fallback입니다.', 'DATA_UNTRUSTED: 승인·실행 호환 가격정보를 폐기했습니다.'])],
  };
}

function selectedConditions(requested: string[]): string[] {
  return [...new Set(requested.map((item) => item.trim()).filter(Boolean))];
}

function candleTimestamp(value: Candle['time']): number | null {
  if (typeof value === 'number') {
    const normalized = value < 10_000_000_000 ? value * 1_000 : value;
    return Number.isFinite(normalized) ? normalized : null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function usWallClock(value: Candle['time']): { date: string; minuteOfDay: number } | null {
  const at = candleTimestamp(value);
  if (at == null) return null;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(at));
  const values = new Map(parts.map((part) => [part.type, part.value]));
  const year = values.get('year');
  const month = values.get('month');
  const day = values.get('day');
  const hour = Number(values.get('hour'));
  const minute = Number(values.get('minute'));
  if (!year || !month || !day || !Number.isFinite(hour) || !Number.isFinite(minute)) return null;
  return { date: `${year}-${month}-${day}`, minuteOfDay: hour * 60 + minute };
}

function usSession(minuteOfDay: number): UsTradingSession | null {
  return US_TRADING_SESSIONS.find((session) => minuteOfDay >= session.startMinute && minuteOfDay < session.endMinute) ?? null;
}

export function aggregateUsSessionCandles(rows: Candle[], lowerIntervalMinutes: number, targetMinutes: number): Candle[] {
  if (lowerIntervalMinutes <= 0 || targetMinutes <= lowerIntervalMinutes || targetMinutes % lowerIntervalMinutes !== 0) return [];
  const expectedBars = targetMinutes / lowerIntervalMinutes;
  const buckets = new Map<string, Array<{ candle: Candle; minuteOfDay: number; at: number }>>();
  for (const candle of rows) {
    const at = candleTimestamp(candle.time);
    const wall = usWallClock(candle.time);
    if (at == null || !wall) continue;
    const session = usSession(wall.minuteOfDay);
    if (!session) continue;
    const offset = wall.minuteOfDay - session.startMinute;
    const bucketStartMinute = session.startMinute + Math.floor(offset / targetMinutes) * targetMinutes;
    if (bucketStartMinute + targetMinutes > session.endMinute) continue;
    const key = `${wall.date}:${session.name}:${bucketStartMinute}`;
    const bucket = buckets.get(key) ?? [];
    bucket.push({ candle, minuteOfDay: wall.minuteOfDay, at });
    buckets.set(key, bucket);
  }
  const result: Candle[] = [];
  for (const [key, bucket] of buckets) {
    if (bucket.length !== expectedBars) continue;
    const bucketStartMinute = Number(key.slice(key.lastIndexOf(':') + 1));
    const ordered = [...bucket].sort((left, right) => left.at - right.at);
    const complete = ordered.every((row, index) => row.minuteOfDay === bucketStartMinute + index * lowerIntervalMinutes
      && (index === 0 || row.at - ordered[index - 1].at === lowerIntervalMinutes * 60_000));
    if (!complete) continue;
    result.push({
      time: ordered[0].candle.time,
      open: ordered[0].candle.open,
      high: Math.max(...ordered.map((row) => row.candle.high)),
      low: Math.min(...ordered.map((row) => row.candle.low)),
      close: ordered.at(-1)!.candle.close,
      volume: ordered.reduce((sum, row) => sum + row.candle.volume, 0),
    });
  }
  return result.sort((left, right) => (candleTimestamp(left.time) ?? 0) - (candleTimestamp(right.time) ?? 0));
}

function abortError(): Error {
  const error = new Error('Scanner candle request aborted');
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  throw abortError();
}

export function completedStockScannerCandles(market: 'KR' | 'US', timeframe: string, rows: Candle[], now = Date.now()): Candle[] {
  const interval = ({ '1m': 60_000, '3m': 180_000, '5m': 300_000, '15m': 900_000,
    '30m': 1_800_000, '60m': 3_600_000, '1H': 3_600_000, '4H': 14_400_000 } as Record<string, number>)[timeframe];
  const formatter = timeframe === '1D' ? new Intl.DateTimeFormat('en-US', {
    timeZone: market === 'US' ? 'America/New_York' : 'Asia/Seoul', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }) : null;
  const wall = (at: number) => {
    const p = new Map(formatter!.formatToParts(new Date(at)).map(v => [v.type, v.value]));
    return { date: `${p.get('year')}-${p.get('month')}-${p.get('day')}`, minute: Number(p.get('hour')) * 60 + Number(p.get('minute')) };
  };
  return rows.filter(row => {
    const at = scannerTimestampMs(row.time);
    // Preserve corrupt/future facts for the quality gate to reject explicitly.
    if (at == null || at > now) return true;
    if (interval != null) return at + interval <= now;
    if (!formatter) return true;
    const bar = wall(at), current = wall(now);
    return bar.date < current.date || (bar.date === current.date && current.minute >= (market === 'US' ? 16 * 60 : 15 * 60 + 30));
  });
}

async function loadStockCandles(
  market: 'KR' | 'US',
  ticker: string,
  timeframe: string,
  providerHealth: ScannerProviderHealthTracker,
  signal?: AbortSignal,
  exchange?: string | null,
  /** 원천 봉 조회 공유 — 미 4H(원천 60m)와 맥락 60m 이 같은 Yahoo 요청을 두 번 하지 않게 한다. */
  fetchRaw?: (ticker: string, timeframe: Timeframe) => Promise<Candle[]>,
): Promise<Candle[]> {
  throwIfAborted(signal);
  const raw = fetchRaw ?? ((targetTicker: string, targetTimeframe: Timeframe) => providerHealth.getCandles(market, targetTicker, targetTimeframe, signal, exchange));
  const sessionTimeZone = market === 'US' ? 'America/New_York' : 'Asia/Seoul';
  // 1D 이상 봉은 세션 필터를 적용하지 않는다. 분봉·시간봉만 정규장 봉을 쓴다.
  const intraday = timeframe !== '1D' && timeframe !== '1W';
  const regularOnly = (rows: Candle[]): Candle[] => intraday ? filterRegularSessionCandles(rows, sessionTimeZone) : rows;
  if (market === 'US' && timeframe === '3m') {
    const oneMinute = regularOnly(await raw(ticker, '1m'));
    throwIfAborted(signal);
    return completedStockScannerCandles(market, timeframe, aggregateUsSessionCandles(oneMinute, 1, 3));
  }
  if (market === 'US' && timeframe === '4H') {
    const hourly = regularOnly(await raw(ticker, '60m'));
    throwIfAborted(signal);
    return completedStockScannerCandles(market, timeframe, aggregateUsSessionCandles(hourly, 60, 240));
  }
  const candles = regularOnly(await raw(ticker, timeframe as Timeframe));
  throwIfAborted(signal);
  return completedStockScannerCandles(market, timeframe, candles);
}

/** 선택한 스캔 조건 중 재무·공시·뉴스 맥락 데이터를 요구하는 항목이 있는지. */
function scannerNeedsExternalContext(selected: readonly string[]): boolean {
  const contextKeys = new Set([
    'undervalued', 'low_per', 'low_pbr', 'roe_improving', 'positive_disclosure', 'positive_news',
  ]);
  return selected.some((key) => contextKeys.has(key));
}

function boundedCompatibilityTimeframe(timeframe: string): Timeframe {
  return (timeframe === '1m' || timeframe === '3m' ? '5m' : timeframe) as Timeframe;
}

/**
 * Wall-clock budget the HTTP route gives one stock scan. Must equal
 * STOCK_SCANNER_ROUTE_DEADLINE_MS in `routes/bounded-market-scan.ts` (asserted
 * by bounded-market-scan.smoke.test.ts); every internal budget below is derived
 * from it and always ends first. If an
 * internal deadline outlived the route deadline the route would abort the scan
 * before it could return partial results and every slow scan would surface as
 * a bare timeout.
 */
export const STOCK_SCANNER_ROUTE_BUDGET_MS = 10_000;
/** Ranking, lifecycle and JSON serialisation after the scan and enrichment. */
export const STOCK_SCANNER_POSTPROCESS_RESERVE_MS = 300;
/** Upper bound for news/disclosure enrichment after the scan. */
export const STOCK_SCANNER_INTELLIGENCE_MAX_MS = 1_200;
/** Floor so a slow universe lookup still leaves the scanner a usable window. */
const STOCK_SCANNER_MIN_SCAN_MS = 500;

/** Remaining scan deadline after universe lookup, always strictly inside the route budget. */
export function stockScannerScanDeadlineMs(elapsedMs: number, budgetMs: number = STOCK_SCANNER_ROUTE_BUDGET_MS): number {
  const remaining = budgetMs
    - STOCK_SCANNER_POSTPROCESS_RESERVE_MS
    - STOCK_SCANNER_INTELLIGENCE_MAX_MS
    - Math.max(0, elapsedMs);
  return Math.max(STOCK_SCANNER_MIN_SCAN_MS, remaining);
}

/** Enrichment budget for whatever time is left before the post-processing reserve. */
export function stockScannerIntelligenceBudgetMs(elapsedMs: number, budgetMs: number = STOCK_SCANNER_ROUTE_BUDGET_MS): number {
  return Math.max(0, Math.min(
    STOCK_SCANNER_INTELLIGENCE_MAX_MS,
    budgetMs - STOCK_SCANNER_POSTPROCESS_RESERVE_MS - Math.max(0, elapsedMs),
  ));
}

/**
 * 스캔의 상위 시간봉 맥락 시간봉.
 * 미국주식 1D(position)만 60분봉을 쓴다 — 미국 정규장 6.5시간은 4H 봉으로 균등 분할되지 않아
 * 4H 집계가 하루 1봉(2개월 40봉)만 만들고 EMA60·1H/4H 상위추세를 재구성할 수 없었다.
 */
export function stockScannerContextTimeframe(
  market: 'KR' | 'US',
  primaryTimeframe: string,
  strategyMode: ScannerStrategyMode,
): '15m' | '60m' | '4H' {
  if (market === 'US' && primaryTimeframe === '1D') return '60m';
  return scannerContextTimeframe(strategyMode);
}

/** 공개 스캐너 사이클은 브라우저가 아니므로 더 긴 예산을 요청할 수 있다(상한 60초). */
export function stockScannerRequestBudgetMs(request: Pick<StockSignalScanRequest, 'scanBudgetMs'>): number {
  const requested = Number(request.scanBudgetMs);
  if (!Number.isFinite(requested) || requested <= STOCK_SCANNER_ROUTE_BUDGET_MS) return STOCK_SCANNER_ROUTE_BUDGET_MS;
  return Math.min(60_000, Math.max(STOCK_SCANNER_ROUTE_BUDGET_MS, requested));
}

export const StockSignalScannerService = {
  async scan(request: StockSignalScanRequest): Promise<ScannerResponse> {
    markScanActivity();
    const startedAt = Date.now();
    const providerHealth = new ScannerProviderHealthTracker();
    const primaryTimeframe = String(request.filters.timeframe ?? '1D') === '1H' ? '60m' : String(request.filters.timeframe ?? '1D');
    const strategyMode = request.strategyMode ?? scannerStrategyForTimeframe(primaryTimeframe);
    const contextTimeframe = stockScannerContextTimeframe(request.market, primaryTimeframe, strategyMode);
    // 국내주식 4H 스캔은 내부적으로 1H(키움 60분봉) 캐시를 합산해 만든다.
    // 맥락 시간봉이 60m 이면 캐시 키('1H')가 달라 같은 60분봉을 종목마다 두 번 요청했다.
    // 캐시 키를 '1H' 로 맞춰 중복 공급자 요청을 없앤다(값은 동일한 60분봉).
    const contextLoadTimeframe = request.market === 'KR' && contextTimeframe === '60m' ? '1H' : contextTimeframe;
    const publicCoreOnly = String(request.memberId ?? '').toLowerCase().includes('signal-intelligence');
    const universe = await ScannerUniverseService.batch(request.market, request.cursor, request.batchSize, request.signal);
    // 국내주식 시세는 네이버 배치 API 1회로 먼저 채운다(종목별 호출 10회 → 1회).
    // 실패/지연(2.5초)은 조용히 넘기고 기존 종목별 체인으로 폴백한다.
    if (request.market === 'KR' && universe.entries.length > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          getNaverQuotesBatch(universe.entries).catch(() => undefined),
          new Promise<void>((resolve) => { timer = setTimeout(resolve, 2_500); }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    const candlesByTicker = new Map<string, Candle[]>();
    const contextByTicker = new Map<string, Candle[]>();
    const entryByTicker = new Map(universe.entries.map((entry) => [entry.ticker, entry]));
    // 같은 종목·원천 시간봉 조회는 한 번만 — 미 4H(원천 60m)와 맥락 60m, 국내 4H(1H 합산)와 맥락 1H 가
    // 동시에 같은 공급자 요청을 중복 생성하지 않도록 진행 중 요청을 공유한다.
    const rawCandleLoads = new Map<string, Promise<Candle[]>>();
    const scanner = createBoundedScannerService({
      catalog: universe.entries,
      getCandles: async (ticker, _timeframe, signal) => {
        const operationSignal = signal ?? request.signal;
        throwIfAborted(operationSignal);
        const exchange = entryByTicker.get(ticker)?.exchange;
        const fetchRaw = (targetTicker: string, targetTimeframe: Timeframe): Promise<Candle[]> => {
          const key = `${targetTicker}:${String(targetTimeframe)}`;
          const existing = rawCandleLoads.get(key);
          if (existing) return existing;
          const load = providerHealth.getCandles(request.market, targetTicker, targetTimeframe, operationSignal, exchange);
          rawCandleLoads.set(key, load);
          // 실패한 요청은 캐시하지 않는다(다음 조회가 다시 시도).
          load.catch(() => { if (rawCandleLoads.get(key) === load) rawCandleLoads.delete(key); });
          return load;
        };
        const [candles, context] = await Promise.all([
          loadStockCandles(request.market, ticker, primaryTimeframe, providerHealth, operationSignal, exchange, fetchRaw),
          primaryTimeframe === contextLoadTimeframe ? Promise.resolve<Candle[] | null>(null) : loadStockCandles(request.market, ticker, contextLoadTimeframe, providerHealth, operationSignal, exchange, fetchRaw).catch((error: unknown) => {
            if (operationSignal?.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
            return [];
          }),
        ]);
        throwIfAborted(operationSignal);
        candlesByTicker.set(ticker, candles);
        contextByTicker.set(ticker, context ?? candles);
        return candles;
      },
      getQuote: (ticker, signal) => providerHealth.getQuote(request.market, ticker, signal ?? request.signal),
      // 뉴스·재무·공시 맥락은 선택 조건이 그 데이터를 실제로 쓸 때만 조회한다.
      // 기술 조건(ma_breakout·volume_spike·ai_score 등)만 고르는 스캔에서 종목마다
      // 3개 외부 호출을 10종목 몰아 보내면 3초 이상 대기 후 부분 결과로 떨어졌다(실측 US 4.5초).
      getContext: (entry) => publicCoreOnly || !scannerNeedsExternalContext(request.indicators)
        ? Promise.resolve({ currency: entry.currency })
        : buildContext(entry),
      now: Date.now,
    });
    const scanBudgetMs = stockScannerRequestBudgetMs(request);
    const execution: ScanExecutionOptions = {
      signal: request.signal,
      deadlineMs: stockScannerScanDeadlineMs(Date.now() - startedAt, scanBudgetMs),
      // bounded-scanner 기본 상한(12초)은 브라우저 라우트 기준이다. 백그라운드
      // 공개 사이클이 scanBudgetMs(최대 60초)를 요청하면 그 예산까지 허용한다.
      deadlineCapMs: scanBudgetMs,
      // 완료봉 캐시가 장중에도 같은 봉 구간을 재사용하므로 US 스캔의 주 병목은
      // 종목별 시세(Yahoo) 대기다. 4동시성이면 10종목이 3웨이브가 되어 시세 대기가
      // 누적됐고(실측 11:21 US 4H 4/10), 웨이브당 4초 아이템 타임아웃에 걸렸다.
      // 6동시성으로 2웨이브에 끝내고 아이템 예산을 6초로 둔다(라우트 8초 예산 안).
      itemTimeoutMs: scanBudgetMs > STOCK_SCANNER_ROUTE_BUDGET_MS ? 9_000 : 6_000,
      // 4동시성(3웨이브)→6동시성(2웨이브)에 이어 10동시성(1웨이브)으로 올린다.
      // 스캐너 한 페이지가 10종목이므로 2웨이브에 걸쳐 종목별 조회 시간이 두 배로
      // 쌓이던 구조를 없앤다(국내 4H 실측 3.4~4.7초 → 1웨이브). 공급자 오류가 늘면
      // providerHealth/부분 결과로 그대로 드러나므로 감시 후 되돌릴 수 있다.
      concurrency: 10,
      limit: universe.entries.length || 1,
    };
    let raw: Awaited<ReturnType<ReturnType<typeof createBoundedScannerService>['scan']>>;
    try {
      raw = await scanner.scan(request.market, request.indicators, {
        ...request.filters,
        timeframe: boundedCompatibilityTimeframe(primaryTimeframe),
        minimumScore: undefined,
        maximumRiskScore: undefined,
      }, execution);
    } catch (error) {
      if (error instanceof ScanProviderUnavailableError) {
        Object.assign(error, { providerHealth: providerHealth.snapshot() });
      }
      throw error;
    }
    const selected = selectedConditions(request.indicators);
    const learnedNoiseFilter = await loadLearnedSignalFilter(request.market === 'KR' ? 'KR' : 'US').catch(() => null);
    // 국내 주식 수급(기관·외국인 순매매, 키움 ka10045 수집 파일) — 10분 캐시, 파일이 없으면 미확인 처리.
    const krFlowSnapshots = request.market === 'KR' ? await loadKrFlowSnapshots().catch(() => new Map()) : null;
    const broadCandidates = raw.cards.map((card) => {
      const entry = entryByTicker.get(card.ticker);
      if (!entry) return null;
      const candles = candlesByTicker.get(card.ticker) ?? [];
      const legacyCandidate = applyStockSignalPolicy({ memberId: request.memberId, card, universeEntry: entry, candles, selected, timeframe: primaryTimeframe });
      const quantCandidate = applyScannerQuantHardening({
        card: legacyCandidate,
        timeframe: primaryTimeframe,
        candles,
        contextCandles: contextByTicker.get(card.ticker) ?? [],
        contextTimeframe,
        strategyMode,
        allowShort: false,
        sessionAware: true,
      });
      const marketCandidate = applyScannerMarketProfile({
        card: quantCandidate,
        profile: request.market === 'KR' ? 'KR_STOCK' : 'US_STOCK',
        candles,
        strategyMode,
      });
      // 수급 보정: KR은 기관·외국인 순매매, US는 상승/하락봉 거래량 쏠림(무료 공개 데이터 한계).
      const nowMs = Date.now();
      const flowCandidate = request.market === 'KR'
        ? applyKrFlowOverlay({ card: marketCandidate, snapshot: krFlowSnapshots?.get(card.ticker), nowMs })
        : applyUsVolumeFlowOverlay({ card: marketCandidate, candles, nowMs });
      const stalenessApplied = applyUniverseStaleness(flowCandidate, universe.stale);
      return applyNoiseFilterToCard({
        card: stalenessApplied,
        lane: request.market,
        timeframe: primaryTimeframe,
        candles,
        contextCandles: contextByTicker.get(card.ticker) ?? candles,
        nowMs: Date.now(),
        learnedFilter: learnedNoiseFilter,
      });
    }).filter((card): card is ScannerSignalCard => card != null)
      // 리스크 데이터를 제공하지 않는 시장(US 등)은 riskScore 가 null 로 온다.
      // 그 경우를 "위험 초과"로 간주해 버리면 최대 리스크 필터가 US 후보를 전부 지웠다.
      // 값이 확인된 경우에만 상한을 적용하고, 미확인은 카드에 그대로 남긴다.
      .filter((card) => request.filters.maximumRiskScore == null
        || card.riskScore == null
        || card.riskScore <= request.filters.maximumRiskScore);

    // 주식 추천 방향은 LONG 뿐이다(withScannerCanonicalActions 와 동일 규칙).
    // NEUTRAL/SHORT 를 랭킹에 넣으면 top10 자리를 차지한 뒤 응답 단계에서 빠져
    // 후보 수·순번이 실제 표시 카드와 어긋난다.
    const rankableCandidates = broadCandidates.filter((card) => card.direction === 'LONG');
    // 그림자 결산 라벨 기반 품질점수 구간 보정(국내·미국 공통, 10분 캐시).
    const shadowCalibration = await loadScannerShadowRankingCalibration().catch(() => null);
    const qualityScoreAdjustments = shadowCalibration?.lanes[request.market === 'KR' ? 'KR' : 'US']?.bands;
    const ranking = rankScannerCandidates({
      cards: rankableCandidates,
      market: request.market,
      strategy: strategyMode,
      backtests: request.backtests,
      softMinimumScore: request.filters.minimumScore,
      limit: 10,
      qualityScoreAdjustments,
      // StockSignalScanRequest 에 timeframe 필드가 없어 request.timeframe 은 항상 undefined 였다
      // (KR/US 시간봉×방향 컨텍스트 보정이 조용히 빠지던 원인). 실제 스캔 시간봉을 넘긴다.
      timeframe: primaryTimeframe,
      shadowContextAdjustments: shadowCalibration?.contextAdjustments,
    });
    const rankedCards = ranking.cards.map((card) => card.signalGrade === 'B'
      ? { ...card, strongSignalEligible: false, signalState: 'CANDIDATE' as const }
      : card);
    const lifecycle = applyScannerSignalLifecycle(request.memberId, rankedCards);
    const intelligenceBudgetMs = stockScannerIntelligenceBudgetMs(Date.now() - startedAt, scanBudgetMs);
    const intelligenceCards = finalizeScannerCandidateOrder(await enrichStockScannerCardsWithNewsDisclosureIntelligence(lifecycle.cards, {
      market: request.market,
      enabled: !publicCoreOnly,
      ...(publicCoreOnly ? { disabledReason: 'PUBLIC_CORE_RECURSION_GUARD' } : {}),
      maxCandidates: 2,
      budgetMs: intelligenceBudgetMs,
      signal: request.signal,
    }));
    const visibleTradeReviewCount = intelligenceCards.filter((card) => card.direction === 'LONG').length;
    const discovery = buildScannerDiscoveryView(broadCandidates, {
      tradeReviewCount: visibleTradeReviewCount,
      limit: 100,
    });
    const partial = raw.partial || universe.partial;
    const timedOut = raw.timedOut;
    // 데이터 품질 게이트가 차단한 종목(예: 공개 거래소 피드의 저유동성 시간봉 공백)은
    // 이미 랭킹 hard filter 와 discovery 에서 제외되어 응답 카드로 게시되지 않는다.
    // 응답 dataState 는 실제 게시되는 카드 기준으로 판정하고, 차단 종목은 분석 데이터
    // 부족으로 집계해 근거를 남긴다. 안전 규칙(strongSignalAllowed=false)은 그대로다.
    const qualityExcludedCount = broadCandidates.filter((card) => card.dataQuality?.state === 'DATA_UNTRUSTED').length;
    const insufficientDataCount = raw.insufficientDataCount + qualityExcludedCount;
    const hasUntrusted = intelligenceCards.some((card) => card.dataQuality?.state === 'DATA_UNTRUSTED');
    const dataState = universe.stale ? 'stale' as const : hasUntrusted ? 'untrusted' as const : partial ? 'partial' as const : 'complete' as const;
    const completedCount = raw.completedCount;
    const actionableCount = ranking.diagnostics.sGradeCount + ranking.diagnostics.aGradeCount;
    // partial 은 맥락 데이터 부재만으로도 true 가 된다. "확인하지 못해" 문구는 실제로
    // 조회 실패·데이터 부족으로 종목이 빠졌을 때만 쓴다(정상 10/10 인데 누락처럼 보이던 문제).
    const incomplete = raw.providerErrorCount + universe.providerErrorCount > 0
      || raw.timeoutCount > 0
      || insufficientDataCount > 0
      || completedCount < universe.entries.length;
    const staleOnly = !universe.stale && !incomplete && raw.staleCount > 0;
    const baseMessage = universe.stale
      ? `종목 마스터 최신 목록 대신 ${universe.source} 목록으로 ${completedCount}/${universe.entries.length}종목을 분석했습니다.`
      : staleOnly
        ? `마지막 완료봉 기준으로 ${completedCount}/${universe.entries.length}종목을 분석했습니다.`
      : incomplete && partial
        ? `일부 종목은 시장데이터를 확인하지 못해 ${completedCount}/${universe.entries.length}종목 중 확인 가능한 후보만 표시합니다.`
        : raw.dataSuccessCount - qualityExcludedCount <= 0 && insufficientDataCount > 0
          ? `현재 묶음에서 공급자 응답은 받았지만 ${insufficientDataCount}종목의 분석 데이터가 부족합니다.`
          : intelligenceCards.length === 0
            ? `현재 묶음 ${completedCount}종목에서 Hard Risk Filter를 통과한 후보가 없습니다.`
            : actionableCount === 0
              ? `현재 진입 가능한 강한 신호 없음 · 관찰 후보 ${ranking.diagnostics.bGradeCount}개`
              : `S/A 진입 검토 ${actionableCount}개 · B 관찰 ${ranking.diagnostics.bGradeCount}개`;
    const message = `${baseMessage} · 검색 후보 ${discovery.candidateCount}개 · 매매 검토 ${visibleTradeReviewCount}개`;

    const response: ScannerResponse = {
      ok: true,
      requestId: randomUUID(),
      assetClass: 'stock',
      market: request.market,
      timeframe: primaryTimeframe,
      cards: intelligenceCards,
      discovery,
      alerts: lifecycle.alerts
        .filter((alert) => scannerCardAlertEligible({
          strongSignalEligible: true,
          signalGrade: alert.signalGrade,
          signalQuality: alert.signalQualityPass === false ? { pass: false } : undefined,
        }))
        .map((alert) => {
          const card = lifecycle.cards.find((item) => item.signalId === alert.signalId);
          return card
            ? { ...alert, signalGrade: card.signalGrade, signalQualityPass: card.signalQuality ? card.signalQuality.pass : undefined }
            : alert;
        }),
      failures: raw.failures ?? [],
      execution: {
        requestedCount: universe.entries.length,
        startedCount: raw.scanned,
        completedCount,
        providerAcceptedCount: raw.providerAcceptedCount,
        dataSuccessCount: raw.dataSuccessCount,
        insufficientDataCount,
        filteredByStrategyCount: raw.filteredByStrategyCount,
        staleCount: raw.staleCount,
        excludedCount: Math.max(0, completedCount - lifecycle.cards.length),
        providerErrorCount: raw.providerErrorCount + universe.providerErrorCount,
        timeoutCount: raw.timeoutCount,
        partial,
        timedOut,
        cancelled: request.signal?.aborted === true,
        duplicate: false,
        elapsedMs: Math.max(raw.elapsedMs, Date.now() - startedAt),
        deadlineMs: raw.deadlineMs,
        itemTimeoutMs: raw.itemTimeoutMs,
        maxConcurrency: raw.maxConcurrency,
        hardFilterPassCount: ranking.diagnostics.hardFilterPassCount,
        hardFilterRejectedCount: ranking.diagnostics.hardFilterRejectedCount,
        softCandidateCount: ranking.diagnostics.softCandidateCount,
        finalDisplayedCount: ranking.diagnostics.finalDisplayedCount,
        sGradeCount: ranking.diagnostics.sGradeCount,
        aGradeCount: ranking.diagnostics.aGradeCount,
        bGradeCount: ranking.diagnostics.bGradeCount,
        backtestMissingCount: ranking.diagnostics.backtestMissingCount,
      },
      universe: {
        rosterId: universe.rosterId,
        totalCount: universe.totalCount,
        cursor: universe.cursor,
        nextCursor: universe.nextCursor,
        source: universe.source,
        partial: universe.partial,
        stale: universe.stale,
        listingStatusCoverage: 'listed-or-unknown',
      },
      dataState,
      message,
      generatedAt: new Date().toISOString(),
      orderSubmitted: false,
      exchangeRequestSent: false,
    };
    return Object.assign(response, { providerHealth: providerHealth.snapshot() });
  },
};
