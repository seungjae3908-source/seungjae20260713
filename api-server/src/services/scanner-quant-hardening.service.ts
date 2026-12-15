import type { Candle } from '../sample/types';
import {
  evaluateScannerDataQuality,
  type ScannerProviderObservation,
} from './scanner-data-quality.service';
import { applyScannerMarketProfile, type ScannerMarketProfile } from './scanner-market-profile-overlay.service';
import {
  runScannerQuantStrategy,
  scannerStrategyForTimeframe,
  scannerContextTimeframe,
  type ScannerStrategyMode,
} from './scanner-quant-strategy.service';
import type { ScannerEvidence, ScannerPricePlan, ScannerSignalCard } from './scanner-signal.types';

export interface ScannerQuantHardeningInput {
  card: ScannerSignalCard;
  timeframe: string;
  candles: Candle[];
  contextCandles?: Candle[];
  contextTimeframe?: string;
  strategyMode?: ScannerStrategyMode;
  allowShort?: boolean;
  now?: number;
  marketClosed?: boolean;
  tradingHalt?: boolean;
  sessionAware?: boolean;
}

const EMPTY_PRICE_PLAN: ScannerPricePlan = {
  entryZone: null,
  invalidation: null,
  stopLoss: null,
  targets: [],
  riskReward: null,
};

// Live signal quality should validate the bars that can actually affect the
// current decision. Long-history integrity is validated separately by the
// Research Lab over the complete dataset. Keeping a bounded live window avoids
// allowing one ancient corporate-action/malformed bar outside every strategy
// lookback to invalidate today's otherwise healthy market data.
const LIVE_QUALITY_WINDOW: Record<ScannerStrategyMode, number> = {
  scalping: 240,
  swing: 320,
  position: 400,
};

function recentQualityCandles(candles: Candle[], mode: ScannerStrategyMode): Candle[] {
  const limit = LIVE_QUALITY_WINDOW[mode];
  return candles.length > limit ? candles.slice(-limit) : candles;
}

function completenessFromMarketData(
  card: ScannerSignalCard,
  candleCount: number,
  dataQualityScore: number,
): number {
  let value = dataQualityScore * 0.65;
  value += candleCount >= 60 ? 15 : candleCount >= 30 ? 10 : candleCount >= 20 ? 6 : 0;
  value += card.riskScore != null ? 8 : 0;
  value += card.tradingValue != null && card.tradingValue > 0 ? 7 : 0;
  value += card.listingStatus === 'LISTED' ? 5 : 0;
  return Math.round(Math.min(100, Math.max(0, value)));
}

function evidenceLabels(evidence: ScannerEvidence[], status: ScannerEvidence['status']): string[] {
  return [...new Set(evidence.filter((item) => item.status === status).map((item) => item.label))];
}

function marketProfileFor(card: ScannerSignalCard): ScannerMarketProfile {
  if (card.assetClass === 'coin_spot') return 'CRYPTO_SPOT';
  if (card.assetClass === 'coin_futures') return 'CRYPTO_FUTURES';
  return card.market === 'US' ? 'US_STOCK' : 'KR_STOCK';
}

function futuresPriceObservations(
  input: ScannerQuantHardeningInput,
  qualityCandles: Candle[],
): ScannerProviderObservation[] | undefined {
  if (input.card.assetClass !== 'coin_futures') return undefined;
  const latest = qualityCandles.at(-1);
  if (
    !latest
    || !Number.isFinite(input.card.price)
    || input.card.price <= 0
    || !Number.isFinite(latest.close)
    || latest.close <= 0
  ) return undefined;
  const provider = input.card.exchange?.trim() || 'CRYPTO_FUTURES';
  return [
    {
      provider: `${provider}-ticker`,
      symbol: input.card.symbol,
      price: input.card.price,
      observedAt: input.card.observedAt,
    },
    {
      provider: `${provider}-candles`,
      symbol: input.card.symbol,
      price: latest.close,
      observedAt: latest.time,
    },
  ];
}

function numberFromReason(reason: string | undefined): number | null {
  if (!reason) return null;
  const match = reason.match(/-?\d+(?:\.\d+)?/);
  if (!match) return null;
  const value = Number(match[0]);
  return Number.isFinite(value) ? value : null;
}

