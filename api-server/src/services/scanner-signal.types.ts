import type { AgentCommitteeResult } from '../research/agent-committee';
export type ScannerAssetClass = 'stock' | 'coin_spot' | 'coin_futures';
export type ScannerSignalDirection = 'LONG' | 'SHORT' | 'NEUTRAL';
export type ScannerTradeAction = 'BUY' | 'SELL' | 'LONG' | 'SHORT' | 'NONE';
export type ScannerStrategyMode = 'scalping' | 'swing' | 'position';
export type ScannerSignalGrade = 'S' | 'A' | 'B' | 'C' | 'D';
export type ScannerSignalState =
  | 'CANDIDATE'
  | 'CONFIRMED'
  | 'ARMED'
  | 'ENTRY_ZONE'
  | 'APPROVAL_PENDING'
  | 'APPROVED'
  | 'EXECUTING'
  | 'PARTIALLY_FILLED'
  | 'FILLED'
  | 'MANAGING'
  | 'CLOSED'
  | 'INVALIDATED'
  | 'EXPIRED'
  | 'REJECTED'
  | 'CANCELLED'
  | 'DETECTED'
  | 'WATCHING'
  | 'READY_FOR_APPROVAL'
  | 'WEAKENED';
export type ScannerEvidenceStatus = 'matched' | 'not_matched' | 'unverified';
export type ScannerDataState =
  | 'complete'
  | 'partial'
  | 'stale'
  | 'insufficient'
  | 'unavailable'
  | 'untrusted';

export type ScannerOutcomeCode =
  | 'CANDIDATES_AVAILABLE'
  | 'VALID_ZERO_SIGNAL'
  | 'UNIVERSE_EMPTY'
  | 'PROVIDER_FAILURE'
  | 'SYMBOL_MAPPING_FAILURE'
  | 'REQUEST_TIMEOUT'
  | 'DATA_QUALITY_REJECT'
  | 'FILTER_TOO_STRICT'
  | 'FRONTEND_RENDER_FAILURE';

export interface ScannerEvidence {
  key: string;
  label: string;
  status: ScannerEvidenceStatus;
  source: string;
  observedAt: string | null;
  reasons: string[];
}

export interface ScannerPricePlan {
  entryZone: { from: number; to: number } | null;
  invalidation: number | null;
  stopLoss: number | null;
  targets: number[];
  riskReward: number | null;
}

export interface ScannerDataQualitySummary {
  state: 'TRUSTED' | 'DEGRADED' | 'DATA_UNTRUSTED';
  score: number;
  strongSignalAllowed: boolean;
  issues: Array<{
    code:
      | 'STALE_TIMESTAMP'
      | 'FUTURE_TIMESTAMP'
      | 'OUT_OF_ORDER_CANDLE'
      | 'MISSING_CANDLE'
      | 'DUPLICATE_CANDLE'
      | 'INVALID_OHLC'
      | 'INVALID_VOLUME'
      | 'ABNORMAL_SPIKE'
      | 'SYMBOL_MISMATCH'
      | 'PROVIDER_DISAGREEMENT'
      | 'MARKET_CLOSED'
      | 'TRADING_HALT';
    severity: 'warning' | 'blocking';
    message: string;
  }>;
}

export interface ScannerQuantScoreBreakdown {
  technical: number;
  trend: number;
  momentum: number;
  volume: number;
  liquidity: number;
  volatility: number;
  marketRegime: number;
  risk: number;
}

export interface ScannerAiValidationSummary {
  status: 'NOT_RUN' | 'PASS' | 'PARTIAL' | 'VETO';
  provider: string | null;
  counterEvidence: string[];
  missingData: string[];
  risks: string[];
  explanation: string | null;
}

