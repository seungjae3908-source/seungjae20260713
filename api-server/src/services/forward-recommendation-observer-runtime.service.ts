import {
  FORWARD_OBSERVATION_SOURCE,
  advanceForwardRecommendationObservation,
  buildForwardObservationProfitCalibration,
  forwardCalibrationIdentityKey,
  forwardObservationIdentityKey,
  prepareForwardRecommendationObservation,
  type ForwardObservationIdentity,
  type ForwardObservationProfitCalibration,
  type ForwardRecommendationObservation,
} from './forward-recommendation-observer.service';
import {
  buildForwardCalibrationGrossEdgeEvidence,
  type ForwardGrossEdgeEvidence,
} from './forward-calibration-gross-edge.service';
import type { ScannerResponse, ScannerSignalCard } from './scanner-signal.types';
import type { SignalOutcomeBar } from './signal-performance-learning.service';

export const FORWARD_OBSERVER_RUNTIME_SCHEMA_VERSION = 1 as const;
export const FORWARD_OBSERVER_DEFAULT_TIMEFRAME = '60m' as const;
export const FORWARD_OBSERVER_SPOT_TIMEFRAME = '4H' as const;
export type ForwardObserverTimeframe = typeof FORWARD_OBSERVER_DEFAULT_TIMEFRAME | typeof FORWARD_OBSERVER_SPOT_TIMEFRAME;
export const FORWARD_OBSERVER_DATA_MAX_AGE_MS = 90 * 60 * 1000;
/** 캔들 시가 기준 근거 시각에 허용하는 추가 여유(발행 지연 + 한 봉 지연). */
export const FORWARD_OBSERVER_EVIDENCE_GRACE_MS = 15 * 60 * 1000;
const FORWARD_OBSERVER_TIMEFRAME_INTERVAL_MS: Readonly<Record<string, number>> = Object.freeze({
  '1m': 60_000,
  '3m': 3 * 60_000,
  '5m': 5 * 60_000,
  '15m': 15 * 60_000,
  '30m': 30 * 60_000,
  '60m': 60 * 60_000,
  '1H': 60 * 60_000,
  '4H': 4 * 60 * 60_000,
  '1D': 24 * 60 * 60_000,
  '1W': 7 * 24 * 60 * 60_000,
});

/**
 * 근거(evidence.observedAt)는 '마지막 완성봉의 시가'다. 완성봉 시가는 스캔
 * 시각보다 구조적으로 (1~2)×주기만큼 과거가 된다. 예를 들어 60m 봉은 열림
 * 시각이 최대 120분 전이 될 수 있으므로 90분 고정 기준을 그대로 쓰면 정상
 * 데이터도 상시 DATA_EVIDENCE_STALE로 막힌다. 데이터 신선도 원칙을 유지하되
 * 시간봉 주기만큼 여유를 인정한다(상위 품질 게이트의 3×주기 스테일 기준보다는
 * 여전히 엄격하다).
 */
export function forwardObserverDataMaxAgeMs(timeframe: string | null | undefined): number {
  const key = typeof timeframe === 'string' ? timeframe.trim() : '';
  const interval = Object.prototype.hasOwnProperty.call(FORWARD_OBSERVER_TIMEFRAME_INTERVAL_MS, key)
    ? FORWARD_OBSERVER_TIMEFRAME_INTERVAL_MS[key]
    : null;
  if (interval == null) return FORWARD_OBSERVER_DATA_MAX_AGE_MS;
  return Math.max(FORWARD_OBSERVER_DATA_MAX_AGE_MS, interval * 2 + FORWARD_OBSERVER_EVIDENCE_GRACE_MS);
}

export type ForwardObserverLaneId = 'KR_SWING_60M' | 'US_SWING_60M' | 'SPOT_SWING_4H' | 'FUTURES_SWING_60M';
export type ForwardObserverMarket = 'KR_STOCK' | 'US_STOCK' | 'CRYPTO_SPOT' | 'CRYPTO_FUTURES';

export type ForwardObserverLane = Readonly<{
  id: ForwardObserverLaneId;
  market: ForwardObserverMarket;
  scannerMarket: 'KR' | 'US' | 'spot' | 'futures';
  batchSize: number;
  timeframe: ForwardObserverTimeframe;
}>;

