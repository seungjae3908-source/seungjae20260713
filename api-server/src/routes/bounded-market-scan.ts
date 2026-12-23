import { randomUUID } from 'node:crypto';
import { Router, type IRouter, type NextFunction, type Response } from 'express';
import { productPaperSourceRegistry } from '../services/product-paper-source-registry.service';
import {
  requireAuthenticated,
  requireCapability,
  type AuthenticatedRequest,
} from '../middleware/auth';
import {
  ScannerRequestGuardError,
  scannerRequestGuard,
  type ScannerRequestGuard,
} from '../services/scanner-request-guard.service';
import {
  StockSignalScannerService,
  type StockSignalScanRequest,
} from '../services/stock-signal-scanner.service';
import {
  SCAN_EXECUTION_LIMITS,
  ScanProviderUnavailableError,
  ScanRequestAbortedError,
} from '../services/bounded-scanner.service';
import {
  scannerStrategyForTimeframe,
  scannerStrategyTimeframeAllowed,
  type ScannerStrategyMode,
} from '../services/scanner-quant-strategy.service';
import {
  canReadScannerGrade,
  filterScannerResponseForTier,
  parseScannerGradeQuery,
} from '../services/scanner-access-control.service';
import { withScannerCanonicalActions } from '../services/scanner-market-action.service';
import { finalizeScannerCandidateOrder } from '../services/scanner-candidate-ranking.service';
import { deliverScannerTelegramAlerts, deliverScannerCalcTelegramAlerts } from '../services/scanner-telegram-delivery.service';
import { deliverScannerTelegramFollowups } from '../services/telegram-signal-followup.service';
import {
  createScannerProviderHealth,
  type ScannerProviderHealth,
  type ScannerProviderHealthState,
} from '../services/scanner-provider-health.contract';
import { withScannerOutcome } from '../services/scanner-signal.types';
import { ScannerAiReviewError, scannerAiEvidenceReviewer, type ScannerAiEvidenceReviewer } from '../services/scanner-ai-evidence-review.service';

export const STOCK_SCANNER_ROUTE_DEADLINE_MS = 10_000;

const PROVIDER_HEALTH_STATES = new Set<ScannerProviderHealthState>([
  'READY',
  'SEARCH_EMPTY',
  'PROVIDER_FAILURE',
  'DATA_STALE',
  'RATE_LIMIT',
  'TIMEOUT',
]);

export type StockScannerRunner = {
  scan(request: StockSignalScanRequest): ReturnType<typeof StockSignalScannerService.scan>;
};

export interface BoundedMarketScanRouteDependencies {
  scanner?: StockScannerRunner;
  guard?: ScannerRequestGuard;
  deadlineMs?: number;
  aiReviewer?: ScannerAiEvidenceReviewer;
}

class ScanRouteDeadlineError extends Error {
  constructor() {
    super('SCAN_ROUTE_DEADLINE');
    this.name = 'ScanRouteDeadlineError';
  }
}

function requireScannerSession(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  if (!req.member && !req.header('authorization')) {
    return res.status(401).json({ error: 'LOGIN_REQUIRED' });
  }
  return requireAuthenticated(req, res, next);
}

function finite(value: unknown, minimum: number, maximum: number): number | undefined {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.min(maximum, Math.max(minimum, parsed)) : undefined;
}

function marketValue(value: unknown): 'KR' | 'US' | null {
  const normalized = String(value ?? 'KR').toUpperCase();
  return normalized === 'KR' || normalized === 'US' ? normalized : null;
}

function strategyValue(value: unknown, timeframe: string): ScannerStrategyMode | null {
  const raw = String(value ?? '').trim().toLowerCase();
  const strategy = raw === ''
    ? scannerStrategyForTimeframe(timeframe)
    : raw === 'scalping' || raw === 'swing' || raw === 'position'
      ? raw
      : null;
  if (!strategy || !scannerStrategyTimeframeAllowed(strategy, timeframe)) return null;
  return strategy;
}