export interface ScannerBacktestQualitySummary {
  status: 'verified' | 'missing' | 'insufficient';
  researchFrom?: string;
  researchTo?: string;
  oosWinRate?: number | null;
  walkForwardWinRate?: number | null;
  expectancyPercent?: number | null;
  profitFactor?: number | null;
  maxDrawdownPercent?: number | null;
  tradeCount?: number | null;
  minimumTradeCount?: number | null;
  sharpe?: number | null;
  netReturnPercent?: number | null;
  regime?: 'Strong Bull' | 'Bull' | 'Sideways' | 'Bear' | 'High Volatility' | 'Low Volatility' | null;
  regimeScore?: number | null;
  oosStabilityScore?: number | null;
  costsIncluded?: boolean;
  slippageIncluded?: boolean;
  lookaheadGuarded?: boolean;
  survivorshipGuarded?: boolean;
  oos?: boolean;
  walkForward?: boolean;
  source?: string | null;
}

export interface ScannerCandidateRankingSummary {
  rank: number;
  score: number;
  relativeScore: number;
  relative: {
    tradingValuePercentile: number;
    momentumPercentile: number;
    trendPercentile: number;
    volumePercentile: number;
    volatilityPercentile: number;
  };
  watchCompletionPercent: number;
  watchReasons: string[];
  hardFilterPassed: boolean;
  hardFilterReasons: string[];
  /** 신호검색기 학습 보정(점수 구간별 ±) — 적용된 경우에만 값이 있다(null/미표기 = 보정 없음). */
  learningAdjustment?: number | null;
}

export interface ScannerSignalCard {
  signalId: string;
  assetClass: ScannerAssetClass;
  market: string;
  exchange: string | null;
  symbol: string;
  name: string;
  currency: string;
  assetType: string;
  listingStatus: 'LISTED' | 'UNKNOWN';
  price: number;
  changePercent: number | null;
  direction: ScannerSignalDirection;
  action?: ScannerTradeAction;
  signalState: ScannerSignalState;
  score: number;
  confidence: number;
  dataCompleteness: number;
  riskScore: number | null;
  riskLevel: 'LOW' | 'MEDIUM' | 'HIGH' | 'UNAVAILABLE';
  liquidity: number | null;
  volume: number | null;
  tradingValue: number | null;
  spreadPercent: number | null;
  volatilityPercent: number | null;
  /** 호가 수급 불균형(-1..+1, 양수=매수 잔량 우세). 관측용. */
  orderflowImbalance?: number | null;
  matched: string[];
  notMatched: string[];
  unverified: string[];
  evidence: ScannerEvidence[];
  pricePlan: ScannerPricePlan;
  dataState: ScannerDataState;
  dataSources: string[];
  observedAt: string;
  expiresAt: string;
  strongSignalEligible: boolean;
  warnings: string[];
  strategyMode?: ScannerStrategyMode;
  signalGrade?: ScannerSignalGrade;
  dataQuality?: ScannerDataQualitySummary;
  quantScore?: ScannerQuantScoreBreakdown;
  aiValidation?: ScannerAiValidationSummary;
  backtestQuality?: ScannerBacktestQualitySummary;
  candidateRanking?: ScannerCandidateRankingSummary;
  /** 신호 노이즈 필터(방향=1H·4H·1D 정렬, 진입=완료봉, 비용×3 목표폭) 결과. 관측용. */
  signalQuality?: ScannerSignalQualitySummary;
  /** 13인 연구위원회(의견 제출 → 상호 반박 → 합의 판정). 관측용. */
  agentCommittee?: AgentCommitteeResult;
}