export const FORWARD_OBSERVER_LANES: readonly ForwardObserverLane[] = Object.freeze([
  { id: 'KR_SWING_60M', market: 'KR_STOCK', scannerMarket: 'KR', batchSize: 20, timeframe: FORWARD_OBSERVER_DEFAULT_TIMEFRAME },
  { id: 'US_SWING_60M', market: 'US_STOCK', scannerMarket: 'US', batchSize: 20, timeframe: FORWARD_OBSERVER_DEFAULT_TIMEFRAME },
  { id: 'SPOT_SWING_4H', market: 'CRYPTO_SPOT', scannerMarket: 'spot', batchSize: 20, timeframe: FORWARD_OBSERVER_SPOT_TIMEFRAME },
  // [2026-12-24] 공개 선물 스캐너는 한 번에 최대 40종목(MAX_BATCH_SIZE)까지 처리한다.
  // S/A 강신호가 하루 0~7건 수준이라 10종목 창으로는 관찰 표본이 거의 쌓이지 않았다.
  { id: 'FUTURES_SWING_60M', market: 'CRYPTO_FUTURES', scannerMarket: 'futures', batchSize: 40, timeframe: FORWARD_OBSERVER_DEFAULT_TIMEFRAME },
]);

export type ForwardObserverRuntimeState = {
  schemaVersion: typeof FORWARD_OBSERVER_RUNTIME_SCHEMA_VERSION;
  researchCodeSha: string;
  createdAt: string;
  updatedAt: string;
  cursors: Record<ForwardObserverLaneId, number>;
  observations: ForwardRecommendationObservation[];
  safety: {
    publicDataOnly: true;
    artifactOnly: true;
    executionAuthority: 'NONE';
    financialMutationAllowed: false;
    liveOrderAllowed: false;
    privateTradingApiAllowed: false;
    profitabilityClaimAllowed: false;
  };
};

export type ForwardObserverLaneSummary = {
  laneId: ForwardObserverLaneId;
  cursorBefore: number;
  cursorAfter: number;
  scannerOutcome: string;
  scannedCards: number;
  readyObservations: number;
  noTrade: number;
  blocked: number;
  blockers: Record<string, number>;
  /** [2026-12-24 대표 승인] 이 페이지에서 프로바이더가 응답하지 못한 종목 수(숨기지 않고 기록). */
  symbolFailures: number;
  failedSymbols: string[];
};

export type ForwardObserverRuntimeSummary = {
  schemaVersion: 1;
  researchCodeSha: string;
  generatedAt: string;
  coverage: {
    markets: ForwardObserverMarket[];
    strategies: ['SWING'];
    timeframes: ['60m', '4H'];
    fullStrategyCoverage: false;
  };
  counts: {
    total: number;
    pending: number;
    settled: number;
    settledThisCycle: number;
    createdThisCycle: number;
    replayedThisCycle: number;
  };
  lanes: ForwardObserverLaneSummary[];
  calibrations: ForwardObservationProfitCalibration[];
  grossEdgeEvidence: ForwardGrossEdgeEvidence[];
  settlementErrors: Array<{ observationId: string; code: string }>;
  safety: ForwardObserverRuntimeState['safety'];
};

export type ForwardObserverRuntimeDependencies = {
  scanLane(lane: ForwardObserverLane, cursor: number): Promise<ScannerResponse>;
  loadFutureBars(observation: ForwardRecommendationObservation): Promise<SignalOutcomeBar[]>;
  now(): Date;
};

type CanonicalPaperCandidate = Readonly<{
  signal?: Readonly<{
    signalId?: unknown;
    market?: unknown;
    symbol?: unknown;
    timeframe?: unknown;
    horizon?: unknown;
    direction?: unknown;
    signalDirection?: unknown;
    style?: unknown;
    strategyIdentity?: Readonly<{
      strategyId?: unknown;
      strategyVersion?: unknown;
      parameterHash?: unknown;
      researchCodeSha?: unknown;
    }>;
  }>;
  paperIdentity?: Readonly<{
    signalId?: unknown;
    strategyId?: unknown;
    strategyVersion?: unknown;
    parameterHash?: unknown;
    researchCodeSha?: unknown;
    market?: unknown;
    symbol?: unknown;
    timeframe?: unknown;
    horizon?: unknown;
    direction?: unknown;
    executionAuthority?: unknown;
  }>;
  executionAuthority?: unknown;
  liveOrderAllowed?: unknown;
  privateTradingApiAllowed?: unknown;
  orderSubmitted?: unknown;
  exchangeRequestSent?: unknown;
}>;