function futuresPublicContext(card: ScannerSignalCard): { fundingRate: number | null; openInterest: number | null } {
  if (card.assetClass !== 'coin_futures') return { fundingRate: null, openInterest: null };
  const evidence = card.evidence.find((item) => item.key === 'funding-open-interest');
  const fundingPercent = numberFromReason(evidence?.reasons.find((reason) => reason.startsWith('펀딩비 ')));
  const openInterest = numberFromReason(evidence?.reasons.find((reason) => reason.startsWith('미결제약정 ')));
  return {
    fundingRate: fundingPercent == null ? null : fundingPercent / 100,
    openInterest,
  };
}

function avgTrueRange(candles: readonly Candle[], period = 14): number | null {
  if (candles.length < 2) return null;
  const start = Math.max(1, candles.length - period);
  let sum = 0;
  let count = 0;
  for (let index = start; index < candles.length; index += 1) {
    const current = candles[index];
    const previous = candles[index - 1];
    if (!current || !previous || !Number.isFinite(current.high) || !Number.isFinite(current.low) || !Number.isFinite(previous.close)) continue;
    sum += Math.max(current.high - current.low, Math.abs(current.high - previous.close), Math.abs(current.low - previous.close));
    count += 1;
  }
  return count > 0 ? sum / count : null;
}

/**
 * Quant 방향이 기존 후보와 달라 기존 가격계획을 폐기했을 때, 실제 캔들로 새 방향의
 * 진입·손절·목표를 다시 계산한다. (값이 없으면 null → 기존처럼 목표 미확인 처리)
 */
export function rebuildScannerPricePlan(
  candles: readonly Candle[],
  price: number,
  direction: ScannerSignalCard['direction'],
): ScannerPricePlan | null {
  if (direction !== 'LONG' && direction !== 'SHORT') return null;
  if (!(price > 0) || candles.length < 20) return null;
  const recent = candles.slice(-20);
  const support = Math.min(...recent.map((row) => row.low));
  const resistance = Math.max(...recent.map((row) => row.high));
  const atr = avgTrueRange(candles);
  if (support <= 0 || resistance <= 0 || atr == null || !(atr > 0)) return null;
  const digits = price >= 1_000 ? 2 : price >= 1 ? 4 : 8;
  const scale = 10 ** digits;
  const round = (value: number) => Math.round(Math.max(0, value) * scale) / scale;
  if (direction === 'LONG') {
    const stop = Math.min(support - atr * 0.1, price - Math.max(atr * 1.25, price * 0.008));
    const risk = price - stop;
    if (!(risk > 0)) return null;
    const target1 = Math.max(resistance, price + risk * 1.5);
    const target2 = price + risk * 2.2;
    return {
      entryZone: { from: round(Math.max(support, price - atr * 0.35)), to: round(price) },
      invalidation: round(stop),
      stopLoss: round(stop),
      targets: [round(target1), round(target2)],
      riskReward: Math.round(((target1 - price) / risk) * 100) / 100,
    };
  }
  const stop = Math.max(resistance + atr * 0.1, price + Math.max(atr * 1.25, price * 0.008));
  const risk = stop - price;
  if (!(risk > 0)) return null;
  const target1 = Math.min(support, price - risk * 1.5);
  const target2 = Math.max(price * 0.01, price - risk * 2.2);
  if (!(target1 > 0) || !(target1 < price)) return null;
  return {
    entryZone: { from: round(price), to: round(Math.min(resistance, price + atr * 0.35)) },
    invalidation: round(stop),
    stopLoss: round(stop),
    targets: [round(target1), round(target2)],
    riskReward: Math.round(((price - target1) / risk) * 100) / 100,
  };
}