export interface ScannerSignalQualitySummary {
  pass: boolean;
  action: 'ACTIONABLE' | 'WATCH';
  reasons: string[];
  htfScore: number;
  htfUsed: string[];
  htfNote: string;
  costBps: number;
  costComponents: string[];
  minTargetPct: number;
  targetPct: number | null;
  costMultiple: number | null;
  qualityScore: number;
  /** 거래량 평균 대비 배수(노이즈 필터 산출). 없으면 null — 랭킹 컨텍스트 보정에만 쓰인다. */
  volumeRatio?: number | null;
  /** 호가 수급 불균형(-1..+1, 양수=매수 잔량 우세). 없으면 null. */
  orderflowImbalance?: number | null;
  mlProbability: number | null;
  mlFilterActive: boolean;
  evaluatedAt: string;
  /** 적용된 우위 규칙 식별자(예: FUTURES_HTF). 없으면 null. */
  edgeRule?: string | null;
  /** 방향·HTF/검증 우위 규칙을 통과했는지 여부. */
  edgeConfirmed?: boolean;
  /** 전략 모드(단타/스윙/포지션)와 보유 지평·확률 요약 — 웹·텔레그램 공용. */
  strategyMode?: ScannerStrategyMode;
  horizonLabel?: string;
  horizonHours?: number | null;
  horizonNote?: string;
  horizonStats?: {
    sampleN: number;
    winRatePct: number | null;
    target1HitPct: number | null;
    stopPct: number | null;
    timeoutPct: number | null;
    netPct: number | null;
    verified: boolean;
    exitRule?: string;
    source: string;
  } | null;
}

export interface ScannerDiscoveryCard {
  signalId: string;
  assetClass: ScannerAssetClass;
  market: string;
  exchange: string | null;
  symbol: string;
  name: string;
  currency: string;
  assetType: string;
  price: number;
  changePercent: number | null;
  direction: Exclude<ScannerSignalDirection, 'NEUTRAL'>;
  score: number;
  confidence: number;
  dataCompleteness: number;
  riskScore: number | null;
  riskLevel: 'LOW' | 'MEDIUM' | 'HIGH' | 'UNAVAILABLE';
  liquidity: number | null;
  volume: number | null;
  tradingValue: number | null;
  spreadPercent: number | null;
  volatilityPercent: number | null;
  matched: string[];
  unverified: string[];
  dataState: ScannerDataState;
  dataSources: string[];
  observedAt: string;
  expiresAt: string;
  strategyMode?: ScannerStrategyMode;
  warnings: string[];
  discoveryOnly: true;
  paperEligible: false;
  autoTradeEligible: false;
  executionAuthority: 'NONE';
  tradingBlockers: string[];
}

export interface ScannerDiscoverySummary {
  status: 'DISCOVERY_CANDIDATES' | 'VALID_ZERO_DISCOVERY';
  candidateCount: number;
  returnedCount: number;
  limit: number;
  truncated: boolean;
  cards: readonly ScannerDiscoveryCard[];
  tradeReviewCount: number;
  executionAuthority: 'NONE';
  orderSubmissionAllowed: false;
  paperOrderAllowed: false;
  autoTradeAllowed: false;
}

export interface ScannerAlertCandidate {
  idempotencyKey: string;
  signalId: string;
  assetClass: ScannerAssetClass;
  market: string;
  symbol: string;
  direction: ScannerSignalDirection;
  action?: ScannerTradeAction;
  state: 'APPROVAL_PENDING' | 'READY_FOR_APPROVAL';
  entryZone: ScannerPricePlan['entryZone'];
  stopLoss: number | null;
  targets: number[];
  expiresAt: string;
  evidence: string[];
  orderSubmitted: false;
  exchangeRequestSent: false;
  /** 알림 하드 가드: B/C/D 등급 또는 노이즈 필터 탈락은 알림(텔레그램·인앱·팔로업) 금지. */
  signalGrade?: ScannerSignalGrade;
  signalQualityPass?: boolean;
}

export interface ScannerExecutionSummary {
  requestedCount: number;
  startedCount: number;
  completedCount: number;
  excludedCount: number;
  providerErrorCount: number;
  timeoutCount: number;
  partial: boolean;
  timedOut: boolean;
  cancelled: boolean;
  duplicate: boolean;
  elapsedMs: number;
  deadlineMs: number;
  itemTimeoutMs: number;
  maxConcurrency: number;
  providerAcceptedCount?: number;
  dataSuccessCount?: number;
  insufficientDataCount?: number;
  filteredByStrategyCount?: number;
  unsupportedCount?: number;
  staleCount?: number;
  hardFilterPassCount?: number;
  hardFilterRejectedCount?: number;
  softCandidateCount?: number;
  finalDisplayedCount?: number;
  sGradeCount?: number;
  aGradeCount?: number;
  bGradeCount?: number;
  backtestMissingCount?: number;
}