function requestKey(req: AuthenticatedRequest): string {
  const entries = Object.entries(req.query)
    .filter(([key]) => key !== '_ts')
    .map(([key, value]) => [key, Array.isArray(value) ? value.map(String).sort().join(',') : String(value ?? '')] as const)
    .sort(([left], [right]) => left.localeCompare(right));
  return entries.map(([key, value]) => `${key}=${value}`).join('&');
}

function providerHealthFrom(value: unknown): ScannerProviderHealth[] {
  const rows = (value as { providerHealth?: unknown } | null)?.providerHealth;
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((row) => {
    if (!row || typeof row !== 'object') return [];
    const candidate = row as Partial<ScannerProviderHealth>;
    const provider = String(candidate.provider ?? '').trim().slice(0, 80);
    const state = String(candidate.state ?? '') as ScannerProviderHealthState;
    if (!provider || !PROVIDER_HEALTH_STATES.has(state)) return [];
    return [createScannerProviderHealth({
      provider,
      state,
      latencyMs: typeof candidate.latencyMs === 'number' && Number.isFinite(candidate.latencyMs)
        ? Math.max(0, Math.round(candidate.latencyMs))
        : null,
      retryCount: typeof candidate.retryCount === 'number' && Number.isFinite(candidate.retryCount)
        ? Math.max(0, Math.round(candidate.retryCount))
        : 0,
      timeout: candidate.timeout === true,
      lastSuccessfulFetch: typeof candidate.lastSuccessfulFetch === 'string'
        ? candidate.lastSuccessfulFetch.slice(0, 80)
        : null,
      freshness: candidate.freshness === 'FRESH' || candidate.freshness === 'STALE'
        ? candidate.freshness
        : 'UNKNOWN',
      failureReason: typeof candidate.failureReason === 'string'
        ? candidate.failureReason.slice(0, 240)
        : null,
    })];
  });
}

function responseError(res: Response, error: unknown) {
  if (error instanceof ScannerRequestGuardError) {
    res.setHeader('Retry-After', String(error.retryAfterSeconds));
    return res.status(error.status).json({
      ok: false,
      error: error.code,
      retryAfterSeconds: error.retryAfterSeconds,
      cards: [],
      alerts: [],
      orderSubmitted: false,
      exchangeRequestSent: false,
    });
  }
  const code = error instanceof Error ? error.message.split(':')[0] : 'SCAN_FAILED';
  const status = code === 'SCAN_TIMEFRAME_UNSUPPORTED' ? 400 : 500;
  return res.status(status).json({
    ok: false,
    error: code,
    cards: [],
    alerts: [],
    orderSubmitted: false,
    exchangeRequestSent: false,
  });
}

function providerUnavailableResponse(input: {
  market: 'KR' | 'US';
  timeframe: string;
  cursor: number;
  deadlineMs: number;
  elapsedMs: number;
  error: ScanProviderUnavailableError;
}) {
  const providerHealth = providerHealthFrom(input.error);
  const timeoutCount = providerHealth.filter((provider) => provider.timeout || provider.state === 'TIMEOUT').length;
  const providerErrorCount = providerHealth.filter((provider) =>
    provider.state !== 'READY' && provider.state !== 'SEARCH_EMPTY').length;
  const fallback = routeDeadlineResponse(input);
  return {
    ...fallback,
    failures: [{
      symbol: '*',
      reason: 'provider_error' as const,
      message: 'Scanner providers did not return enough verified market data.',
    }],
    providerHealth: providerHealth.length > 0
      ? providerHealth
      : [createScannerProviderHealth({
        provider: 'scanner-provider',
        state: 'PROVIDER_FAILURE',
        freshness: 'UNKNOWN',
        failureReason: 'SCAN_PROVIDER_ERROR',
      })],
    execution: {
      ...fallback.execution,
      providerErrorCount: Math.max(1, providerErrorCount),
      timeoutCount,
      timedOut: timeoutCount > 0,
      elapsedMs: Math.max(0, Math.min(input.deadlineMs, input.elapsedMs)),
    },
    dataState: 'unavailable' as const,
    message: '조건검색 데이터 공급자가 불안정해 검증되지 않은 후보는 표시하지 않습니다. 잠시 후 다시 시도해 주세요.',
  };
}