export function applyScannerQuantHardening(input: ScannerQuantHardeningInput): ScannerSignalCard {
  const strategyMode = input.strategyMode ?? scannerStrategyForTimeframe(input.timeframe);
  const qualityCandles = recentQualityCandles(input.candles, strategyMode);
  const primaryQuality = evaluateScannerDataQuality({
    symbol: input.card.symbol,
    timeframe: input.timeframe,
    candles: qualityCandles,
    now: input.now,
    providerObservations: futuresPriceObservations(input, qualityCandles),
    marketClosed: input.marketClosed,
    tradingHalt: input.tradingHalt,
    sessionAware: input.sessionAware,
    sessionTimeZone: input.card.market === 'US' ? 'America/New_York' : 'Asia/Seoul',
  });
  const contextMissing = input.contextCandles !== undefined && input.contextCandles.length === 0;
  // undefined means the caller did not request separate context. An explicit
  // empty response means the higher-timeframe request failed or lacked bars.
  const contextCandles = input.contextCandles ?? input.candles;
  const contextTimeframe = input.contextTimeframe ?? scannerContextTimeframe(strategyMode);
  const contextQuality = !contextMissing && input.contextCandles !== undefined && input.contextCandles !== input.candles
    ? evaluateScannerDataQuality({ symbol: input.card.symbol, timeframe: contextTimeframe,
      candles: recentQualityCandles(contextCandles, strategyMode), now: input.now,
      sessionAware: input.sessionAware, sessionTimeZone: input.card.market === 'US' ? 'America/New_York' : 'Asia/Seoul' })
    : null;
  const contextInsufficient = input.contextCandles !== undefined && !contextMissing && contextCandles.length < 60;
  const contextRestricted = contextMissing || contextInsufficient || (contextQuality != null && !contextQuality.strongSignalAllowed);
  const contextInvalid = contextQuality?.state === 'DATA_UNTRUSTED';
  const quality = { ...primaryQuality,
    state: contextInvalid ? 'DATA_UNTRUSTED' as const
      : contextRestricted && primaryQuality.state === 'TRUSTED' ? 'DEGRADED' as const : primaryQuality.state,
    score: Math.min(primaryQuality.score, contextQuality?.score ?? primaryQuality.score),
    strongSignalAllowed: !contextRestricted && primaryQuality.strongSignalAllowed,
    issues: [...primaryQuality.issues, ...(contextQuality?.issues.map(issue => ({ ...issue,
      message: `상위 시간봉 ${contextTimeframe}: ${issue.message}` })) ?? []),
      ...(contextMissing ? [{ code: 'MISSING_CANDLE' as const, severity: 'warning' as const,
        message: '상위 시간봉 자료가 없어 강신호와 진입 계획을 차단했습니다.' }] : []),
      ...(contextInsufficient ? [{ code: 'MISSING_CANDLE' as const, severity: 'warning' as const,
        message: '상위 시간봉 EMA60 확인에 필요한 60개 봉이 없어 강신호와 진입 계획을 차단했습니다.' }] : [])],
  };
  const quant = runScannerQuantStrategy({
    sessionTimeZone: input.card.assetClass === 'stock'
      ? input.card.market === 'US' ? 'America/New_York' : 'Asia/Seoul' : 'UTC',
    mode: strategyMode,
    timeframe: input.timeframe,
    candles: input.candles,
    // Invalid higher-timeframe facts must not affect technical direction or
    // rank as if they were valid. The quant core never substitutes primary bars.
    contextCandles: contextInvalid ? [] : contextCandles,
    price: input.card.price,
    tradingValue: input.card.tradingValue,
    spreadPercent: input.card.spreadPercent,
    riskScore: input.card.riskScore,
    dataQuality: quality,
    allowShort: input.allowShort ?? input.card.assetClass === 'coin_futures',
  });
  const dataCompleteness = completenessFromMarketData(input.card, qualityCandles.length, quality.score);
  const directionChanged = quant.direction !== input.card.direction;
  const dataTrustedForPlan = !contextRestricted && quality.state !== 'DATA_UNTRUSTED' && quality.strongSignalAllowed;
  const planPrice = Number.isFinite(input.card.price) && input.card.price > 0
    ? input.card.price
    : (qualityCandles.at(-1)?.close ?? 0);
  const rebuiltPlan = directionChanged && dataTrustedForPlan
    ? rebuildScannerPricePlan(qualityCandles, planPrice, quant.direction)
    : null;
  const pricePlan = !dataTrustedForPlan
    ? EMPTY_PRICE_PLAN
    : directionChanged
      ? (rebuiltPlan ?? EMPTY_PRICE_PLAN)
      : input.card.pricePlan;
  const planEligible = dataTrustedForPlan
    && !directionChanged
    && pricePlan.riskReward != null
    && pricePlan.riskReward >= 1.5;
  const strongSignalEligible = quality.state !== 'DATA_UNTRUSTED'
    && quant.strongSignalEligible
    && planEligible
    && input.card.listingStatus === 'LISTED'
    && dataCompleteness >= 75;
  const dataState = quality.state === 'DATA_UNTRUSTED'
    ? 'untrusted' as const
    : quality.state === 'DEGRADED' || contextRestricted
      ? input.card.dataState === 'complete' ? 'partial' as const : input.card.dataState
      : input.card.dataState;
  const confidence = Math.round(Math.min(
    100,
    Math.max(0, quant.score),
    quality.score,
    dataCompleteness,
  ));
  const warnings = [
    ...input.card.warnings,
    ...quant.warnings,
    ...(contextMissing ? ['CONTEXT_TIMEFRAME_EVIDENCE_UNAVAILABLE'] : []),
    ...(contextInsufficient ? ['CONTEXT_TIMEFRAME_HISTORY_INSUFFICIENT'] : []),
    ...(contextQuality?.issues.length ? ['CONTEXT_TIMEFRAME_EVIDENCE_REJECTED'] : []),
    ...(directionChanged
      ? [rebuiltPlan
        ? 'Quant 방향이 기존 후보와 달라 새 방향 기준으로 진입·손절·목표를 다시 계산했습니다.'
        : 'Quant 방향이 기존 후보 방향과 달라 기존 진입·손절·목표 가격을 폐기했습니다.']
      : []),
    ...(quality.state === 'DATA_UNTRUSTED'
      ? ['DATA_UNTRUSTED: 승인·실행 호환 가격정보를 폐기했습니다.']
      : []),
  ];
  const evidence: ScannerEvidence[] = [
    ...input.card.evidence,
    {
      key: `quant-${strategyMode}`,
      label: strategyMode === 'scalping' ? '단타 Quant 종합' : strategyMode === 'position' ? '중장기 Quant 종합' : '스윙 Quant 종합',
      status: strongSignalEligible ? 'matched' : quality.state === 'DATA_UNTRUSTED' ? 'unverified' : 'not_matched',
      source: `scanner-${strategyMode}-engine`,
      observedAt: input.card.observedAt,
      reasons: quant.reasons,
    },
    {
      key: 'data-quality',
      label: 'Data Quality Gate',
      status: quality.state === 'TRUSTED' ? 'matched' : quality.state === 'DEGRADED' ? 'not_matched' : 'unverified',
      source: 'scanner-data-quality-gate',
      observedAt: quality.lastTimestamp,
      reasons: quality.issues.length
        ? quality.issues.map((issue) => `${issue.code}: ${issue.message}`)
        : [`최근 ${qualityCandles.length}개 전략 관련 캔들의 timestamp·OHLC·volume·gap·duplicate 검증을 통과했습니다.`],
    },
    ...(input.contextCandles !== undefined ? [{ key: 'context-timeframe', label: '상위 시간봉 근거',
      status: contextRestricted ? 'unverified' as const : 'matched' as const,
      source: 'scanner-context-timeframe', observedAt: contextQuality?.lastTimestamp ?? (contextMissing ? null : primaryQuality.lastTimestamp),
      reasons: contextMissing ? ['상위 시간봉 자료를 확보하지 못했습니다. 기본 시간봉으로 대신 검증하지 않습니다.']
        : contextInsufficient ? ['EMA60 확인에 필요한 상위 시간봉 60개를 확보하지 못했습니다.']
        : contextQuality?.issues.length ? contextQuality.issues.map(issue => `${issue.code}: ${issue.message}`)
          : [`${contextTimeframe} 실제 근거의 timestamp·OHLC·volume·gap·duplicate 검증을 통과했습니다.`] }] : []),
  ];

  const hardened: ScannerSignalCard = {
    ...input.card,
    direction: quant.direction,
    pricePlan,
    score: quant.score,
    confidence,
    dataCompleteness,
    dataState,
    strongSignalEligible,
    strategyMode,
    signalGrade: contextRestricted && (quant.grade === 'S' || quant.grade === 'A') ? 'B' : quant.grade,
    dataQuality: {
      state: quality.state,
      score: quality.score,
      strongSignalAllowed: quality.strongSignalAllowed,
      issues: quality.issues,
    },
    quantScore: quant.factors,
    aiValidation: quant.aiValidation,
    warnings: [...new Set(warnings)],
    evidence,
    matched: evidenceLabels(evidence, 'matched'),
    notMatched: evidenceLabels(evidence, 'not_matched'),
    unverified: evidenceLabels(evidence, 'unverified'),
  };
  const futuresContext = futuresPublicContext(hardened);
  return applyScannerMarketProfile({
    card: hardened,
    profile: marketProfileFor(hardened),
    candles: input.candles,
    strategyMode,
    fundingRate: futuresContext.fundingRate,
    openInterest: futuresContext.openInterest,
  });
}