export interface ScannerFailure {
  symbol: string;
  reason: 'provider_error' | 'timeout' | 'invalid_data' | 'symbol_mapping';
  message: string;
}

export interface ScannerResponse {
  ok: true;
  requestId: string;
  assetClass: ScannerAssetClass;
  market: string;
  timeframe: string;
  cards: ScannerSignalCard[];
  discovery?: ScannerDiscoverySummary;
  alerts: ScannerAlertCandidate[];
  failures: ScannerFailure[];
  execution: ScannerExecutionSummary;
  universe: {
    rosterId?: string;
    totalCount: number;
    cursor: number;
    nextCursor: number | null;
    source: string;
    partial: boolean;
    stale: boolean;
    listingStatusCoverage: 'listed-or-unknown';
  };
  dataState: ScannerDataState;
  outcome?: ScannerOutcomeCode;
  message: string;
  generatedAt: string;
  orderSubmitted: false;
  exchangeRequestSent: false;
}

type ScannerOutcomeInput = Pick<ScannerResponse, 'cards' | 'failures' | 'execution' | 'universe' | 'dataState'>;

export function deriveScannerOutcome(input: ScannerOutcomeInput): ScannerOutcomeCode {
  if (input.cards.length > 0) return 'CANDIDATES_AVAILABLE';

  const mappingFailure = input.failures.some((failure) =>
    failure.reason === 'symbol_mapping'
    || /(?:symbol|ticker).*(?:map|normaliz|mismatch|invalid)|(?:map|normaliz).*(?:symbol|ticker)/i.test(failure.message));
  if (mappingFailure) return 'SYMBOL_MAPPING_FAILURE';

  if (input.execution.timedOut || input.execution.timeoutCount > 0) return 'REQUEST_TIMEOUT';

  const providerFailure = input.execution.providerErrorCount > 0
    || input.failures.some((failure) => failure.reason === 'provider_error')
    || input.dataState === 'unavailable';
  if (input.universe.totalCount === 0) {
    if (providerFailure || input.universe.source === 'unavailable') return 'PROVIDER_FAILURE';
    return 'UNIVERSE_EMPTY';
  }

  const dataSuccessCount = input.execution.dataSuccessCount
    ?? Math.max(0, input.execution.completedCount - (input.execution.insufficientDataCount ?? 0));
  if (providerFailure && dataSuccessCount === 0) return 'PROVIDER_FAILURE';

  const dataRejectCount = input.execution.insufficientDataCount
    ?? input.failures.filter((failure) => failure.reason === 'invalid_data').length;
  if (dataRejectCount > 0 && dataSuccessCount === 0) return 'DATA_QUALITY_REJECT';

  // An empty blocked/unfinished page is not evidence that no signal exists.
  // Keep provider/timeout/mapping reasons above, then distinguish missing
  // evidence from a fully verified zero-signal search.
  if (input.dataState !== 'complete' || input.universe.partial || input.universe.stale
    || input.execution.partial || input.execution.cancelled
    || input.execution.startedCount !== input.execution.requestedCount
    || input.execution.completedCount !== input.execution.requestedCount) return 'DATA_QUALITY_REJECT';

  const filterRejectCount = (input.execution.hardFilterRejectedCount ?? 0)
    + (input.execution.filteredByStrategyCount ?? 0);
  if (filterRejectCount > 0) return 'FILTER_TOO_STRICT';

  return 'VALID_ZERO_SIGNAL';
}

export function withScannerOutcome<T extends ScannerOutcomeInput>(response: T): T & { outcome: ScannerOutcomeCode } {
  return { ...response, outcome: deriveScannerOutcome(response) };
}