function routeDeadlineResponse(input: {
  market: 'KR' | 'US';
  timeframe: string;
  cursor: number;
  deadlineMs: number;
}) {
  return {
    ok: true as const,
    requestId: randomUUID(),
    assetClass: 'stock' as const,
    market: input.market,
    timeframe: input.timeframe,
    cards: [],
    alerts: [],
    failures: [{
      symbol: '*',
      reason: 'timeout' as const,
      message: 'Scanner response deadline reached before a verified result was available.',
    }],
    providerHealth: [createScannerProviderHealth({
      provider: 'scanner-route',
      state: 'TIMEOUT',
      latencyMs: input.deadlineMs,
      timeout: true,
      freshness: 'UNKNOWN',
      failureReason: 'SCAN_ROUTE_DEADLINE',
    })],
    execution: {
      requestedCount: 0,
      startedCount: 0,
      completedCount: 0,
      excludedCount: 0,
      providerErrorCount: 0,
      timeoutCount: 1,
      partial: true,
      timedOut: true,
      cancelled: false,
      duplicate: false,
      elapsedMs: input.deadlineMs,
      deadlineMs: input.deadlineMs,
      itemTimeoutMs: SCAN_EXECUTION_LIMITS.itemTimeoutMs,
      maxConcurrency: SCAN_EXECUTION_LIMITS.concurrency,
    },
    universe: {
      totalCount: 0,
      cursor: input.cursor,
      nextCursor: null,
      source: 'unavailable',
      partial: true,
      stale: true,
      listingStatusCoverage: 'listed-or-unknown' as const,
    },
    dataState: 'unavailable' as const,
    message: '스캐너 응답 한도에 도달해 검증되지 않은 결과는 표시하지 않습니다. 다시 시도해 주세요.',
    generatedAt: new Date().toISOString(),
    orderSubmitted: false as const,
    exchangeRequestSent: false as const,
  };
}

