import { createHash } from 'node:crypto';
import {
  createImmutableSignalSnapshot,
  evaluateSignalOutcome,
  type SignalMarketRegime,
  type SignalOutcomeBar,
  type SignalOutcomeEvaluation,
  type SignalPerformanceDirection,
  type SignalPerformanceHorizon,
  type SignalPerformanceMarket,
  type SignalSnapshot,
} from './signal-performance-learning.service';
import type { ScannerSignalCard, ScannerSignalGrade, ScannerStrategyMode } from './scanner-signal.types';

export const FORWARD_OBSERVATION_SOURCE = 'LIVE_RECOMMENDATION' as const;
export const FORWARD_OBSERVATION_MINIMUM_SAMPLE_SIZE = 30;

const TERMINAL_SIGNAL_STATES = new Set([
  'CLOSED',
  'INVALIDATED',
  'EXPIRED',
  'REJECTED',
  'CANCELLED',
]);

export type ForwardObservationStatus = 'PENDING' | 'SETTLED';
export type ForwardObservationDecisionStatus = 'OBSERVATION_READY' | 'NO_TRADE' | 'BLOCKED';
export type ForwardCalibrationStatus = 'NOT_EVIDENCED' | 'INSUFFICIENT_SAMPLE' | 'INCOMPLETE_OUTCOME_CLASSES' | 'READY';

export type ForwardObservationIdentity = Readonly<{
  strategyId: string;
  strategyVersion: string;
  parameterHash: string;
  researchCodeSha: string;
  market: SignalPerformanceMarket;
  symbol: string;
  timeframe: string;
  horizon: number;
  direction: SignalPerformanceDirection;
}>;

export type ForwardRecommendationObservation = Readonly<{
  schemaVersion: 'forward-recommendation-observation-v2';
  observationId: string;
  source: typeof FORWARD_OBSERVATION_SOURCE;
  status: ForwardObservationStatus;
  identity: ForwardObservationIdentity;
  // [2026-12-24 대표 승인] 입장 판정에서 등급(S/A/B/C/D)과 강신호 여부를 제거했다.
  // 등급은 사람이 정한 모양 조건의 요약표시이고, S/A 만 받으면 전 종목 스캔에서 입장이
  // 0건이 되어 측정 표본 자체가 생기지 않았다. 이제 등급·강신호는 관찰 기록의 특징으로만
  // 남겨 정산 결과와의 상관을 실측한다. 구 관찰 파일에는 strongSignalEligible 이 없을 수 있다.
  signalGrade: ScannerSignalGrade | 'U';
  strongSignalEligible?: boolean;
  expiresAt: string;
  dataTimestamp: string;
  dataMaxAgeMs: number;
  publicDataOnly: true;
  snapshot: SignalSnapshot;
  outcome: SignalOutcomeEvaluation | null;
  settledAt: string | null;
  executionAuthority: 'NONE';
  simulatedOnly: true;
  financialMutationAllowed: false;
  liveOrderAllowed: false;
  privateTradingApiAllowed: false;
  orderSubmitted: false;
  exchangeRequestSent: false;
  profitabilityClaimAllowed: false;
}>;

export type ForwardObservationDecision = Readonly<{
  schemaVersion: 'forward-recommendation-observer-decision-v2';
  status: ForwardObservationDecisionStatus;
  blockers: readonly string[];
  observation: ForwardRecommendationObservation | null;
  executionAuthority: 'NONE';
  financialMutationAllowed: false;
  liveOrderAllowed: false;
  privateTradingApiAllowed: false;
  orderSubmitted: false;
  exchangeRequestSent: false;
  profitabilityClaimAllowed: false;
}>;

export type ForwardObservationAdvance = Readonly<{
  schemaVersion: 'forward-recommendation-observer-advance-v2';
  status: 'PENDING' | 'SETTLED' | 'REPLAYED';
  blockers: readonly string[];
  observation: ForwardRecommendationObservation;
  executionAuthority: 'NONE';
  financialMutationAllowed: false;
  liveOrderAllowed: false;
  privateTradingApiAllowed: false;
  orderSubmitted: false;
  exchangeRequestSent: false;
}>;