type ForwardObservableScannerCard = ScannerSignalCard & Readonly<{
  paperCandidate?: CanonicalPaperCandidate;
}>;

export type ForwardCanonicalIdentityResolution = Readonly<{
  identity: ForwardObservationIdentity | null;
  blockers: readonly string[];
}>;

const SAFETY = Object.freeze({
  publicDataOnly: true as const,
  artifactOnly: true as const,
  executionAuthority: 'NONE' as const,
  financialMutationAllowed: false as const,
  liveOrderAllowed: false as const,
  privateTradingApiAllowed: false as const,
  profitabilityClaimAllowed: false as const,
});

function exactSha(value: string): boolean {
  return /^[0-9a-f]{40}$/u.test(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function positiveInteger(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) > 0;
}

function iso(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

function paperIdentityMismatch(blockers: string[], field: string, actual: unknown, expected: unknown): void {
  if (actual !== expected) blockers.push(`PAPER_IDENTITY_${field}_MISMATCH`);
}

export function canonicalForwardStrategyIdentityFromCard(
  card: ScannerSignalCard,
  lane: ForwardObserverLane,
  researchCodeSha: string,
): ForwardCanonicalIdentityResolution {
  const blockers: string[] = [];
  const candidate = (card as ForwardObservableScannerCard).paperCandidate;
  if (!candidate || typeof candidate !== 'object') {
    return Object.freeze({ identity: null, blockers: Object.freeze(['CANONICAL_PAPER_CANDIDATE_REQUIRED']) });
  }

  if (candidate.executionAuthority != null && candidate.executionAuthority !== 'NONE') blockers.push('PAPER_CANDIDATE_EXECUTION_AUTHORITY_FORBIDDEN');
  if (candidate.liveOrderAllowed === true) blockers.push('PAPER_CANDIDATE_LIVE_ORDER_FORBIDDEN');
  if (candidate.privateTradingApiAllowed === true) blockers.push('PAPER_CANDIDATE_PRIVATE_API_FORBIDDEN');
  if (candidate.orderSubmitted === true) blockers.push('PAPER_CANDIDATE_REAL_ORDER_FORBIDDEN');
  if (candidate.exchangeRequestSent === true) blockers.push('PAPER_CANDIDATE_EXCHANGE_REQUEST_FORBIDDEN');

  const signal = candidate.signal;
  const strategy = signal?.strategyIdentity;
  if (!signal || typeof signal !== 'object') blockers.push('CANONICAL_PAPER_SIGNAL_REQUIRED');
  if (!strategy || typeof strategy !== 'object') blockers.push('CANONICAL_STRATEGY_IDENTITY_REQUIRED');

  const signalId = signal?.signalId;
  const market = signal?.market;
  const symbol = signal?.symbol;
  const timeframe = signal?.timeframe;
  const horizon = signal?.horizon;
  const direction = signal?.signalDirection ?? signal?.direction;
  const style = signal?.style;
  const strategyId = strategy?.strategyId;
  const strategyVersion = strategy?.strategyVersion;
  const parameterHash = strategy?.parameterHash;
  const strategyResearchSha = strategy?.researchCodeSha;

  if (!nonEmpty(signalId)) blockers.push('PAPER_SIGNAL_ID_REQUIRED');
  else if (signalId !== card.signalId) blockers.push('PAPER_SIGNAL_ID_MISMATCH');
  if (market !== lane.market) blockers.push('PAPER_MARKET_MISMATCH');
  if (!nonEmpty(symbol)) blockers.push('PAPER_SYMBOL_REQUIRED');
  else if (symbol !== card.symbol) blockers.push('PAPER_SYMBOL_MISMATCH');
  if (!nonEmpty(timeframe)) blockers.push('PAPER_TIMEFRAME_REQUIRED');
  else if (timeframe !== lane.timeframe) blockers.push('PAPER_TIMEFRAME_MISMATCH');
  if (!positiveInteger(horizon)) blockers.push('PAPER_HORIZON_REQUIRED');
  if (style != null && String(style).toUpperCase() !== 'SWING') blockers.push('PAPER_STRATEGY_STYLE_MISMATCH');
  if (!['BUY', 'SELL', 'LONG', 'SHORT'].includes(String(direction ?? ''))) blockers.push('PAPER_DIRECTION_REQUIRED');
  if (!nonEmpty(strategyId)) blockers.push('STRATEGY_ID_REQUIRED');
  if (!nonEmpty(strategyVersion)) blockers.push('STRATEGY_VERSION_REQUIRED');
  if (!nonEmpty(parameterHash)) blockers.push('PARAMETER_HASH_REQUIRED');
  if (!nonEmpty(strategyResearchSha) || !/^[0-9a-f]{40}$/iu.test(strategyResearchSha)) blockers.push('RESEARCH_CODE_SHA_REQUIRED');
  else if (strategyResearchSha.toLowerCase() !== researchCodeSha.toLowerCase()) blockers.push('RESEARCH_CODE_SHA_MISMATCH');

  if (blockers.length > 0
    || !nonEmpty(strategyId)
    || !nonEmpty(strategyVersion)
    || !nonEmpty(parameterHash)
    || !nonEmpty(strategyResearchSha)
    || !nonEmpty(symbol)
    || !nonEmpty(timeframe)
    || !positiveInteger(horizon)
    || !['BUY', 'SELL', 'LONG', 'SHORT'].includes(String(direction ?? ''))
    || market !== lane.market) {
    return Object.freeze({ identity: null, blockers: Object.freeze([...new Set(blockers)]) });
  }

  const identity: ForwardObservationIdentity = Object.freeze({
    strategyId,
    strategyVersion,
    parameterHash,
    researchCodeSha: strategyResearchSha.toLowerCase(),
    market: lane.market,
    symbol,
    timeframe,
    horizon,
    direction: direction as ForwardObservationIdentity['direction'],
  });

  const paper = candidate.paperIdentity;
  if (paper && typeof paper === 'object') {
    paperIdentityMismatch(blockers, 'SIGNAL_ID', paper.signalId, card.signalId);
    paperIdentityMismatch(blockers, 'STRATEGY_ID', paper.strategyId, identity.strategyId);
    paperIdentityMismatch(blockers, 'STRATEGY_VERSION', paper.strategyVersion, identity.strategyVersion);
    paperIdentityMismatch(blockers, 'PARAMETER_HASH', paper.parameterHash, identity.parameterHash);
    paperIdentityMismatch(blockers, 'MARKET', paper.market, identity.market);
    paperIdentityMismatch(blockers, 'SYMBOL', paper.symbol, identity.symbol);
    paperIdentityMismatch(blockers, 'TIMEFRAME', paper.timeframe, identity.timeframe);
    paperIdentityMismatch(blockers, 'HORIZON', paper.horizon, identity.horizon);
    paperIdentityMismatch(blockers, 'DIRECTION', paper.direction, identity.direction);
    const paperResearchSha = nonEmpty(paper.researchCodeSha) ? paper.researchCodeSha.toLowerCase() : paper.researchCodeSha;
    paperIdentityMismatch(blockers, 'RESEARCH_CODE_SHA', paperResearchSha, identity.researchCodeSha);
    if (paper.executionAuthority != null && paper.executionAuthority !== 'NONE') blockers.push('PAPER_IDENTITY_EXECUTION_AUTHORITY_FORBIDDEN');
  }

  return Object.freeze({
    identity: blockers.length === 0 ? identity : null,
    blockers: Object.freeze([...new Set(blockers)]),
  });
}

function assertObservationStateEnvelope(observation: ForwardRecommendationObservation, researchCodeSha: string): void {
  // [2026-12-24 대표 승인] 관찰 신원의 researchCodeSha 는 '그 관찰을 만든 코드 버전'의 이력이다.
  // 상태 파일 전체가 현재 SHA 와 같아야만 한다는 조건 탓에 배포마다 관찰·보정 표본이 0으로
  // 리셋됐다. 이제 형식(40자 hex)만 검증하고, 보정 집계는
  // forwardCalibrationIdentityKey(strategyVersion·parameterHash·시장·시간봉·보유기간·방향)로 묶는다.
  // researchCodeSha 인자는 호환을 위해 시그니처에 남긴다(현재 상태의 SHA).
  void researchCodeSha;
  if (observation.schemaVersion !== 'forward-recommendation-observation-v2'
    || observation.source !== FORWARD_OBSERVATION_SOURCE
    || !exactSha(observation.identity.researchCodeSha)
    || observation.publicDataOnly !== true
    || observation.simulatedOnly !== true
    || observation.executionAuthority !== 'NONE'
    || observation.financialMutationAllowed !== false
    || observation.liveOrderAllowed !== false
    || observation.privateTradingApiAllowed !== false
    || observation.orderSubmitted !== false
    || observation.exchangeRequestSent !== false
    || observation.profitabilityClaimAllowed !== false
    || observation.snapshot.executionAuthority !== 'NONE') {
    throw new Error('FORWARD_OBSERVER_OBSERVATION_SAFETY_ENVELOPE_INVALID');
  }
  if (observation.snapshot.market !== observation.identity.market
    || observation.snapshot.symbol !== observation.identity.symbol
    || observation.snapshot.direction !== observation.identity.direction
    || observation.snapshot.strategyProfileVersion !== observation.identity.strategyVersion
    || observation.snapshot.timeframes[0] !== observation.identity.timeframe) {
    throw new Error('FORWARD_OBSERVER_OBSERVATION_IDENTITY_MISMATCH');
  }
  if (observation.status === 'PENDING') {
    if (observation.outcome !== null || observation.settledAt !== null) throw new Error('FORWARD_OBSERVER_PENDING_STATE_INVALID');
  } else if (observation.status === 'SETTLED') {
    if (observation.outcome == null || iso(observation.settledAt) == null) throw new Error('FORWARD_OBSERVER_SETTLED_STATE_INVALID');
  } else {
    throw new Error('FORWARD_OBSERVER_OBSERVATION_STATUS_INVALID');
  }
}

export function createForwardObserverRuntimeState(researchCodeSha: string, now = new Date()): ForwardObserverRuntimeState {
  const sha = researchCodeSha.trim().toLowerCase();
  if (!exactSha(sha)) throw new Error('FORWARD_OBSERVER_IMMUTABLE_RESEARCH_SHA_REQUIRED');
  const at = now.toISOString();
  return {
    schemaVersion: FORWARD_OBSERVER_RUNTIME_SCHEMA_VERSION,
    researchCodeSha: sha,
    createdAt: at,
    updatedAt: at,
    cursors: { KR_SWING_60M: 0, US_SWING_60M: 0, SPOT_SWING_4H: 0, FUTURES_SWING_60M: 0 },
    observations: [],
    safety: { ...SAFETY },
  };
}

export function validateForwardObserverRuntimeState(state: ForwardObserverRuntimeState, researchCodeSha: string): void {
  const sha = researchCodeSha.trim().toLowerCase();
  if (state.schemaVersion !== FORWARD_OBSERVER_RUNTIME_SCHEMA_VERSION) throw new Error('FORWARD_OBSERVER_STATE_SCHEMA_UNSUPPORTED');
  if (!exactSha(sha) || !exactSha(state.researchCodeSha)) throw new Error('FORWARD_OBSERVER_RESEARCH_SHA_MISMATCH');
  if (state.safety.publicDataOnly !== true || state.safety.artifactOnly !== true
    || state.safety.executionAuthority !== 'NONE' || state.safety.financialMutationAllowed !== false
    || state.safety.liveOrderAllowed !== false || state.safety.privateTradingApiAllowed !== false
    || state.safety.profitabilityClaimAllowed !== false) {
    throw new Error('FORWARD_OBSERVER_STATE_SAFETY_CONTRACT_VIOLATION');
  }
  for (const lane of FORWARD_OBSERVER_LANES) {
    const cursor = state.cursors[lane.id];
    if (!Number.isInteger(cursor) || cursor < 0) throw new Error('FORWARD_OBSERVER_CURSOR_INVALID');
  }
  const ids = new Set<string>();
  for (const observation of state.observations) {
    assertObservationStateEnvelope(observation, sha);
    if (ids.has(observation.observationId)) throw new Error('FORWARD_OBSERVER_DUPLICATE_STATE_ID');
    ids.add(observation.observationId);
  }
}

export function latestCardEvidenceTimestamp(card: ScannerSignalCard): string | null {
  const signalAt = Date.parse(card.observedAt);
  if (!Number.isFinite(signalAt)) return null;
  const matched = card.evidence.filter((item) => item.status === 'matched');
  if (matched.length === 0) return null;
  const values = matched.map((item) => iso(item.observedAt));
  if (values.some((value) => value == null)) return null;
  const timestamps = values as string[];
  if (timestamps.some((value) => Date.parse(value) > signalAt)) return null;
  timestamps.sort((left, right) => Date.parse(left) - Date.parse(right));
  return timestamps[0] ?? null;
}

function countBlocker(target: Record<string, number>, blocker: string): void {
  target[blocker] = (target[blocker] ?? 0) + 1;
}

function nextCursor(response: ScannerResponse): number {
  const next = response.universe.nextCursor;
  return Number.isInteger(next) && Number(next) >= 0 ? Number(next) : 0;
}

function scannerOutcome(response: ScannerResponse): string {
  if (typeof response.outcome === 'string') return response.outcome;
  if (response.cards.length > 0) return 'CANDIDATES_AVAILABLE';
  return response.dataState === 'complete' ? 'VALID_ZERO_SIGNAL' : `DATA_${response.dataState.toUpperCase()}`;
}

function symbolFailureRows(response: ScannerResponse) {
  return response.failures.filter((failure) => typeof failure.symbol === 'string' && failure.symbol.trim().length > 0 && failure.symbol !== '*');
}

function scannerResponseBlockers(response: ScannerResponse): string[] {
  const blockers: string[] = [];
  if (response.orderSubmitted !== false || response.exchangeRequestSent !== false) blockers.push('SCANNER_EXECUTION_SAFETY_VIOLATION');
  // [2026-12-24 대표 승인] 기록은 넓게, 거르는 것은 데이터가 고장 난 카드만.
  // 종목 단위 프로바이더 실패(예: KR 20종목 중 3종목 Yahoo 예산초과)는 그 종목만 빠질 뿐,
  // 나머지 카드는 각 카드 자체의 데이터 무결성 검사(dataState=complete, 근거 시각, 가격계획)를
  // 통과해야 관찰된다. 이전에는 한 종목 실패로 레인 전체(예: 9장)를 버려 KR 표본이 쌓이지 않았다.
  // 페이지 자체가 불완전한 경우(유니버스 부분/스테일, 전체 타임아웃/취소/중복, 출처 미상 실패,
  // 상태가 partial 외인 경우)는 편향 표본을 막기 위해 계속 레인 전체를 거부한다.
  // 빠진 종목은 요약(symbolFailures/failedSymbols)에 그대로 기록한다.
  if (response.dataState !== 'complete' && response.dataState !== 'partial') blockers.push('SCANNER_DATA_NOT_COMPLETE');
  if (response.execution.timedOut) blockers.push('SCANNER_TIMEOUT');
  if (response.execution.cancelled) blockers.push('SCANNER_CANCELLED');
  if (response.execution.duplicate) blockers.push('SCANNER_DUPLICATE_RESULT');
  if (response.universe.partial) blockers.push('SCANNER_UNIVERSE_PARTIAL');
  if (response.universe.stale) blockers.push('SCANNER_UNIVERSE_STALE');
  const symbolFailures = symbolFailureRows(response);
  const pageFailures = response.failures.filter((failure) => !(typeof failure.symbol === 'string' && failure.symbol.trim().length > 0) || failure.symbol === '*');
  if (pageFailures.length > 0) blockers.push('SCANNER_PAGE_FAILURE_PRESENT');
  // provider 오류 수가 종목 단위 실패로 설명되지 않으면 출처 미상으로 보고 막는다.
  if (response.execution.providerErrorCount > symbolFailures.length) blockers.push('SCANNER_PROVIDER_ERROR');
  return [...new Set(blockers)];
}

function settledObservationGroups(
  observations: readonly ForwardRecommendationObservation[],
): ForwardRecommendationObservation[][] {
  const groups = new Map<string, ForwardRecommendationObservation[]>();
  for (const observation of observations) {
    if (observation.status !== 'SETTLED') continue;
    const key = forwardObservationIdentityKey(observation.identity);
    const rows = groups.get(key) ?? [];
    rows.push(observation);
    groups.set(key, rows);
  }
  return [...groups.values()];
}

/**
 * [2026-12-24 대표 승인] 보정 집계는 '전략 파라미터 단위'로 묶는다.
 * 관찰 신원(종목·배포 SHA 포함)은 관찰 1건의 이력으로 그대로 남기고, 보정표본은
 * 전략버전·파라미터해시·시장·시간봉·보유기간·방향이 같은 정산 관찰을 합쳐 센다.
 * 종목당 30표본·SHA 일치 요구 구조에서는 표본이 영원히 30에 닿지 못했다.
 */
function calibrationGroups(observations: readonly ForwardRecommendationObservation[]): ForwardObservationProfitCalibration[] {
  const groups = new Map<string, ForwardRecommendationObservation[]>();
  for (const observation of observations) {
    if (observation.status !== 'SETTLED') continue;
    const key = forwardCalibrationIdentityKey(observation.identity);
    const rows = groups.get(key);
    if (rows) rows.push(observation);
    else groups.set(key, [observation]);
  }
  return [...groups.values()]
    .map((rows) => buildForwardObservationProfitCalibration(rows, undefined, { identityScope: 'STRATEGY_PARAMETERS_POOL' }));
}

export function buildForwardObserverRuntimeGrossEdgeEvidence(
  observations: readonly ForwardRecommendationObservation[],
  asOf: string,
): ForwardGrossEdgeEvidence[] {
  return settledObservationGroups(observations).map((rows) => {
    const calibration = buildForwardObservationProfitCalibration(rows);
    return buildForwardCalibrationGrossEdgeEvidence({ observations: rows, calibration, asOf });
  });
}

function futureOnlyBars(observation: ForwardRecommendationObservation, bars: SignalOutcomeBar[]): SignalOutcomeBar[] {
  const signalAt = Date.parse(observation.snapshot.timestamp);
  const seen = new Set<number>();
  return bars
    .filter((bar) => {
      const at = Date.parse(bar.timestamp);
      if (!Number.isFinite(at) || at <= signalAt || seen.has(at)) return false;
      if (![bar.high, bar.low, bar.close].every((value) => Number.isFinite(value) && value > 0)) return false;
      seen.add(at);
      return true;
    })
    .sort((left, right) => Date.parse(left.timestamp) - Date.parse(right.timestamp));
}

export async function runForwardRecommendationObserverCycle(input: {
  state: ForwardObserverRuntimeState;
  researchCodeSha: string;
  dependencies: ForwardObserverRuntimeDependencies;
}): Promise<{ state: ForwardObserverRuntimeState; summary: ForwardObserverRuntimeSummary }> {
  const researchCodeSha = input.researchCodeSha.trim().toLowerCase();
  validateForwardObserverRuntimeState(input.state, researchCodeSha);
  const now = input.dependencies.now();
  const evaluatedAt = now.toISOString();
  const settlementErrors: Array<{ observationId: string; code: string }> = [];
  let settledThisCycle = 0;
  let replayedThisCycle = 0;

  const observations: ForwardRecommendationObservation[] = [];
  for (const observation of input.state.observations) {
    if (observation.status === 'SETTLED') {
      observations.push(observation);
      continue;
    }
    try {
      const bars = futureOnlyBars(observation, await input.dependencies.loadFutureBars(observation));
      const evidenceCompleteThrough = bars.at(-1)?.timestamp ?? observation.snapshot.timestamp;
      const advanced = advanceForwardRecommendationObservation({ observation, bars, evaluatedAt, evidenceCompleteThrough });
      observations.push(advanced.observation);
      if (advanced.status === 'SETTLED') settledThisCycle += 1;
      if (advanced.status === 'REPLAYED') replayedThisCycle += 1;
    } catch (error) {
      observations.push(observation);
      settlementErrors.push({
        observationId: observation.observationId,
        code: error instanceof Error ? error.message.split(':')[0] : 'SETTLEMENT_FAILED',
      });
    }
  }

  const existingIds = new Set(observations.map((item) => item.observationId));
  const cursors = { ...input.state.cursors };
  const lanes: ForwardObserverLaneSummary[] = [];
  let createdThisCycle = 0;

  for (const lane of FORWARD_OBSERVER_LANES) {
    const cursorBefore = cursors[lane.id] ?? 0;
    let response: ScannerResponse;
    try {
      response = await input.dependencies.scanLane(lane, cursorBefore);
    } catch (error) {
      lanes.push({
        laneId: lane.id,
        cursorBefore,
        cursorAfter: cursorBefore,
        scannerOutcome: `SCAN_FAILURE:${error instanceof Error ? error.message.split(':')[0] : 'UNKNOWN'}`,
        scannedCards: 0,
        readyObservations: 0,
        noTrade: 0,
        blocked: 1,
        blockers: { SCAN_FAILURE: 1 },
        symbolFailures: 0,
        failedSymbols: [],
      });
      continue;
    }

    const responseBlockers = scannerResponseBlockers(response);
    if (responseBlockers.length > 0) {
      lanes.push({
        laneId: lane.id,
        cursorBefore,
        cursorAfter: cursorBefore,
        scannerOutcome: scannerOutcome(response),
        scannedCards: response.cards.length,
        readyObservations: 0,
        noTrade: 0,
        blocked: 1,
        blockers: Object.fromEntries(responseBlockers.map((blocker) => [blocker, 1])),
        symbolFailures: symbolFailureRows(response).length,
        failedSymbols: [...new Set(symbolFailureRows(response).map((failure) => failure.symbol))],
      });
      continue;
    }

    const candidateCursor = nextCursor(response);
    let holdCursorForIdentity = false;
    let readyObservations = 0;
    let noTrade = 0;
    let blocked = 0;
    const blockers: Record<string, number> = {};
    for (const card of response.cards) {
      const identityResolution = canonicalForwardStrategyIdentityFromCard(card, lane, researchCodeSha);
      if (!identityResolution.identity) {
        blocked += 1;
        holdCursorForIdentity = true;
        for (const blocker of identityResolution.blockers) countBlocker(blockers, blocker);
        continue;
      }

      const dataTimestamp = latestCardEvidenceTimestamp(card);
      if (!dataTimestamp) {
        blocked += 1;
        countBlocker(blockers, 'DATA_TIMESTAMP_FROM_MATCHED_EVIDENCE_REQUIRED');
        continue;
      }
      const decision = prepareForwardRecommendationObservation({
        card,
        strategyIdentity: identityResolution.identity,
        dataTimestamp,
        dataMaxAgeMs: forwardObserverDataMaxAgeMs(lane.timeframe),
        publicDataOnly: true,
      });
      if (decision.status === 'NO_TRADE') {
        noTrade += 1;
        for (const blocker of decision.blockers) countBlocker(blockers, blocker);
        continue;
      }
      if (decision.status === 'BLOCKED' || !decision.observation) {
        blocked += 1;
        for (const blocker of decision.blockers) countBlocker(blockers, blocker);
        continue;
      }
      readyObservations += 1;
      if (!existingIds.has(decision.observation.observationId)) {
        observations.push(decision.observation);
        existingIds.add(decision.observation.observationId);
        createdThisCycle += 1;
      } else {
        replayedThisCycle += 1;
      }
    }
    cursors[lane.id] = holdCursorForIdentity ? cursorBefore : candidateCursor;
    lanes.push({
      laneId: lane.id,
      cursorBefore,
      cursorAfter: cursors[lane.id],
      scannerOutcome: scannerOutcome(response),
      scannedCards: response.cards.length,
      readyObservations,
      noTrade,
      blocked,
      blockers,
      symbolFailures: symbolFailureRows(response).length,
      failedSymbols: [...new Set(symbolFailureRows(response).map((failure) => failure.symbol))],
    });
  }

  const state: ForwardObserverRuntimeState = {
    schemaVersion: FORWARD_OBSERVER_RUNTIME_SCHEMA_VERSION,
    researchCodeSha,
    createdAt: input.state.createdAt,
    updatedAt: evaluatedAt,
    cursors,
    observations,
    safety: { ...SAFETY },
  };
  validateForwardObserverRuntimeState(state, researchCodeSha);
  const settled = observations.filter((item) => item.status === 'SETTLED').length;
  const summary: ForwardObserverRuntimeSummary = {
    schemaVersion: 1,
    researchCodeSha,
    generatedAt: evaluatedAt,
    coverage: {
      markets: FORWARD_OBSERVER_LANES.map((lane) => lane.market),
      strategies: ['SWING'],
      timeframes: ['60m', '4H'],
      fullStrategyCoverage: false,
    },
    counts: {
      total: observations.length,
      pending: observations.length - settled,
      settled,
      settledThisCycle,
      createdThisCycle,
      replayedThisCycle,
    },
    lanes,
    calibrations: calibrationGroups(observations),
    grossEdgeEvidence: buildForwardObserverRuntimeGrossEdgeEvidence(observations, evaluatedAt),
    settlementErrors,
    safety: { ...SAFETY },
  };
  return { state, summary };
}
