import { Router, type IRouter, type NextFunction, type Response } from 'express';
import { productPaperSourceRegistry } from '../services/product-paper-source-registry.service';
import {
  requireAuthenticated,
  requireCapability,
  type AuthenticatedRequest,
} from '../middleware/auth';
import {
  CryptoScannerProviderError,
  CryptoSignalScannerService,
  type CryptoSignalScanRequest,
} from '../services/crypto-signal-scanner.service';
import {
  CryptoPricePrecisionService,
  type CryptoPricePrecisionService as CryptoPricePrecisionServiceContract,
} from '../services/scanner-crypto-price-precision.service';
import { finalizeScannerCandidateOrder, rankScannerCandidates } from '../services/scanner-candidate-ranking.service';
import { readWebGridSignalSearchCalibration } from '../services/futures-web-grid-signal-search-learning.service';
import { loadScannerShadowRankingCalibration } from '../services/scanner-shadow-ranking-calibration.service';
import {
  marketIntelligenceNotAvailable,
  scannerMarket,
} from '../services/market-intelligence-client.service';
import type { ScannerMarketIntelligenceCard } from '../services/scanner-market-intelligence.service';
import type { ScannerSignalCard } from '../services/scanner-signal.types';
import { buildScannerDiscoveryView } from '../services/scanner-discovery-view.service';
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
import { deliverScannerTelegramAlerts, deliverScannerCalcTelegramAlerts } from '../services/scanner-telegram-delivery.service';
import { deliverScannerTelegramFollowups } from '../services/telegram-signal-followup.service';
import {
  ScannerRequestGuardError,
  scannerRequestGuard,
  type ScannerRequestGuard,
} from '../services/scanner-request-guard.service';
import {
  CryptoWilliamsAtrScannerOverlayService,
  type CryptoWilliamsOverlayRunner,
} from '../services/crypto-williams-atr-scanner-overlay.service';
import { withScannerOutcome } from '../services/scanner-signal.types';
import {
  enrichScannerCardsWithMarketIntelligence,
  type ScannerMarketIntelligenceRunner,
} from '../services/scanner-market-intelligence.service';
import { enrichCryptoScannerCardsWithPublicEventContext } from '../services/scanner-crypto-public-event-intelligence.service';
import { scannerAiEvidenceReviewer, type ScannerAiEvidenceReviewer } from '../services/scanner-ai-evidence-review.service';

export type CryptoScannerRunner = {
  scan(request: CryptoSignalScanRequest): ReturnType<typeof CryptoSignalScannerService.scan>;
};

type CryptoRouteCondition = CryptoSignalScanRequest['condition'] | 'williams';

export interface CryptoSignalScanRouteDependencies {
  scanner?: CryptoScannerRunner;
  guard?: ScannerRequestGuard;
  precision?: CryptoPricePrecisionServiceContract;
  williamsOverlay?: CryptoWilliamsOverlayRunner;
  marketIntelligence?: ScannerMarketIntelligenceRunner;
  aiReviewer?: ScannerAiEvidenceReviewer;
}

function requireScannerSession(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  if (!req.member && !req.header('authorization')) return res.status(401).json({ error: 'LOGIN_REQUIRED' });
  return requireAuthenticated(req, res, next);
}

function number(value: unknown, minimum: number, maximum: number): number | undefined {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.min(maximum, Math.max(minimum, parsed)) : undefined;
}

function requestKey(req: AuthenticatedRequest, market: 'spot' | 'futures'): string {
  const query = Object.entries(req.query)
    .filter(([key]) => key !== '_ts')
    .map(([key, value]) => `${key}=${String(value ?? '')}`)
    .sort()
    .join('&');
  return `${market}:${query}`;
}

function timeframe(value: unknown): CryptoSignalScanRequest['timeframe'] | null {
  const normalized = String(value ?? '5m') === '1H' ? '60m' : String(value ?? '5m');
  return ['1m', '3m', '5m', '15m', '60m', '4H', '1D'].includes(normalized)
    ? normalized as CryptoSignalScanRequest['timeframe']
    : null;
}

function strategy(value: unknown, selectedTimeframe: CryptoSignalScanRequest['timeframe']): ScannerStrategyMode | null {
  const normalized = String(value ?? '').trim().toLowerCase();
  const selected = normalized === ''
    ? scannerStrategyForTimeframe(selectedTimeframe)
    : normalized === 'scalping' || normalized === 'swing' || normalized === 'position'
      ? normalized
      : null;
  return selected && scannerStrategyTimeframeAllowed(selected, selectedTimeframe) ? selected : null;
}