export type ForwardObservationProfitCalibration = Readonly<{
  schemaVersion: 'forward-recommendation-profit-calibration-v2';
  source: typeof FORWARD_OBSERVATION_SOURCE;
  status: ForwardCalibrationStatus;
  identity: ForwardObservationIdentity | null;
  calibration: Readonly<{
    status: ForwardCalibrationStatus;
    sampleSize: number;
    tpFirstCount: number;
  }>;
  probabilities: Readonly<{ tp: number | null; sl: number | null; expire: number | null }>;
  returns: Readonly<{ target: number | null; stop: number | null; expire: number | null }>;
  counts: Readonly<{ tp: number; sl: number; expire: number; conservativeConflicts: number }>;
  costAdjusted: false;
  executionAuthority: 'NONE';
  financialMutationAllowed: false;
  liveOrderAllowed: false;
  privateTradingApiAllowed: false;
  profitabilityClaimAllowed: false;
}>;

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function positiveInteger(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) > 0;
}

function immutableSha(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{40}$/iu.test(value);
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function parseTime(value: string, label: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) throw new Error(`${label} must be a valid ISO timestamp`);
  return parsed;
}

function parseTimeOrNull(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function marketFromCard(card: ScannerSignalCard): SignalPerformanceMarket | null {
  const market = String(card.market ?? '').toUpperCase();
  if (card.assetClass === 'coin_spot') return 'CRYPTO_SPOT';
  if (card.assetClass === 'coin_futures') return 'CRYPTO_FUTURES';
  if (card.assetClass !== 'stock') return null;
  if (market === 'KR' || market === 'KR_STOCK') return 'KR_STOCK';
  if (market === 'US' || market === 'US_STOCK') return 'US_STOCK';
  return null;
}

function directionFromCard(card: ScannerSignalCard, market: SignalPerformanceMarket): SignalPerformanceDirection | null {
  const action = card.action;
  if (market === 'CRYPTO_FUTURES') return action === 'LONG' || action === 'SHORT' ? action : null;
  return action === 'BUY' || action === 'SELL' ? action : null;
}

function horizonFromMode(mode: ScannerStrategyMode | undefined): SignalPerformanceHorizon | null {
  if (mode === 'scalping') return 'SCALP';
  if (mode === 'swing') return 'SWING';
  if (mode === 'position') return 'POSITION';
  return null;
}

function regimeFromCard(card: ScannerSignalCard): SignalMarketRegime {
  switch (card.backtestQuality?.regime) {
    case 'Strong Bull':
    case 'Bull': return 'UPTREND';
    case 'Bear': return 'DOWNTREND';
    case 'Sideways': return 'SIDEWAYS';
    case 'High Volatility': return 'HIGH_VOL';
    case 'Low Volatility': return 'LOW_VOL';
    default: return 'UNKNOWN';
  }
}

function directionSign(direction: SignalPerformanceDirection): 1 | -1 {
  return direction === 'BUY' || direction === 'LONG' ? 1 : -1;
}

function priceStructureValid(entry: number, stop: number, target1: number, target2: number | null, direction: SignalPerformanceDirection): boolean {
  const sign = directionSign(direction);
  if ((target1 - entry) * sign <= 0 || (stop - entry) * sign >= 0) return false;
  if (target2 != null && (target2 - target1) * sign <= 0) return false;
  return true;
}

function decision(status: ForwardObservationDecisionStatus, blockers: string[], observation: ForwardRecommendationObservation | null = null): ForwardObservationDecision {
  return Object.freeze({
    schemaVersion: 'forward-recommendation-observer-decision-v2',
    status,
    blockers: Object.freeze([...new Set(blockers)]),
    observation,
    executionAuthority: 'NONE',
    financialMutationAllowed: false,
    liveOrderAllowed: false,
    privateTradingApiAllowed: false,
    orderSubmitted: false,
    exchangeRequestSent: false,
    profitabilityClaimAllowed: false,
  });
}

export function forwardObservationIdentityKey(identity: ForwardObservationIdentity): string {
  return [
    identity.strategyId,
    identity.strategyVersion,
    identity.parameterHash,
    identity.researchCodeSha.toLowerCase(),
    identity.market,
    identity.symbol,
    identity.timeframe,
    String(identity.horizon),
    identity.direction,
  ].join('|');
}

/**
 * [2026-12-24 대표 승인] Profit Gate 보정 집계 단위.
 * 관찰 신원(researchCodeSha·symbol 포함)은 관찰 1건의 증거 이력으로 그대로 남기되,
 * 보정표본은 '전략 버전·파라미터·시장·시간봉·보유기간·방향'이 같은 관찰끼리 묶는다.
 * 이유(실측): 보정 소비처는 종목별·배포 SHA별로 30표본을 요구했는데, S/A 강신호는
 * 하루에 0~7건 수준이라 종목 단위 30표본과 SHA가 바뀔 때마다 0으로 리셋되는 구조에서는
 * 보정이 영원히 READY가 되지 않았다. 전략 로직 버전(strategyVersion)과 파라미터
 * 해시(parameterHash)가 같으면 다른 종목·다른 배포 SHA의 정산 결과도 같은 분포로 본다.
 */
export type ForwardCalibrationIdentityScope = 'EXACT_OBSERVATION_IDENTITY' | 'STRATEGY_PARAMETERS_POOL';

export function forwardCalibrationIdentityKey(identity: ForwardObservationIdentity): string {
  return [
    identity.strategyId,
    identity.strategyVersion,
    identity.parameterHash,
    identity.market,
    identity.timeframe,
    String(identity.horizon),
    identity.direction,
  ].join('|');
}

function observationId(snapshot: SignalSnapshot, identity: ForwardObservationIdentity): string {
  return createHash('sha256')
    .update([
      FORWARD_OBSERVATION_SOURCE,
      snapshot.signalId,
      snapshot.timestamp,
      forwardObservationIdentityKey(identity),
    ].join('|'))
    .digest('hex');
}

export function prepareForwardRecommendationObservation(input: {
  card: ScannerSignalCard;
  strategyIdentity: ForwardObservationIdentity;
  dataTimestamp: string;
  dataMaxAgeMs: number;
  publicDataOnly: boolean;
}): ForwardObservationDecision {
  const { card } = input;
  // [2026-12-24 대표 승인] 입장 판정은 데이터 무결성만 본다(신원·신선도·시각·가격계획).
  // 등급(S/A/B/C/D)과 강신호 여부는 입장 조건이 아니라 기록 특징이다.
  // 살아 있지 않은(종료된) 신호만 새 관찰 대상에서 뺀다.
  if (TERMINAL_SIGNAL_STATES.has(card.signalState)) {
    return decision('NO_TRADE', ['SCANNER_SIGNAL_TERMINAL_STATE']);
  }

  const blockers: string[] = [];
  const market = marketFromCard(card);
  if (!market) blockers.push('MARKET_UNSUPPORTED');
  const direction = market ? directionFromCard(card, market) : null;
  if (!direction) blockers.push('EXPLICIT_ACTION_REQUIRED');
  const performanceHorizon = horizonFromMode(card.strategyMode);
  if (!performanceHorizon) blockers.push('STRATEGY_HORIZON_REQUIRED');

  const identity = input.strategyIdentity;
  if (!identity || typeof identity !== 'object') blockers.push('CANONICAL_STRATEGY_IDENTITY_REQUIRED');
  if (!nonEmpty(identity?.strategyId)) blockers.push('STRATEGY_ID_REQUIRED');
  if (!nonEmpty(identity?.strategyVersion)) blockers.push('STRATEGY_VERSION_REQUIRED');
  if (!nonEmpty(identity?.parameterHash)) blockers.push('PARAMETER_HASH_REQUIRED');
  if (!immutableSha(identity?.researchCodeSha)) blockers.push('IMMUTABLE_RESEARCH_SHA_REQUIRED');
  if (!nonEmpty(identity?.symbol)) blockers.push('IDENTITY_SYMBOL_REQUIRED');
  if (!nonEmpty(identity?.timeframe)) blockers.push('TIMEFRAME_REQUIRED');
  if (!positiveInteger(identity?.horizon)) blockers.push('CANONICAL_HORIZON_REQUIRED');
  if (market && identity?.market !== market) blockers.push('MARKET_MISMATCH');
  if (nonEmpty(card.symbol) && identity?.symbol !== card.symbol) blockers.push('SYMBOL_MISMATCH');
  if (direction && identity?.direction !== direction) blockers.push('DIRECTION_MISMATCH');

  if (!positiveInteger(input.dataMaxAgeMs)) blockers.push('DATA_MAX_AGE_REQUIRED');
  if (input.publicDataOnly !== true) blockers.push('PUBLIC_DATA_AUTHORITY_REQUIRED');
  if (!nonEmpty(card.signalId) || !nonEmpty(card.symbol)) blockers.push('SIGNAL_IDENTITY_REQUIRED');
  if (!Array.isArray(card.dataSources) || card.dataSources.length === 0 || card.dataSources.some((source) => !nonEmpty(source))) blockers.push('DATA_PROVENANCE_REQUIRED');
  if (card.dataState !== 'complete') blockers.push('DATA_STATE_NOT_COMPLETE');
  if (card.dataQuality?.state === 'DATA_UNTRUSTED' || card.dataQuality?.strongSignalAllowed === false) blockers.push('DATA_QUALITY_BLOCKED');

  const observedAtMs = parseTimeOrNull(card.observedAt);
  const dataTimestampMs = parseTimeOrNull(input.dataTimestamp);
  const expiresAtMs = parseTimeOrNull(card.expiresAt);
  if (observedAtMs == null) blockers.push('SIGNAL_OBSERVED_AT_REQUIRED');
  if (dataTimestampMs == null) blockers.push('DATA_TIMESTAMP_REQUIRED');
  if (expiresAtMs == null) blockers.push('SIGNAL_EXPIRY_REQUIRED');
  if (observedAtMs != null && dataTimestampMs != null) {
    if (dataTimestampMs > observedAtMs) blockers.push('LOOKAHEAD_DATA_TIMESTAMP');
    else if (positiveInteger(input.dataMaxAgeMs) && observedAtMs - dataTimestampMs > input.dataMaxAgeMs) blockers.push('DATA_EVIDENCE_STALE');
  }
  if (observedAtMs != null && expiresAtMs != null && expiresAtMs <= observedAtMs) blockers.push('INVALID_SIGNAL_EXPIRY');

  const entry = card.price;
  const stop = card.pricePlan?.stopLoss;
  const target1 = card.pricePlan?.targets?.[0];
  const target2 = card.pricePlan?.targets?.[1] ?? null;
  if (!positive(entry)) blockers.push('REFERENCE_PRICE_REQUIRED');
  if (!positive(stop)) blockers.push('STOP_LOSS_REQUIRED');
  if (!positive(target1)) blockers.push('TARGET1_REQUIRED');
  if (target2 != null && !positive(target2)) blockers.push('TARGET2_INVALID');
  if (positive(entry) && positive(stop) && positive(target1) && direction
    && !priceStructureValid(entry, stop, target1, positive(target2) ? target2 : null, direction)) {
    blockers.push('PRICE_PLAN_DIRECTION_MISMATCH');
  }
  if (blockers.length > 0 || !market || !direction || !performanceHorizon || !positive(entry) || !positive(stop) || !positive(target1)) {
    return decision('BLOCKED', blockers);
  }

  const canonicalIdentity: ForwardObservationIdentity = Object.freeze({
    strategyId: identity.strategyId,
    strategyVersion: identity.strategyVersion,
    parameterHash: identity.parameterHash,
    researchCodeSha: identity.researchCodeSha.toLowerCase(),
    market: identity.market,
    symbol: identity.symbol,
    timeframe: identity.timeframe,
    horizon: identity.horizon,
    direction: identity.direction,
  });

  const snapshot = createImmutableSignalSnapshot({
    signalId: card.signalId,
    timestamp: card.observedAt,
    market,
    symbol: card.symbol,
    symbolName: nonEmpty(card.name) ? card.name : null,
    strategyHorizon: performanceHorizon,
    direction,
    signalScore: card.score,
    displayConfidence: finiteOrNull(card.confidence),
    referencePrice: entry,
    entryPrice: entry,
    stopLoss: stop,
    target1,
    target2: positive(target2) ? target2 : null,
    riskReward: finiteOrNull(card.pricePlan.riskReward),
    timeframes: [canonicalIdentity.timeframe],
    strategyProfileVersion: canonicalIdentity.strategyVersion,
    indicatorSnapshot: {
      matched: [...card.matched],
      notMatched: [...card.notMatched],
      unverified: [...card.unverified],
    },
    indicatorScores: card.quantScore ? { ...card.quantScore } : {},
    patternSnapshot: {},
    volumeContext: { volume: finiteOrNull(card.volume), tradingValue: finiteOrNull(card.tradingValue) },
    volatilityContext: { volatilityPercent: finiteOrNull(card.volatilityPercent) },
    trendContext: { direction: card.direction, action: card.action ?? null },
    marketRegime: regimeFromCard(card),
    liquidityContext: { liquidity: finiteOrNull(card.liquidity), spreadPercent: finiteOrNull(card.spreadPercent) },
    aiValidatorResult: card.aiValidation ? { ...card.aiValidation } : null,
    riskEngineResult: { riskScore: finiteOrNull(card.riskScore), riskLevel: card.riskLevel },
    dataProvenance: [...card.dataSources],
    dataTimestamp: input.dataTimestamp,
  });

  const observation: ForwardRecommendationObservation = Object.freeze({
    schemaVersion: 'forward-recommendation-observation-v2',
    observationId: observationId(snapshot, canonicalIdentity),
    source: FORWARD_OBSERVATION_SOURCE,
    status: 'PENDING',
    identity: canonicalIdentity,
    signalGrade: card.signalGrade ?? 'U',
    strongSignalEligible: card.strongSignalEligible === true,
    expiresAt: card.expiresAt,
    dataTimestamp: input.dataTimestamp,
    dataMaxAgeMs: input.dataMaxAgeMs,
    publicDataOnly: true,
    snapshot,
    outcome: null,
    settledAt: null,
    executionAuthority: 'NONE',
    simulatedOnly: true,
    financialMutationAllowed: false,
    liveOrderAllowed: false,
    privateTradingApiAllowed: false,
    orderSubmitted: false,
    exchangeRequestSent: false,
    profitabilityClaimAllowed: false,
  });
  return decision('OBSERVATION_READY', [], observation);
}

function advanceResult(status: ForwardObservationAdvance['status'], observation: ForwardRecommendationObservation, blockers: string[] = []): ForwardObservationAdvance {
  return Object.freeze({
    schemaVersion: 'forward-recommendation-observer-advance-v2',
    status,
    blockers: Object.freeze([...new Set(blockers)]),
    observation,
    executionAuthority: 'NONE',
    financialMutationAllowed: false,
    liveOrderAllowed: false,
    privateTradingApiAllowed: false,
    orderSubmitted: false,
    exchangeRequestSent: false,
  });
}

function assertObservationEnvelope(observation: ForwardRecommendationObservation): void {
  if (observation.schemaVersion !== 'forward-recommendation-observation-v2') throw new Error('FORWARD_OBSERVATION_SCHEMA_UNSUPPORTED');
  if (observation.source !== FORWARD_OBSERVATION_SOURCE) throw new Error('FORWARD_OBSERVATION_SOURCE_MISMATCH');
  if (observation.publicDataOnly !== true) throw new Error('FORWARD_OBSERVATION_PUBLIC_DATA_REQUIRED');
  if (!nonEmpty(observation.identity.strategyId)
    || !nonEmpty(observation.identity.strategyVersion)
    || !nonEmpty(observation.identity.parameterHash)
    || !immutableSha(observation.identity.researchCodeSha)
    || !nonEmpty(observation.identity.symbol)
    || !nonEmpty(observation.identity.timeframe)
    || !positiveInteger(observation.identity.horizon)) {
    throw new Error('FORWARD_OBSERVATION_LINEAGE_INVALID');
  }
  if (observation.executionAuthority !== 'NONE'
    || observation.financialMutationAllowed !== false
    || observation.liveOrderAllowed !== false
    || observation.privateTradingApiAllowed !== false
    || observation.orderSubmitted !== false
    || observation.exchangeRequestSent !== false) {
    throw new Error('FORWARD_OBSERVATION_SAFETY_ENVELOPE_INVALID');
  }
  const snapshot = observation.snapshot;
  if (snapshot.market !== observation.identity.market
    || snapshot.symbol !== observation.identity.symbol
    || snapshot.direction !== observation.identity.direction
    || snapshot.strategyProfileVersion !== observation.identity.strategyVersion
    || snapshot.timeframes[0] !== observation.identity.timeframe
    || observation.observationId !== observationId(snapshot, observation.identity)) {
    throw new Error('FORWARD_OBSERVATION_SNAPSHOT_IDENTITY_MISMATCH');
  }
}

export function advanceForwardRecommendationObservation(input: {
  observation: ForwardRecommendationObservation;
  bars: readonly SignalOutcomeBar[];
  evaluatedAt: string;
  evidenceCompleteThrough: string;
}): ForwardObservationAdvance {
  assertObservationEnvelope(input.observation);
  if (input.observation.status === 'SETTLED') return advanceResult('REPLAYED', input.observation);

  const evaluatedAtMs = parseTime(input.evaluatedAt, 'evaluatedAt');
  const expiresAtMs = parseTime(input.observation.expiresAt, 'expiresAt');
  const completeThroughMs = parseTime(input.evidenceCompleteThrough, 'evidenceCompleteThrough');
  const expired = evaluatedAtMs >= expiresAtMs;
  const cutoffMs = expired ? expiresAtMs : evaluatedAtMs;
  const cutoffIso = new Date(cutoffMs).toISOString();

  const outcome = evaluateSignalOutcome({
    snapshot: input.observation.snapshot,
    bars: input.bars,
    evaluationHorizon: `${input.observation.snapshot.strategyHorizon}:${input.observation.identity.timeframe}:H${input.observation.identity.horizon}`,
    evaluatedAt: cutoffIso,
    expiredWhenNoDecisiveHit: expired,
  });

  if (outcome.usableBars === 0) return advanceResult('PENDING', input.observation, ['FUTURE_BARS_REQUIRED']);
  if (completeThroughMs < cutoffMs) return advanceResult('PENDING', input.observation, ['FUTURE_EVIDENCE_INCOMPLETE']);

  const decisive = outcome.target1Hit || outcome.stopLossHit;
  if (!decisive && !expired) return advanceResult('PENDING', input.observation);
  if (!decisive && expired && outcome.outcome !== 'EXPIRED') {
    throw new Error('FORWARD_OBSERVATION_EXPIRY_CLASSIFICATION_MISMATCH');
  }

  const settled: ForwardRecommendationObservation = Object.freeze({
    ...input.observation,
    status: 'SETTLED',
    outcome: Object.freeze({ ...outcome }),
    settledAt: cutoffIso,
  });
  return advanceResult('SETTLED', settled);
}

function mean(values: number[]): number | null {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function barrierReturn(snapshot: SignalSnapshot, price: number): number {
  return ((price - snapshot.entryPrice) / snapshot.entryPrice) * directionSign(snapshot.direction);
}

export function buildForwardObservationProfitCalibration(
  observations: readonly ForwardRecommendationObservation[],
  minimumSampleSize = FORWARD_OBSERVATION_MINIMUM_SAMPLE_SIZE,
  options: Readonly<{ identityScope?: ForwardCalibrationIdentityScope }> = {},
): ForwardObservationProfitCalibration {
  if (!Number.isInteger(minimumSampleSize) || minimumSampleSize < 1) throw new Error('minimumSampleSize must be a positive integer');
  const scope = options.identityScope ?? 'EXACT_OBSERVATION_IDENTITY';
  if (scope !== 'EXACT_OBSERVATION_IDENTITY' && scope !== 'STRATEGY_PARAMETERS_POOL') {
    throw new Error('FORWARD_OBSERVATION_IDENTITY_SCOPE_INVALID');
  }
  const settled = observations.filter((row) => row.status === 'SETTLED' && row.outcome != null);
  settled.forEach(assertObservationEnvelope);
  const identity = settled[0]?.identity ?? null;
  if (identity) {
    const keyOf = scope === 'STRATEGY_PARAMETERS_POOL' ? forwardCalibrationIdentityKey : forwardObservationIdentityKey;
    const expected = keyOf(identity);
    if (settled.some((row) => keyOf(row.identity) !== expected)) {
      throw new Error('FORWARD_OBSERVATION_IDENTITY_MIXING_FORBIDDEN');
    }
  }

  const tp: ForwardRecommendationObservation[] = [];
  const sl: ForwardRecommendationObservation[] = [];
  const expire: ForwardRecommendationObservation[] = [];
  let conservativeConflicts = 0;
  for (const row of settled) {
    const outcome = row.outcome!;
    if (outcome.conservativeIntrabarConflict) conservativeConflicts += 1;
    if (outcome.target1Hit && !outcome.stopLossHit && outcome.outcome === 'WIN') tp.push(row);
    else if (outcome.stopLossHit && outcome.outcome === 'LOSS') sl.push(row);
    else if (!outcome.target1Hit && !outcome.stopLossHit && outcome.outcome === 'EXPIRED') expire.push(row);
    else throw new Error('FORWARD_OBSERVATION_OUTCOME_UNCLASSIFIED');
  }

  const sampleSize = settled.length;
  let status: ForwardCalibrationStatus = sampleSize === 0
    ? 'NOT_EVIDENCED'
    : sampleSize < minimumSampleSize
      ? 'INSUFFICIENT_SAMPLE'
      : tp.length === 0 || sl.length === 0 || expire.length === 0
        ? 'INCOMPLETE_OUTCOME_CLASSES'
        : 'READY';

  let probabilities: ForwardObservationProfitCalibration['probabilities'] = Object.freeze({ tp: null, sl: null, expire: null });
  let returns: ForwardObservationProfitCalibration['returns'] = Object.freeze({ target: null, stop: null, expire: null });
  if (status === 'READY') {
    const targetReturns = tp.map((row) => barrierReturn(row.snapshot, row.snapshot.target1!));
    const stopReturns = sl.map((row) => barrierReturn(row.snapshot, row.snapshot.stopLoss!));
    const expireReturns = expire.map((row) => row.outcome?.returnPercent)
      .filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
      .map((value) => value / 100);
    const target = mean(targetReturns);
    const stop = mean(stopReturns);
    const expiredReturn = expireReturns.length === expire.length ? mean(expireReturns) : null;
    if (target == null || stop == null || expiredReturn == null || !(target > 0) || !(stop < 0)) {
      status = 'INCOMPLETE_OUTCOME_CLASSES';
    } else {
      probabilities = Object.freeze({ tp: tp.length / sampleSize, sl: sl.length / sampleSize, expire: expire.length / sampleSize });
      returns = Object.freeze({ target, stop, expire: expiredReturn });
    }
  }

  return Object.freeze({
    schemaVersion: 'forward-recommendation-profit-calibration-v2',
    source: FORWARD_OBSERVATION_SOURCE,
    status,
    identity,
    calibration: Object.freeze({ status, sampleSize, tpFirstCount: tp.length }),
    probabilities,
    returns,
    counts: Object.freeze({ tp: tp.length, sl: sl.length, expire: expire.length, conservativeConflicts }),
    costAdjusted: false,
    executionAuthority: 'NONE',
    financialMutationAllowed: false,
    liveOrderAllowed: false,
    privateTradingApiAllowed: false,
    profitabilityClaimAllowed: false,
  });
}
