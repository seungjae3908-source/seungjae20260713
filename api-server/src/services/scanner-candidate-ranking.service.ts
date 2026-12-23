import {
  scannerShadowQualityBand,
  shadowHtfBand,
  shadowKstSessionBand,
  shadowVolumeBand,
  type ShadowContextAdjustments,
} from './scanner-shadow-ranking-calibration.service';
import type {
  ScannerBacktestQualitySummary,
  ScannerCandidateRankingSummary,
  ScannerSignalCard,
  ScannerSignalGrade,
  ScannerStrategyMode,
} from './scanner-signal.types';

export interface ScannerRankingWeights {
  oosWalkForwardWinRate: number;
  expectancy: number;
  profitFactor: number;
  drawdown: number;
  regime: number;
  oosStability: number;
  sampleConfidence: number;
  liveSignal: number;
}

export const DEFAULT_SCANNER_RANKING_WEIGHTS: Readonly<ScannerRankingWeights> = Object.freeze({
  oosWalkForwardWinRate: 25,
  expectancy: 25,
  profitFactor: 15,
  drawdown: 10,
  regime: 10,
  oosStability: 5,
  sampleConfidence: 5,
  liveSignal: 5,
});

export interface ScannerCandidateRankingInput {
  cards: ScannerSignalCard[];
  market: string;
  strategy: ScannerStrategyMode;
  backtests?: Readonly<Record<string, ScannerBacktestQualitySummary | undefined>>;
  weights?: ScannerRankingWeights;
  softMinimumScore?: number;
  limit?: number;
  /** 신호검색기 학습 보정: 신호 점수(확신도) 구간 → 랭킹 점수 가감(예: {'80-84': 5}). */
  learningScoreAdjustments?: Readonly<Record<string, number>>;
  /** 그림자 결산 보정: 노이즈 필터 품질점수 구간(0-19/20-39/40-59/60-79/80-100) → 랭킹 점수 가감. */
  qualityScoreAdjustments?: Readonly<Record<string, number>>;
  /** 이번 스캔의 진입 시간봉(예: 5m·4H) — 그림자 시간봉+방향 보정 키에 사용한다. */
  timeframe?: string;
  /** 그림자 결산 컨텍스트 보정(시간봉+방향, KST 시간대, 거래량 구간). */
  shadowContextAdjustments?: ShadowContextAdjustments;
}

export interface ScannerCandidateRankingDiagnostics {
  inputCount: number;
  hardFilterPassCount: number;
  hardFilterRejectedCount: number;
  softCandidateCount: number;
  finalDisplayedCount: number;
  sGradeCount: number;
  aGradeCount: number;
  bGradeCount: number;
  backtestMissingCount: number;
}

export interface ScannerCandidateRankingResult {
  cards: ScannerSignalCard[];
  diagnostics: ScannerCandidateRankingDiagnostics;
}

const GRADE_ORDER: Record<ScannerSignalGrade, number> = { S: 5, A: 4, B: 3, C: 2, D: 1 };

function clamp(value: number, min = 0, max = 100): number {
  return Math.min(max, Math.max(min, value));
}