function condition(value: unknown): CryptoRouteCondition {
  const normalized = String(value ?? 'trend');
  return ['trend', 'volume', 'breakout', 'pullback', 'williams'].includes(normalized)
    ? normalized as CryptoRouteCondition
    : 'trend';
}

function routeError(res: Response, error: unknown) {
  if (error instanceof ScannerRequestGuardError) {
    res.setHeader('Retry-After', String(error.retryAfterSeconds));
    return res.status(error.status).json({
      ok: false, error: error.code, retryAfterSeconds: error.retryAfterSeconds,
      cards: [], alerts: [], failures: [], orderSubmitted: false, exchangeRequestSent: false,
    });
  }
  if (error instanceof CryptoScannerProviderError) {
    return res.status(502).json({
      ok: false, error: error.code, cards: [], alerts: [],
      failures: [{ symbol: '*', reason: 'provider_error', message: error.message }],
      dataState: 'unavailable', outcome: 'PROVIDER_FAILURE', orderSubmitted: false, exchangeRequestSent: false,
    });
  }
  return res.status(500).json({
    ok: false,
    error: error instanceof Error ? error.message.split(':')[0] : 'CRYPTO_SCAN_FAILED',
    cards: [], alerts: [], failures: [], orderSubmitted: false, exchangeRequestSent: false,
  });
}

// 인증 이후 라우트 처리 전체(스캔 + 정밀도 + 랭킹 + 후처리) 예산.
// 스캔 데드라인(10초)만 지키면 시장정보·공개이벤트 후처리가 추가로 최대 7~8초 붙어
// 12초를 넘기고 화면이 로딩 중 멈춘 것처럼 보였다(실측 13~18초).
export const CRYPTO_SCANNER_ROUTE_BUDGET_MS = 10_500;

function unavailableIntelligenceCards<T extends ScannerSignalCard>(
  cards: T[],
  reason: string,
): ScannerMarketIntelligenceCard[] {
  return cards.map((card) => {
    const summary = marketIntelligenceNotAvailable(scannerMarket(card), card.symbol, reason);
    return {
      ...card,
      marketIntelligence: {
        ...summary,
        directionalAdjustment: 0,
        baseScore: card.score,
        adjustedScore: card.score,
      },
    };
  });
}