export function createBoundedMarketScanRouter(
  dependencies: BoundedMarketScanRouteDependencies = {},
): IRouter {
  const router: IRouter = Router();
  const scanner = dependencies.scanner ?? StockSignalScannerService;
  const guard = dependencies.guard ?? scannerRequestGuard;
  const aiReviewer = dependencies.aiReviewer ?? scannerAiEvidenceReviewer;
  const routeDeadlineMs = dependencies.deadlineMs ?? STOCK_SCANNER_ROUTE_DEADLINE_MS;
  if (!Number.isFinite(routeDeadlineMs) || routeDeadlineMs <= 0) {
    throw new Error(`invalid stock scanner route deadline: ${routeDeadlineMs}`);
  }
  // 같은 사용자가 같은 조건으로 잠시 안에 다시 조회하면 제공자·캔들 조회를 반복하지 않는다.
  // 완료된 비부분 결과만 짧게 보관한다(부분/타임아웃/중단 응답은 캐시하지 않음).
  const scanResultCache = new Map<string, { expiresAt: number; result: Awaited<ReturnType<StockScannerRunner['scan']>> }>();
  const SCAN_RESULT_CACHE_TTL_MS = 20_000;
  const SCAN_RESULT_CACHE_MAX_ENTRIES = 200;

  router.use(requireScannerSession);
  router.use(requireCapability('canAccessBasicInfo'));

  router.post('/ai-review', async (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || Object.keys(body).some(key => key !== 'signalId' && key !== 'evidenceKey')
      || typeof body.signalId !== 'string' || !body.signalId || body.signalId.length > 240
      || typeof body.evidenceKey !== 'string' || !/^[a-f0-9]{64}$/.test(body.evidenceKey)) {
      return res.status(400).json({ ok: false, error: 'AI_REVIEW_REFERENCE_INVALID' });
    }
    const controller = new AbortController();
    const abort = () => controller.abort(new Error('AI_REVIEW_ABORTED'));
    req.once('aborted', abort); res.once('close', abort);
    const timer = setTimeout(abort, 7000);
    let lease: ReturnType<ScannerRequestGuard['acquire']> | undefined;
    try {
      lease = guard.acquire(req.member!.id, `ai-review:${body.signalId}:${body.evidenceKey}`);
      const result = await aiReviewer.review(req.member!.id, body.signalId, body.evidenceKey, controller.signal,
        grade => grade == null || canReadScannerGrade(req.membershipLevel ?? 'pending', grade));
      if (!controller.signal.aborted && !res.writableEnded) return res.json({ ok: true, ...result });
      if (!res.writableEnded && !res.destroyed) return res.status(504).json({ ok: false, error: 'AI_REVIEW_DEADLINE' });
    } catch (error) {
      if (res.writableEnded || res.destroyed) return;
      if (error instanceof ScannerAiReviewError) return res.status(error.status).json({ ok: false, error: error.code });
      if (error instanceof ScannerRequestGuardError) return responseError(res, error);
      return res.status(controller.signal.aborted ? 504 : 502).json({ ok: false, error: 'AI_REVIEW_UNAVAILABLE' });
    } finally {
      clearTimeout(timer); lease?.release(); req.removeListener('aborted', abort); res.removeListener('close', abort);
    }
  });

  router.get('/', async (req: AuthenticatedRequest, res) => {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    const market = marketValue(req.query.market);
    if (!market) return res.status(400).json({ error: 'SCAN_MARKET_UNSUPPORTED' });
    const timeframe = String(req.query.timeframe ?? '1D') === '1H' ? '60m' : String(req.query.timeframe ?? '1D');
    const strategyMode = strategyValue(req.query.strategy, timeframe);
    if (!strategyMode) {
      return res.status(400).json({
        ok: false,
        error: 'SCAN_STRATEGY_TIMEFRAME_MISMATCH',
        timeframe,
        strategy: String(req.query.strategy ?? ''),
      });
    }
    const requestedGrade = parseScannerGradeQuery(req.query.grade);
    if (requestedGrade === null) {
      return res.status(400).json({ ok: false, error: 'SCANNER_GRADE_UNSUPPORTED' });
    }
    const membershipLevel = req.membershipLevel ?? 'pending';
    if (requestedGrade && !canReadScannerGrade(membershipLevel, requestedGrade)) {
      return res.status(403).json({ ok: false, error: 'SCANNER_GRADE_FORBIDDEN' });
    }
    const indicators = String(req.query.indicators ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean)
      .slice(0, 40);
    const controller = new AbortController();
    const abort = () => {
      if (!controller.signal.aborted) controller.abort(new ScanRequestAbortedError());
    };
    req.once('aborted', abort);
    res.once('close', abort);
    let lease: ReturnType<ScannerRequestGuard['acquire']> | null = null;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    let routeDeadlineExceeded = false;
    const cursor = finite(req.query.cursor, 0, 1_000_000) ?? 0;
    const batchSize = finite(req.query.batchSize, 10, 200) ?? 120;
    const filters = {
      volumeThreshold: finite(req.query.volumeThreshold, 1, 1_000),
      tradingValueThreshold: finite(req.query.tradingValueThreshold, 1, 1_000),
      marketCapThreshold: finite(req.query.marketCapThreshold, 1, Number.MAX_SAFE_INTEGER),
      minimumScore: finite(req.query.minimumScore, 0, 100),
      maximumRiskScore: finite(req.query.maximumRiskScore, 0, 100),
      volumeLookbackDays: finite(req.query.volumeLookbackDays, 1, 60),
      tradingValueLookbackDays: finite(req.query.tradingValueLookbackDays, 1, 60),
      timeframe,
    };
    const scanCacheKey = JSON.stringify([
      req.member!.id, market, timeframe, strategyMode, cursor, batchSize, indicators, filters,
    ]);
    const scanStartedAt = Date.now();

    try {
      lease = guard.acquire(req.member!.id, requestKey(req));
      const cachedScan = scanResultCache.get(scanCacheKey);
      let result: Awaited<ReturnType<StockScannerRunner['scan']>>;
      let cacheHit = false;
      if (cachedScan && cachedScan.expiresAt > scanStartedAt) {
        result = cachedScan.result;
        cacheHit = true;
      } else {
        if (cachedScan) scanResultCache.delete(scanCacheKey);
        const scanPromise = scanner.scan({
          memberId: req.member!.id,
          market,
          indicators,
          strategyMode,
          filters,
          cursor,
          batchSize,
          signal: controller.signal,
        });
        const routeDeadline = new Promise<never>((_resolve, reject) => {
          deadlineTimer = setTimeout(() => {
            routeDeadlineExceeded = true;
            abort();
            reject(new ScanRouteDeadlineError());
          }, routeDeadlineMs);
        });
        result = await Promise.race([scanPromise, routeDeadline]);
        if (!result.execution?.partial && !result.execution?.timedOut && !controller.signal.aborted) {
          if (scanResultCache.size >= SCAN_RESULT_CACHE_MAX_ENTRIES) {
            const oldestKey = scanResultCache.keys().next().value;
            if (oldestKey !== undefined) scanResultCache.delete(oldestKey);
          }
          scanResultCache.set(scanCacheKey, { expiresAt: Date.now() + SCAN_RESULT_CACHE_TTL_MS, result });
        }
      }
      if (controller.signal.aborted || res.writableEnded) return;
      res.setHeader('X-Scanner-Cache', cacheHit ? 'HIT' : 'MISS');
      const canonicalResult = withScannerCanonicalActions(result);
      const tierFiltered = filterScannerResponseForTier(canonicalResult, membershipLevel, requestedGrade ?? undefined);
      // 방향/등급 필터로 카드가 빠진 뒤에는 순번이 1·2·5 처럼 비므로 최종 노출 순서대로 다시 매긴다.
      const visibleResult = aiReviewer.capture(req.member!.id,
        withScannerOutcome({ ...tierFiltered, cards: finalizeScannerCandidateOrder(tierFiltered.cards) }));
      productPaperSourceRegistry.captureScanner(req.member!.id, visibleResult, String(process.env.DEPLOY_SHA ?? '').trim().toLowerCase());
      if (!cacheHit) {
        void deliverScannerTelegramAlerts(
          visibleResult.alerts,
          undefined,
          undefined,
          { timeframe, generatedAt: visibleResult.generatedAt, memberId: req.member!.id },
        );
        void deliverScannerCalcTelegramAlerts(visibleResult.cards, { timeframe, generatedAt: visibleResult.generatedAt, memberId: req.member!.id });
        void deliverScannerTelegramFollowups(visibleResult.cards);
      }
      res.setHeader('X-Scanner-Request-Id', result.requestId);
      return res.json({
        ...visibleResult,
        providerHealth: providerHealthFrom(result),
        strategy: strategyMode,
        partial: result.execution.partial,
        elapsedMs: result.execution.elapsedMs,
      });
    } catch (error) {
      // The route deadline owns the response once its timer fires. Aborting the
      // scanner work can reject scanPromise before the deadline promise wins the
      // Promise.race, so key the fallback on the timer state rather than the
      // specific rejection type. Client disconnects never set this flag.
      if (routeDeadlineExceeded && !res.writableEnded) {
        const fallback = withScannerOutcome(routeDeadlineResponse({ market, timeframe, cursor, deadlineMs: routeDeadlineMs }));
        res.setHeader('X-Scanner-Request-Id', fallback.requestId);
        return res.json({ ...fallback, strategy: strategyMode, partial: true, elapsedMs: routeDeadlineMs });
      }
      if (error instanceof ScanProviderUnavailableError && !res.writableEnded) {
        const fallback = withScannerOutcome(providerUnavailableResponse({
          market,
          timeframe,
          cursor,
          deadlineMs: routeDeadlineMs,
          elapsedMs: Date.now() - scanStartedAt,
          error,
        }));
        res.setHeader('X-Scanner-Request-Id', fallback.requestId);
        return res.json({
          ...fallback,
          strategy: strategyMode,
          partial: true,
          elapsedMs: fallback.execution.elapsedMs,
        });
      }
      if (controller.signal.aborted || error instanceof ScanRequestAbortedError || res.writableEnded) return;
      return responseError(res, error);
    } finally {
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      lease?.release();
      req.removeListener('aborted', abort);
      res.removeListener('close', abort);
    }
  });

  return router;
}

export default createBoundedMarketScanRouter();