function round(value: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function finite(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function percentile(values: number[], value: number | null | undefined): number {
  if (!finite(value) || !values.length) return 0;
  const ordered = [...values].sort((left, right) => left - right);
  const belowOrEqual = ordered.filter((item) => item <= value).length;
  return round(belowOrEqual / ordered.length * 100);
}

export function scannerCandidateHardFilterReasons(card: ScannerSignalCard): string[] {
  const reasons: string[] = [];
  if (!Number.isFinite(card.price) || card.price <= 0) reasons.push('비정상 가격');
  if (card.listingStatus !== 'LISTED') reasons.push('거래가능 상장 상태 미확인');
  if (['stale', 'insufficient', 'unavailable', 'untrusted'].includes(card.dataState)) reasons.push(`데이터 상태 ${card.dataState}`);
  if (card.dataQuality?.state === 'DATA_UNTRUSTED') reasons.push('Data Quality Gate 차단');
  if (card.dataQuality?.issues.some((issue) => issue.severity === 'blocking')) reasons.push('차단형 데이터 품질 이슈');
  if (finite(card.spreadPercent) && card.spreadPercent > (card.assetClass === 'stock' ? 1 : 0.8)) reasons.push('과도한 spread');
  if (finite(card.tradingValue) && card.tradingValue <= 0) reasons.push('거래대금 부족');
  if (finite(card.volume) && card.volume < 0) reasons.push('비정상 거래량');
  return [...new Set(reasons)];
}

/** 학습 캘리브레이션 점수 구간 키(확신도 70~100) — 신호검색기 학습 버킷과 동일 규칙. */
export function scannerLearningBucketKey(confidence: number | null | undefined): string | null {
  if (!finite(confidence)) return null;
  if (confidence >= 70 && confidence < 75) return '70-74';
  if (confidence >= 75 && confidence < 80) return '75-79';
  if (confidence >= 80 && confidence < 85) return '80-84';
  if (confidence >= 85 && confidence < 1000) return '85-100';
  return null;
}

function learningAdjustmentFor(
  card: ScannerSignalCard,
  adjustments: Readonly<Record<string, number>> | undefined,
): number {
  if (!adjustments) return 0;
  const key = scannerLearningBucketKey(card.confidence);
  if (!key) return 0;
  const delta = adjustments[key];
  return finite(delta) ? delta : 0;
}

function qualityAdjustmentFor(
  card: ScannerSignalCard,
  adjustments: Readonly<Record<string, number>> | undefined,
): number {
  if (!adjustments) return 0;
  const band = scannerShadowQualityBand(card.signalQuality?.qualityScore);
  if (!band) return 0;
  const delta = adjustments[band];
  return finite(delta) ? delta : 0;
}

/** 카드의 자산군/시장에서 그림자 학습 레인(KR/US/SPOT/FUTURES)을 판별한다. */
function shadowLaneFor(card: ScannerSignalCard): string {
  if (card.assetClass === 'coin_spot') return 'SPOT';
  if (card.assetClass === 'coin_futures') return 'FUTURES';
  const market = String(card.market ?? '').toUpperCase();
  return market.includes('US') || market.includes('NASDAQ') || market.includes('NYSE') ? 'US' : 'KR';
}

/**
 * 그림자 결산 컨텍스트 보정 합산.
 * 카드에 관측된 값(시간봉·방향·관측시각·거래량 배수)만 사용하며, 없는 항목은 0이다.
 */
function contextAdjustmentFor(
  card: ScannerSignalCard,
  timeframe: string | undefined,
  adjustments: ShadowContextAdjustments | undefined,
): number {
  if (!adjustments) return 0;
  const lane = shadowLaneFor(card);
  let total = 0;
  if (timeframe && card.direction !== 'NEUTRAL') {
    const delta = adjustments.timeframeDirection?.[`${lane}:${timeframe}:${card.direction}`];
    if (finite(delta)) total += delta;
  }
  const observedMs = typeof card.observedAt === 'string' ? Date.parse(card.observedAt) : Number.NaN;
  const sessionBand = shadowKstSessionBand(observedMs);
  if (sessionBand) {
    const delta = adjustments.session?.[`${lane}:${sessionBand}`];
    if (finite(delta)) total += delta;
  }
  const volumeBand = shadowVolumeBand(card.signalQuality?.volumeRatio);
  if (volumeBand) {
    const delta = adjustments.volume?.[`${lane}:${volumeBand}`];
    if (finite(delta)) total += delta;
  }
  // 상위 시간봉 정렬(htfScore) 보정: 시간봉별 키를 우선하고 없으면 레인 키를 쓴다(이중 가산 방지).
  const htfBand = shadowHtfBand(card.signalQuality?.htfScore);
  if (htfBand) {
    let delta: number | undefined;
    const timeframeKey = timeframe ? `${lane}:${timeframe}:${htfBand}` : null;
    if (timeframeKey && adjustments.htfTimeframe && Object.prototype.hasOwnProperty.call(adjustments.htfTimeframe, timeframeKey)) {
      delta = adjustments.htfTimeframe[timeframeKey];
    } else {
      delta = adjustments.htf?.[`${lane}:${htfBand}`];
    }
    if (finite(delta)) total += delta;
  }
  return total;
}

function metricScore(backtest: ScannerBacktestQualitySummary, weights: ScannerRankingWeights): number {
  const winRate = clamp(((backtest.oosWinRate ?? 0) + (backtest.walkForwardWinRate ?? backtest.oosWinRate ?? 0)) / 2);
  const expectancy = clamp(((backtest.expectancyPercent ?? -2) + 2) / 4 * 100);
  const pf = clamp(((backtest.profitFactor ?? 0) - 0.8) / 1.2 * 100);
  const drawdown = clamp(100 - Math.abs(backtest.maxDrawdownPercent ?? 100) * 4);
  const regime = clamp(backtest.regimeScore ?? 0);
  const stability = clamp(backtest.oosStabilityScore ?? 0);
  const sample = clamp((backtest.tradeCount ?? 0) / Math.max(1, backtest.minimumTradeCount ?? 40) * 100);
  return round(
    winRate * weights.oosWalkForwardWinRate / 100
    + expectancy * weights.expectancy / 100
    + pf * weights.profitFactor / 100
    + drawdown * weights.drawdown / 100
    + regime * weights.regime / 100
    + stability * weights.oosStability / 100
    + sample * weights.sampleConfidence / 100,
  );
}

export function passesMinimumBacktestQuality(summary: ScannerBacktestQualitySummary): boolean {
  if (summary.status !== 'verified') return false;
  const minTrades = summary.minimumTradeCount ?? 40;
  return (summary.tradeCount ?? 0) >= minTrades
    && finite(summary.expectancyPercent) && summary.expectancyPercent > 0
    && finite(summary.profitFactor) && summary.profitFactor >= 1.05
    && finite(summary.maxDrawdownPercent) && Math.abs(summary.maxDrawdownPercent) <= 25
    && finite(summary.netReturnPercent) && summary.netReturnPercent > 0
    && summary.costsIncluded === true
    && summary.slippageIncluded === true
    && summary.lookaheadGuarded === true
    && summary.survivorshipGuarded === true
    && summary.oos === true
    && summary.walkForward === true;
}

function gradeCandidate(card: ScannerSignalCard, backtest: ScannerBacktestQualitySummary | undefined): ScannerSignalGrade {
  if (!backtest || !passesMinimumBacktestQuality(backtest)) return 'B';
  const risk = card.riskScore ?? 101;
  const trusted = card.dataQuality?.state === 'TRUSTED' && card.dataQuality.strongSignalAllowed;
  const actionable = card.direction !== 'NEUTRAL' && card.pricePlan.riskReward != null && card.pricePlan.riskReward >= 1.5;
  if (card.strongSignalEligible && trusted && actionable && card.score >= 88 && risk <= 35) return 'S';
  if (trusted && actionable && card.score >= 72 && risk <= 50) return 'A';
  return 'B';
}

function watchReasons(card: ScannerSignalCard, backtest: ScannerBacktestQualitySummary | undefined): string[] {
  const reasons: string[] = [];
  if (!backtest || backtest.status !== 'verified') reasons.push('OOS/Walk-forward 검증 데이터 필요');
  else if (!passesMinimumBacktestQuality(backtest)) reasons.push('최소 전략 품질 Gate 미충족');
  if (card.direction === 'NEUTRAL') reasons.push('현재 방향성 진입 신호 확인 필요');
  if (card.notMatched.length) reasons.push(...card.notMatched.slice(0, 3));
  if (card.unverified.length) reasons.push(...card.unverified.slice(0, 2).map((item) => `${item} 확인 필요`));
  if (card.pricePlan.entryZone == null) reasons.push('진입 후보가 형성 필요');
  return [...new Set(reasons)].slice(0, 5);
}

/**
 * 최종 화면에 노출되는 순서 그대로 1..N 연속 순번을 다시 부여한다.
 * 방향 필터·오버레이 등으로 일부 후보가 빠진 뒤에도 "1위, 5위, 10위"처럼
 * 비연속 순번이 표시되지 않게 한다(정렬 순서 자체는 유지).
 */
export function assignContiguousScannerRanks<T extends ScannerSignalCard>(cards: T[]): T[] {
  return cards.map((card, index) => (
    card.candidateRanking
      ? { ...card, candidateRanking: { ...card.candidateRanking, rank: index + 1 } }
      : card
  ));
}

/**
 * 후보를 랭킹 기준(등급 → 랭킹점수 → 신호점수 → 신뢰도 → 심볼)으로 다시 정렬하고
 * 1..N 연속 순번을 부여한다.
 * 중간 단계(시장 인텔리전스 등)가 카드를 신호점수로 재정렬해 랭킹 순번과 화면 순서가
 * 어긋나던 문제를 막기 위해 최종 응답 직전에 한 번 더 적용한다.
 */
export function finalizeScannerCandidateOrder<T extends ScannerSignalCard>(cards: T[]): T[] {
  const sorted = [...cards].sort((left, right) => (
    GRADE_ORDER[right.signalGrade ?? 'B'] - GRADE_ORDER[left.signalGrade ?? 'B']
    || (right.candidateRanking?.score ?? -1) - (left.candidateRanking?.score ?? -1)
    || right.score - left.score
    || right.confidence - left.confidence
    || left.symbol.localeCompare(right.symbol)
  ));
  return assignContiguousScannerRanks(sorted);
}

export function rankScannerCandidates(input: ScannerCandidateRankingInput): ScannerCandidateRankingResult {
  const limit = Math.max(1, Math.min(10, input.limit ?? 10));
  const weights = input.weights ?? DEFAULT_SCANNER_RANKING_WEIGHTS;
  const softMinimumScore = finite(input.softMinimumScore) ? clamp(input.softMinimumScore) : null;
  const tradingValues = input.cards.map((card) => card.tradingValue).filter(finite);
  const momentumValues = input.cards.map((card) => card.quantScore?.momentum).filter(finite);
  const trendValues = input.cards.map((card) => card.quantScore?.trend).filter(finite);
  const volumeValues = input.cards.map((card) => card.quantScore?.volume).filter(finite);
  const volatilityValues = input.cards.map((card) => card.quantScore?.volatility).filter(finite);

  let hardFilterRejectedCount = 0;
  let backtestMissingCount = 0;
  const ranked = input.cards.flatMap((card) => {
    const hardReasons = scannerCandidateHardFilterReasons(card);
    if (hardReasons.length) {
      hardFilterRejectedCount += 1;
      return [];
    }
    const direction = String(card.action ?? card.direction ?? '').toUpperCase();
    const backtest = input.backtests?.[`${card.symbol}|${direction}`] ?? input.backtests?.[card.symbol];
    if (!backtest || backtest.status !== 'verified') backtestMissingCount += 1;
    const relative = {
      tradingValuePercentile: percentile(tradingValues, card.tradingValue),
      momentumPercentile: percentile(momentumValues, card.quantScore?.momentum),
      trendPercentile: percentile(trendValues, card.quantScore?.trend),
      volumePercentile: percentile(volumeValues, card.quantScore?.volume),
      volatilityPercentile: percentile(volatilityValues, card.quantScore?.volatility),
    };
    const relativeScore = round(Object.values(relative).reduce((sum, value) => sum + value, 0) / 5);
    const backtestScore = backtest?.status === 'verified' ? metricScore(backtest, weights) : null;
    const belowPreferencePenalty = softMinimumScore != null && card.score < softMinimumScore
      ? Math.min(25, (softMinimumScore - card.score) * 0.5)
      : 0;
    const liveSignalScore = clamp(card.score - belowPreferencePenalty);
    // 백테스트가 없을 때 기존 식은 (0)*0.95 + liveSignal*0.05 + relative*0.05 로
    // 0~10점 척도로 축소되어 신호점수 차이가 0.05배로 뭉개지고, 상대 백분위(유니버스가
    // 매 스캔 바뀌면 함께 흔들림)가 순위를 좌우해 60초마다 등번이 요동쳤다.
    // 백테스트 유무와 무관하게 0~100 척도를 유지하고, 없을 때는 신호점수를 주축(80%)으로
    // 상대점수는 보조(20%)로만 반영해 재스캔 간 순서가 안정적으로 유지되게 한다.
    const baseRankingScore = backtestScore != null
      ? round(backtestScore * (100 - weights.liveSignal) / 100 + liveSignalScore * weights.liveSignal / 100)
      : round(clamp(liveSignalScore * 0.8 + relativeScore * 0.2));
    // 신호검색기 학습 보정(확신도 구간별 가감) + 그림자 결산 품질점수·컨텍스트 보정.
    // 모두 관측 표본에서 산정된 값만 전달되며, 없으면 0(중립)이다.
    const learningAdjustment = learningAdjustmentFor(card, input.learningScoreAdjustments)
      + qualityAdjustmentFor(card, input.qualityScoreAdjustments)
      + contextAdjustmentFor(card, input.timeframe, input.shadowContextAdjustments);
    const rankingScore = clamp(round(baseRankingScore + learningAdjustment));
    const signalGrade = gradeCandidate(card, backtest);
    const completion = Math.round(clamp((card.matched.length / Math.max(1, card.matched.length + card.notMatched.length + card.unverified.length)) * 100));
    const ranking: ScannerCandidateRankingSummary = {
      rank: 0,
      score: rankingScore,
      relativeScore,
      relative,
      watchCompletionPercent: signalGrade === 'B' ? completion : 100,
      watchReasons: signalGrade === 'B' ? watchReasons(card, backtest) : [],
      hardFilterPassed: true,
      hardFilterReasons: [],
      ...(learningAdjustment !== 0 ? { learningAdjustment } : {}),
    };
    return [{ ...card, signalGrade, backtestQuality: backtest ?? { status: 'missing' }, candidateRanking: ranking }];
  });

  const cards = ranked
    .filter((card) => card.signalGrade === 'S' || card.signalGrade === 'A' || card.signalGrade === 'B')
    .sort((left, right) => GRADE_ORDER[right.signalGrade ?? 'B'] - GRADE_ORDER[left.signalGrade ?? 'B']
      || (right.candidateRanking?.score ?? 0) - (left.candidateRanking?.score ?? 0)
      || right.score - left.score
      || right.confidence - left.confidence
      || left.symbol.localeCompare(right.symbol))
    .slice(0, limit)
    .map((card, index) => ({
      ...card,
      candidateRanking: card.candidateRanking ? { ...card.candidateRanking, rank: index + 1 } : undefined,
    }));

  return {
    cards,
    diagnostics: {
      inputCount: input.cards.length,
      hardFilterPassCount: input.cards.length - hardFilterRejectedCount,
      hardFilterRejectedCount,
      softCandidateCount: ranked.length,
      finalDisplayedCount: cards.length,
      sGradeCount: cards.filter((card) => card.signalGrade === 'S').length,
      aGradeCount: cards.filter((card) => card.signalGrade === 'A').length,
      bGradeCount: cards.filter((card) => card.signalGrade === 'B').length,
      backtestMissingCount,
    },
  };
}