async function withPostBudget<T>(promise: Promise<T>, budgetMs: number, fallback: () => T): Promise<T> {
  if (budgetMs <= 0) return fallback();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback()), budgetMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createCryptoSignalScanRouter(dependencies: CryptoSignalScanRouteDependencies = {}): IRouter {
  const router: IRouter = Router();
  const scanner = dependencies.scanner ?? CryptoSignalScannerService;
  const guard = dependencies.guard ?? scannerRequestGuard;
  const precision = dependencies.precision ?? CryptoPricePrecisionService;
  const williamsOverlay = dependencies.williamsOverlay ?? CryptoWilliamsAtrScannerOverlayService;
  router.use(requireScannerSession);

  const handler = (market: 'spot' | 'futures') => async (req: AuthenticatedRequest, res: Response) => {
    const selectedTimeframe = timeframe(req.query.timeframe);
    if (!selectedTimeframe) return res.status(400).json({ error: 'CRYPTO_SCAN_TIMEFRAME_UNSUPPORTED' });
    const strategyMode = strategy(req.query.strategy, selectedTimeframe);
    if (!strategyMode) {
      return res.status(400).json({
        ok: false, error: 'CRYPTO_SCAN_STRATEGY_TIMEFRAME_MISMATCH',
        timeframe: selectedTimeframe, strategy: String(req.query.strategy ?? ''),
      });
    }
    const selectedCondition = condition(req.query.condition);
    const requestedGrade = parseScannerGradeQuery(req.query.grade);
    if (requestedGrade === null) return res.status(400).json({ ok: false, error: 'SCANNER_GRADE_UNSUPPORTED' });
    const membershipLevel = req.membershipLevel ?? 'pending';
    if (requestedGrade && !canReadScannerGrade(membershipLevel, requestedGrade)) {
      return res.status(403).json({ ok: false, error: 'SCANNER_GRADE_FORBIDDEN' });
    }
    const controller = new AbortController();
    const abort = () => {
      if (!controller.signal.aborted) controller.abort(new Error('CRYPTO_SCAN_ABORTED'));
    };
    req.once('aborted', abort);
    res.once('close', abort);
    let lease: ReturnType<ScannerRequestGuard['acquire']> | null = null;
    const routeStartedAt = Date.now();
    let stage = 'guard';
    let finished = false;
    // 라우트가 예산을 넘겨 멈춘 것처럼 보일 때 어느 단계에 머물렀는지 로그로 남긴다.
    const watchdog = setTimeout(() => {
      if (finished) return;
      console.log('[crypto-scan] exceed', JSON.stringify({
        market, timeframe: selectedTimeframe, stage, elapsedMs: Date.now() - routeStartedAt,
      }));
    }, 13_000);
    watchdog.unref?.();
    try {
      lease = guard.acquire(req.member!.id, requestKey(req, market));
      const softMinimumScore = number(req.query.minimumScore, 0, 100);
      stage = 'scan';
      const scanned = await scanner.scan({
        memberId: req.member!.id,
        market,
        strategyMode,
        timeframe: selectedTimeframe,
        condition: selectedCondition === 'williams' ? 'breakout' : selectedCondition,
        cursor: number(req.query.cursor, 0, 1_000_000) ?? 0,
        batchSize: number(req.query.batchSize, 5, 40) ?? 24,
        minimumScore: undefined,
        maximumRiskScore: number(req.query.maximumRiskScore, 0, 100),
        signal: controller.signal,
      });
      if (controller.signal.aborted || res.writableEnded) return;
      const scanMs = Date.now() - routeStartedAt;
      stage = 'align';
      // 가격 단위 정렬은 공급자 조회(최대 2.5초)를 기다린다. 스캔이 오래 걸린 뒤에는
      // 남은 예산 안에서만 시도하고, 초과하면 정렬 없이 스캔 결과를 그대로 쓴다.
      const remainingForAlign = CRYPTO_SCANNER_ROUTE_BUDGET_MS - (Date.now() - routeStartedAt);
      const alignBudgetMs = Math.min(2_500, remainingForAlign - 2_000);
      let alignBudgetExceeded = false;
      const result = alignBudgetMs >= 300
        ? await withPostBudget(
          precision.align(market, scanned, controller.signal).catch(() => scanned),
          alignBudgetMs,
          () => { alignBudgetExceeded = true; return scanned; },
        )
        : scanned;
      if (controller.signal.aborted || res.writableEnded) return;
      const alignMs = Date.now() - routeStartedAt - scanMs;
      stage = 'calibrate';

      // 방향 필터(NEUTRAL 제외)를 랭킹 전에 적용한다. 랭킹 top10 안에 NEUTRAL 이 섞이면
      // 뒤에서 걸러져 화면에 3개만 남고 순번도 1·5·10 처럼 비연속으로 보이던 문제를 막는다.
      const directionEligibleCards = result.cards.filter((card) => (
        market === 'spot'
          ? card.direction === 'LONG'
          : card.direction === 'LONG' || card.direction === 'SHORT'
      ));
      // 신호검색기 학습 보정은 같은 원장(코인선물)에서 산정한 값이므로 선물 스캔에만 적용한다.
      const learningScoreAdjustments = market === 'futures'
        ? readWebGridSignalSearchCalibration()?.ranking.scoreAdjustments
        : undefined;
      // 그림자 결산 라벨 기반 품질점수 구간 보정(스팟·선물 공통, 10분 캐시).
      const shadowCalibration = await loadScannerShadowRankingCalibration().catch(() => null);
      const qualityScoreAdjustments = shadowCalibration?.lanes[market === 'spot' ? 'SPOT' : 'FUTURES']?.bands;
      const ranking = rankScannerCandidates({
        cards: directionEligibleCards,
        market: result.market,
        strategy: strategyMode,
        softMinimumScore,
        limit: 10,
        learningScoreAdjustments,
        qualityScoreAdjustments,
        timeframe: selectedTimeframe,
        shadowContextAdjustments: shadowCalibration?.contextAdjustments,
      });
      stage = 'overlay';
      const baseRankedCards = ranking.cards.map((card) => card.signalGrade === 'B'
        ? { ...card, strongSignalEligible: false, signalState: 'CANDIDATE' as const }
        : card);
      const overlay = selectedCondition === 'williams'
        ? await williamsOverlay.apply({ market, cards: baseRankedCards, signal: controller.signal })
        : { cards: baseRankedCards, matchedCount: 0, unavailableCount: 0 };
      if (controller.signal.aborted || res.writableEnded) return;
      const directionFilteredCards = overlay.cards.filter((card) => (
        market === 'spot'
          ? card.direction === 'LONG'
          : card.direction === 'LONG' || card.direction === 'SHORT'
      ));
      // 후처리(시장정보·공개이벤트)는 라우트 전체 예산 안에서만 수행한다.
      // 예산을 넘기면 카드 삭제 없이 NOT_AVAILABLE 컨텍스트로 즉시 응답한다.
      stage = 'intelligence';
      const remainingForIntelligence = CRYPTO_SCANNER_ROUTE_BUDGET_MS - (Date.now() - routeStartedAt);
      let intelligenceCards: ScannerMarketIntelligenceCard[];
      const intelligenceStart = Date.now();
      if (!directionFilteredCards.length) {
        intelligenceCards = [];
      } else if (remainingForIntelligence <= 1_000) {
        intelligenceCards = unavailableIntelligenceCards(directionFilteredCards, 'SCANNER_POST_BUDGET_EXCEEDED');
      } else {
        intelligenceCards = await withPostBudget(
          enrichScannerCardsWithMarketIntelligence(directionFilteredCards, dependencies.marketIntelligence),
          Math.min(1_500, remainingForIntelligence - 500),
          () => unavailableIntelligenceCards(directionFilteredCards, 'SCANNER_POST_BUDGET_EXCEEDED'),
        );
      }
      const intelligenceMs = Date.now() - intelligenceStart;
      if (controller.signal.aborted || res.writableEnded) return;
      stage = 'events';
      const remainingForEvents = CRYPTO_SCANNER_ROUTE_BUDGET_MS - (Date.now() - routeStartedAt);
      const eventStart = Date.now();
      const enrichedCards = intelligenceCards.length
        ? await enrichCryptoScannerCardsWithPublicEventContext(intelligenceCards, {
          market,
          maxCandidates: 2,
          budgetMs: Math.max(0, Math.min(500, remainingForEvents)),
          enabled: remainingForEvents >= 200,
          signal: controller.signal,
        })
        : [];
      const eventMs = Date.now() - eventStart;
      if (controller.signal.aborted || res.writableEnded) return;
      stage = 'respond';
      const rankedCards = finalizeScannerCandidateOrder(enrichedCards);
      const totalMs = Date.now() - routeStartedAt;
      if (scanMs > 8_000 || totalMs > 11_000 || alignBudgetExceeded) {
        console.log('[crypto-scan] slow', JSON.stringify({
          market, timeframe: selectedTimeframe, totalMs, scanMs, alignMs, intelligenceMs, eventMs,
          alignBudgetExceeded,
          cards: rankedCards.length, completed: result.execution.completedCount,
          timeoutCount: result.execution.timeoutCount, partial: result.execution.partial,
        }));
      }
      const discovery = buildScannerDiscoveryView(result.cards, {
        tradeReviewCount: rankedCards.length,
        limit: 100,
      });

      const actionableIds = new Set(rankedCards
        .filter((card) => (card.signalGrade === 'S' || card.signalGrade === 'A') && card.strongSignalEligible !== false)
        .map((card) => card.signalId));
      const cardBySignalId = new Map(rankedCards.map((card) => [card.signalId, card]));
      const sGradeCount = rankedCards.filter((card) => card.signalGrade === 'S').length;
      const aGradeCount = rankedCards.filter((card) => card.signalGrade === 'A').length;
      const bGradeCount = rankedCards.filter((card) => card.signalGrade === 'B').length;
      const actionableCount = rankedCards.filter((card) => actionableIds.has(card.signalId)).length;
      const intelligenceReadyCount = rankedCards.filter((card) => card.marketIntelligence.status === 'READY').length;
      const intelligenceUnavailableCount = rankedCards.length - intelligenceReadyCount;
      const intelligenceBlockedCount = rankedCards.filter((card) => card.marketIntelligence.autoTrading.mode === 'BLOCKED_RISK').length;
      const insufficientDataCount = result.failures.filter((failure) => failure.reason === 'invalid_data').length;
      const providerAcceptedCount = result.execution.completedCount;
      const dataSuccessCount = Math.max(0, providerAcceptedCount - insufficientDataCount);
      const preRankingFilteredCount = Math.max(0, dataSuccessCount - result.cards.length);
      const filteredByStrategyCount = preRankingFilteredCount + ranking.diagnostics.hardFilterRejectedCount;
      const baseMessage = selectedCondition === 'williams'
        ? overlay.unavailableCount > 0 && overlay.matchedCount === 0
          ? `Williams+ATR 일봉 확인 실패/부족 ${overlay.unavailableCount}개 · 강한 신호 승격 없음`
          : actionableCount === 0
            ? `Williams+ATR 확인 신호 없음 · 일치 ${overlay.matchedCount}개 · B 관찰 ${bGradeCount}개`
            : `Williams+ATR + Quant S/A 일치 ${actionableCount}개 · B 관찰 ${bGradeCount}개`
        : dataSuccessCount === 0 && insufficientDataCount > 0
          ? `현재 묶음에서 공급자 응답은 받았지만 ${insufficientDataCount}종목의 분석 데이터가 부족합니다.`
          : rankedCards.length === 0
            ? '현재 묶음에서 추천 정책을 통과한 후보가 없습니다.'
            : actionableCount === 0
              ? `현재 진입 가능한 강한 신호 없음 · 관찰 후보 ${bGradeCount}개`
              : `S/A 진입 검토 ${actionableCount}개 · B 관찰 ${bGradeCount}개`;
      const rankedResult = {
        ...result,
        cards: rankedCards,
        discovery,
        alerts: result.alerts
          .filter((alert) => actionableIds.has(alert.signalId))
          .map((alert) => {
            const card = cardBySignalId.get(alert.signalId);
            return card
              ? {
                ...alert,
                entryZone: card.pricePlan.entryZone,
                stopLoss: card.pricePlan.stopLoss,
                targets: card.pricePlan.targets,
                evidence: card.matched,
                signalGrade: card.signalGrade,
                signalQualityPass: card.signalQuality ? card.signalQuality.pass : undefined,
              }
              : alert;
          }),
        execution: {
          ...result.execution,
          providerAcceptedCount,
          dataSuccessCount,
          insufficientDataCount,
          filteredByStrategyCount,
          excludedCount: Math.max(0, result.execution.completedCount - rankedCards.length),
          hardFilterPassCount: ranking.diagnostics.hardFilterPassCount,
          hardFilterRejectedCount: ranking.diagnostics.hardFilterRejectedCount,
          softCandidateCount: ranking.diagnostics.softCandidateCount,
          finalDisplayedCount: rankedCards.length,
          sGradeCount,
          aGradeCount,
          bGradeCount,
          backtestMissingCount: ranking.diagnostics.backtestMissingCount,
        },
        message: `${baseMessage} · 검색 후보 ${discovery.candidateCount}개 · 매매 검토 ${rankedCards.length}개`,
      };
      const canonicalResult = withScannerCanonicalActions(rankedResult);
      const tierFiltered = filterScannerResponseForTier(canonicalResult, membershipLevel, requestedGrade ?? undefined);
      const visibleResult = (dependencies.aiReviewer ?? scannerAiEvidenceReviewer).capture(req.member!.id,
        withScannerOutcome({ ...tierFiltered, cards: finalizeScannerCandidateOrder(tierFiltered.cards) }));
      productPaperSourceRegistry.captureScanner(req.member!.id, visibleResult, String(process.env.DEPLOY_SHA ?? '').trim().toLowerCase());
      void deliverScannerTelegramAlerts(
        visibleResult.alerts,
        undefined,
        undefined,
        { timeframe: selectedTimeframe, generatedAt: visibleResult.generatedAt, memberId: req.member!.id },
      );
      void deliverScannerCalcTelegramAlerts(visibleResult.cards, { timeframe: selectedTimeframe, generatedAt: visibleResult.generatedAt, memberId: req.member!.id });
      void deliverScannerTelegramFollowups(visibleResult.cards);
      res.setHeader('Cache-Control', 'no-store, max-age=0');
      res.setHeader('X-Scanner-Request-Id', result.requestId);
      return res.json({
        ...visibleResult,
        strategy: strategyMode,
        condition: selectedCondition,
        marketIntelligence: {
          status: 'ACTIVE',
          mode: 'SOFT_INTELLIGENCE_LAYER',
          readyCount: intelligenceReadyCount,
          unavailableCount: intelligenceUnavailableCount,
          blockedRiskCount: intelligenceBlockedCount,
          candidateDeletionAllowed: false,
          orderSubmissionAllowed: false,
        },
      });
    } catch (error) {
      if (controller.signal.aborted || res.writableEnded) return;
      return routeError(res, error);
    } finally {
      finished = true;
      clearTimeout(watchdog);
      lease?.release();
      req.removeListener('aborted', abort);
      res.removeListener('close', abort);
    }
  };

  router.get('/spot', requireCapability('canAccessBasicInfo'), handler('spot'));
  router.get('/futures', requireCapability('canAccessBasicInfo'), handler('futures'));
  return router;
}

export default createCryptoSignalScanRouter();
