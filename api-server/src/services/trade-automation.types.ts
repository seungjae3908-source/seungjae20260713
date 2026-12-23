export type TradingExchange = 'bitget' | 'upbit' | 'kiwoom' | 'toss';
export type StockBroker = 'kiwoom' | 'toss';
export type StockTradingAssetClass = 'domestic_stock' | 'us_stock';
export type TradingMode = 'approval' | 'automatic';
export type TradingAccountMode = 'paper' | 'mock' | 'live';
export type TradingSide = 'buy' | 'sell' | 'long' | 'short';
export type TradingOrderType = 'market' | 'limit';
export type TradingMarketRegime = 'bull' | 'bear' | 'sideways' | 'stress' | 'unknown';
export type TradingPilotStage = 'approval-20' | 'limited-50' | 'validated' | 'formula-ai-exception';
export type TradingAssetClass = 'domestic_stock' | 'us_stock' | 'crypto_spot' | 'crypto_futures';

export type TradingOrderState =
  | 'PLANNED'
  | 'APPROVAL_PENDING'
  | 'SUBMITTED'
  | 'ACCEPTED'
  | 'PARTIALLY_FILLED'
  | 'FILLED'
  | 'CANCEL_REQUESTED'
  | 'CANCELED'
  | 'REJECTED'
  | 'EXPIRED'
  | 'RECOVERY_REQUIRED';

export type TradingProtectionStatus =
  | 'NOT_REQUIRED'
  | 'PENDING'
  | 'PROTECTED'
  | 'UNPROTECTED_POSITION';

export type TradingFill = {
  id: string;
  price: number;
  quantity: number;
  feeAmount: number | null;
  feeCurrency: string | null;
  filledAt: string;
};


export type TradingOrderAmendment = {
  requestId: string;
  revision: number;
  status: 'INTENT_RECORDED' | 'ACKNOWLEDGED' | 'RECOVERY_REQUIRED';
  previousClientOrderId: string;
  nextClientOrderId: string;
  previousExchangeOrderId: string | null;
  nextExchangeOrderId: string | null;
  requestedQuantity: number | null;
  requestedPrice: number;
  requestedAt: string;
  acknowledgedAt: string | null;
  errorCode: string | null;
};

export type TradingOrderLeg = {
  id: string;
  planId: string;
  legKey: string;
  legType: 'ENTRY' | 'TARGET' | 'STOP';
  sequenceNo: number;
  idempotencyKey: string;
  plannedQuantity: number | null;
  plannedQuoteAmount: number | null;
  plannedPrice: number | null;
  filledQuantity: number;
  state: TradingOrderState;
  version: number;
};

export type TradingProtectionOrder = {
  id: string;
  parentOrderId: string;
  protectionType: 'STOP' | 'TARGET';
  sequenceNo: number;
  clientOrderId: string;
  exchangeOrderId: string | null;
  quantity: number;
  triggerPrice: number;
  reduceOnly: boolean;
  state: TradingOrderState;
  version: number;
};

export const PRODUCTION_MEMBER_MAX_SINGLE_ENTRY_KRW = 500_000 as const;
export const PRODUCTION_ADMIN_MAX_SINGLE_ENTRY_KRW = 1_000_000 as const;
// Formula+AI automatic LIVE begins with a smaller, role-scoped discovery cap.
// This is an order ceiling, not a deposit and not a change to the four-market
// capital allocation. Promotion may raise it later, but discovery can never
// silently inherit the full role ceiling.
export const PRODUCTION_MEMBER_DISCOVERY_MAX_SINGLE_ENTRY_KRW = 100_000 as const;
export const PRODUCTION_ADMIN_DISCOVERY_MAX_SINGLE_ENTRY_KRW = 500_000 as const;
export const PRODUCTION_LIVE_MARKET_COUNT = 4 as const;
export const PRODUCTION_MEMBER_FOUR_MARKET_INITIAL_KRW =
  PRODUCTION_LIVE_MARKET_COUNT * PRODUCTION_MEMBER_MAX_SINGLE_ENTRY_KRW;
export const PRODUCTION_ADMIN_FOUR_MARKET_INITIAL_KRW =
  PRODUCTION_LIVE_MARKET_COUNT * PRODUCTION_ADMIN_MAX_SINGLE_ENTRY_KRW;
// Bitget futures leverage is an integer in [PRODUCTION_MIN_BITGET_LEVERAGE, role max].
// 1x is a real Bitget set-leverage value (no amplification); spot and stock markets
// never carry a leverage field at all (see spot-live-limited-capability / kiwoom adapter).
export const PRODUCTION_MIN_BITGET_LEVERAGE = 1 as const;
export const PRODUCTION_MEMBER_MAX_BITGET_LEVERAGE = 10 as const;
export const PRODUCTION_ADMIN_MAX_BITGET_LEVERAGE = 10 as const;
/**
 * 거래소(Bitget)가 허용하는 최대 레버리지. 회원이 이보다 큰 값을 요청하면
 * 거래소 상한으로 잘라낸다(자동 캐핑) — 거래소가 거부하는 주문을 만들지 않는다.
 */
export const PRODUCTION_EXCHANGE_MAX_BITGET_LEVERAGE = 100 as const;
export type BitgetLeverage = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10;

/**
 * 요청 레버리지를 (1) 거래소 상한, (2) 회원/관리자 역할 상한 중 작은 값으로 캐핑한다.
 * 예: 회원이 100배 요청 → 회원 상한 3배로 제한, 관리자가 100배 요청 → 거래소 상한 100배로 제한.
 */
export function capBitgetLeverage(requested: number, roleMaximum: number): number {
  const upper = Math.min(PRODUCTION_EXCHANGE_MAX_BITGET_LEVERAGE, roleMaximum);
  const lower = PRODUCTION_MIN_BITGET_LEVERAGE;
  return Math.max(lower, Math.min(Math.trunc(requested), upper));
}
export const BITGET_LEVERAGE_OPTIONS: readonly BitgetLeverage[] = Object.freeze([1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const);
export function isBitgetLeverage(value: unknown): value is BitgetLeverage {
  return typeof value === 'number' && Number.isInteger(value)
    && value >= PRODUCTION_MIN_BITGET_LEVERAGE && value <= PRODUCTION_ADMIN_MAX_BITGET_LEVERAGE;
}

export const DEFAULT_TRADING_POLICY = Object.freeze({
  mode: 'approval' as TradingMode,
  automaticEnabled: false,
  emergencyStopped: false,
  newEntriesStopped: false,
  marketEnabled: { domestic_stock: true, us_stock: true, crypto_spot: true, crypto_futures: false } as Record<TradingAssetClass, boolean>,
  stockBrokerByMarket: { domestic_stock: 'kiwoom', us_stock: 'kiwoom' } as Record<StockTradingAssetClass, StockBroker>,
  exchangeEnabled: { bitget: false, upbit: false, kiwoom: false, toss: false },
  enabledAssets: { bitget: [] as string[], upbit: [] as string[], kiwoom: [] as string[], toss: [] as string[] },
  enabledStrategies: [] as string[],
  totalCapitalKrw: 1_000_000,
  maxOrderKrw: PRODUCTION_MEMBER_MAX_SINGLE_ENTRY_KRW,
  maxInstrumentKrw: 1_000_000,
  maxAssetClassKrw: {
    domestic_stock: 1_000_000,
    us_stock: 1_000_000,
    crypto_spot: 1_000_000,
    crypto_futures: 1_000_000,
  } as Record<TradingAssetClass, number>,
  dailyLossLimitPercent: 3,
  weeklyLossLimitPercent: 10,
  maxAssetPercent: 30,
  maxOpenPositions: 5,
  // Zero means opportunity-driven entry with no ordinary business quota.
  // Duplicate/idempotency, concurrent-position, loss and provider guards still
  // fail closed independently.
  maxDailyOrders: 0,
  maxConsecutiveLosses: 3,
  bitgetLeverage: 2 as BitgetLeverage,
  takeProfitPercent: 4,
  stopLossPercent: 2,
  riskOptimizationEnabled: true,
  pilotStage: 'approval-20' as TradingPilotStage,
  riskPerTradePercent: { bitget: 0.1, upbit: 0.2, kiwoom: 0.25, toss: 0.25 },
  totalDailyLossLimitPercent: 1,
  minExpectedValueR: 0.15,
  minStrategySampleSize: 50,
  minProfitFactor: 1.2,
  maxStrategyDrawdownPercent: 15,
  maxEstimatedSlippagePercent: 0.25,
  maxAverageSpreadPercent: 0.15,
  maxCorrelatedExposurePercent: 40,
  maxEconomicsAgeHours: 24,
});

export type TradingPolicy = {
  /**
   * Owner-activated crypto-only live arming from the dashboard button. Absent or
   * expired means crypto live entries stay blocked by the evidence gate.
   */
  cryptoLiveArm?: {
    armedAt: string;
    expiresAt: string;
    markets: string[];
    maximumOrderKrw: number;
    armedBy: string;
  } | null;
  mode: TradingMode;
  automaticEnabled: boolean;
  emergencyStopped: boolean;
  newEntriesStopped: boolean;
  marketEnabled: Record<TradingAssetClass, boolean>;
  stockBrokerByMarket?: Record<StockTradingAssetClass, StockBroker>;
  exchangeEnabled: Record<TradingExchange, boolean>;
  enabledAssets: Record<TradingExchange, string[]>;
  enabledStrategies: string[];
  totalCapitalKrw: number;
  maxOrderKrw: number;
  maxInstrumentKrw: number;
  maxAssetClassKrw: Record<TradingAssetClass, number>;
  dailyLossLimitPercent: number;
  weeklyLossLimitPercent: number;
  maxAssetPercent: number;
  maxOpenPositions: number;
  maxDailyOrders: number;
  maxConsecutiveLosses: number;
  bitgetLeverage: BitgetLeverage;
  /** 익절·손절 가격 변동 % — 환경설정 자동매매에서 입력(4시장 공통). */
  takeProfitPercent?: number;
  stopLossPercent?: number;
  riskOptimizationEnabled: boolean;
  pilotStage: TradingPilotStage;
  riskPerTradePercent: Record<TradingExchange, number>;
  totalDailyLossLimitPercent: number;
  minExpectedValueR: number;
  minStrategySampleSize: number;
  minProfitFactor: number;
  maxStrategyDrawdownPercent: number;
  maxEstimatedSlippagePercent: number;
  maxAverageSpreadPercent: number;
  maxCorrelatedExposurePercent: number;
  maxEconomicsAgeHours: number;
};

export type ExchangeConnection = {
  userId: string;
  exchange: TradingExchange;
  accountMode: TradingAccountMode;
  configured: boolean;
  encryptedCredentials: string | null;
  lastVerifiedAt: string | null;
  lastErrorCode: string | null;
  updatedAt: string;
};

export type TradingSignalState =
  | 'detected'
  | 'monitoring'
  | 'condition_maintained'
  | 'entry_ready'
  | 'approved'
  | 'condition_broken'
  | 'expired'
  | 'invalidated'
  | 'DETECTED'
  | 'WATCHING'
  | 'READY_FOR_APPROVAL'
  | 'WEAKENED'
  | 'INVALIDATED'
  | 'EXPIRED';

export type TradingMarketSnapshot = {
  observedAt: string;
  riskObservedAt?: string | null;
  dataDelayMs: number;
  oneMinuteMovePercent: number;
  spreadPercent: number;
  orderbookGapPercent: number;
  halted: boolean;
  availableBalance: number;
  accountValueKrw: number;
  dailyPnlPercent: number;
  weeklyPnlPercent?: number;
  assetExposurePercent: number;
  accountExposureKrw?: number | null;
  instrumentExposureKrw?: number | null;
  strategyExposureKrw?: number | null;
  assetClassExposureKrw?: number | null;
  openRiskKrw?: number | null;
  openPositionCount: number;
  dailyOrderCount: number;
  consecutiveLosses: number;
  existingPositionSide?: TradingSide | null;
  liquidationDistancePercent?: number | null;
  /** BTC drawdown (%) from its 24h peak close. Null/absent = unknown (gate does not block). */
  benchmarkDrawdownPercent?: number | null;
  openOrderExposureKrw?: number;
  currentPrice?: number | null;
  plannedPrice?: number | null;
  marketStatus?: 'OPEN' | 'CLOSED' | 'HALTED' | 'UNKNOWN';
  providerTimeOffsetMs?: number;
  source?: string;
  availableLiquidityKrw?: number | null;
  estimatedSlippagePercent?: number | null;
  estimatedFeePercent?: number | null;
  // Optional, prospective Paper-only source fields. A UI snapshot alone is
  // never settlement authority; the durable server-owned order receipt must
  // independently attest every component before capital can compound.
  estimatedTaxPercent?: number | null;
  settlementFxKrwPerQuoteCurrency?: number | null;
  settlementFxSource?: string | null;
  settlementFxObservedAt?: string | null;
  correlatedExposurePercent?: number | null;
  signalState?: TradingSignalState | null;
  signalObservedAt?: string | null;
};

export type TradingEconomics = {
  sampleSize: number;
  winProbability: number;
  averageWinR: number;
  averageLossR: number;
  estimatedCostsR: number;
  profitFactor?: number | null;
  maxDrawdownPercent?: number | null;
  marketRegime: TradingMarketRegime;
  calibratedAt: string;
};

export type TradingPlanInput = {
  /** Present when the caller knows the member scope (needed for the owner arm record). */
  userId?: string;
  exchange: TradingExchange;
  accountMode: TradingAccountMode;
  stockBroker?: StockBroker | null;
  stockExchange?: 'KRX' | 'NXT' | 'SOR' | 'NASDAQ' | 'NYSE' | 'AMEX' | null;
  strategyId: string;
  signalId: string;
  /** Server-owned signal occurrence identity. Repeated reads of one occurrence
   * stay idempotent; a later validated occurrence may re-enter after risk gates. */
  signalOccurrenceId?: string | null;
  symbol: string;
  market: string;
  side: TradingSide;
  orderType: TradingOrderType;
  quantity?: number | null;
  quoteAmount?: number | null;
  limitPrice?: number | null;
  estimatedKrw: number;
  stopPrice: number;
  targetPrices: number[];
  splitRatios: number[];
  leverage?: number | null;
  marginMode?: 'crossed' | 'isolated' | null;
  reduceOnly?: boolean;
  invalidateAction?: 'hold' | 'reduce' | 'close';
  signalReasons: string[];
  /** 보유 시간 청산(시간). null/없음이면 시간 청산 없음. 백테스트 지평과 동일 값을 쓴다. */
  maxHoldingHours?: number | null;
  marketSnapshot: TradingMarketSnapshot;
  entryPrice?: number | null;
  entryZoneLow?: number | null;
  entryZoneHigh?: number | null;
  estimatedSlippagePercent?: number | null;
  averageSpreadPercent?: number | null;
  economics?: TradingEconomics | null;
};

export type TradingOptimizationAssessment = {
  allowed: boolean;
  blockCodes: string[];
  warnings: string[];
  expectedValueR: number | null;
  riskBudgetKrw: number | null;
  maximumOrderKrw: number | null;
  stopDistancePercent: number | null;
  pilotStage: TradingPilotStage;
};

export type TradingRiskEnvelope = {
  version: 1;
  investmentKrw: number;
  maxLossKrw: number;
  maxSlippagePercent: number;
  maxSplitCount: number;
  allowCancelUnfilled: boolean;
  stopMethod: 'fixed_stop';
  emergencyExitScope: 'cancel_unfilled_and_reduce_only';
  approvedAt: string;
  expiresAt: string;
};

export type TradingPlan = TradingPlanInput & {
  executionMode?: 'manual' | 'automatic';
  id: string;
  userId: string;
  idempotencyKey: string;
  state: TradingOrderState;
  version?: number;
  approvalExpiresAt: string | null;
  approvedAt: string | null;
  legs?: TradingOrderLeg[];
  createdAt: string;
  updatedAt: string;
  riskAssessment?: TradingOptimizationAssessment | null;
  riskEnvelope?: TradingRiskEnvelope | null;
};

export type TradingRiskDecision = {
  allowed: boolean;
  blockCodes: string[];
  warnings: string[];
  optimization?: TradingOptimizationAssessment;
};

export type TradingOrder = {
  id: string;
  userId: string;
  planId: string;
  exchange: TradingExchange;
  stockBroker?: StockBroker | null;
  clientOrderId: string;
  exchangeOrderId: string | null;
  state: TradingOrderState;
  version?: number;
  requestedQuantity: number | null;
  remainingQuantity?: number | null;
  currentLimitPrice?: number | null;
  filledQuantity: number;
  averageFillPrice: number | null;
  fills?: TradingFill[];
  feeAmount?: number | null;
  feeCurrency?: string | null;
  /** Optional durable, explicit simulated-paper tax. Missing is NOT zero. */
  taxAmount?: number | null;
  taxCurrency?: string | null;
  /** Bound per-fill FX from a verified server quote, not UI market snapshots. */
  settlementFxEvidence?: {
    krwPerQuoteCurrency: number;
    source: string;
    observedAt: string;
  } | null;
  /**
   * Server-certified completed funding ledger for a closed simulated USDT
   * perpetual. Absence is unknown funding, never an assumed zero. Positive
   * netFundingKrw is a paid funding cost; negative means received funding.
   * No public order/HTTP API may independently issue this certificate.
   */
  paperFundingSettlementEvidence?: {
    source: 'SERVER_PAPER_FUNDING_LEDGER_V1';
    underlyingCurrency: 'USDT';
    netFundingKrw: number;
    entryBrokerOrderId: string;
    exitBrokerOrderId: string;
    coveredFromAt: string;
    coveredThroughAt: string;
    attestedAt: string;
    complete: true;
    eventCount: number;
    eventDigest: string;
  } | null;
  exchangeCreatedAt?: string | null;
  exchangeUpdatedAt?: string | null;
  cancelable?: boolean | null;
  providerStatusCode?: string | null;
  retryCount: number;
  nextRetryAt?: string | null;
  lastReconciledAt?: string | null;
  lastErrorCode: string | null;
  manualReviewRequired?: boolean;
  executionClaimId?: string | null;
  submissionStartedAt?: string | null;
  submissionAttemptId?: string | null;
  approvedPlanVersion?: number | null;
  preSubmissionCheckedAt?: string | null;
  preSubmissionDecision?: TradingRiskDecision | null;
  preSubmissionSnapshot?: TradingMarketSnapshot | null;
  cancelRequestedAt?: string | null;
  cancelRequestClaimId?: string | null;
  cancelSubmittedAt?: string | null;
  cancelAcknowledgedAt?: string | null;
  cancelOperationId?: string | null;
  recoveryLeaseOwner?: string | null;
  recoveryLeaseUntil?: string | null;
  protectionStatus?: TradingProtectionStatus;
  protectionErrorCode?: string | null;
  amendments?: TradingOrderAmendment[];
  lastAmendRequestId?: string | null;
  createdAt: string;
  updatedAt: string;
};

export type TradingOrderEvent = {
  id: string;
  userId: string;
  orderId: string;
  fromState: TradingOrderState | null;
  toState: TradingOrderState;
  reason: string;
  metadata: Record<string, unknown>;
  createdAt: string;
};

export type TradingExchangeOrderSnapshot = {
  exchangeOrderId: string | null;
  state: Exclude<TradingOrderState, 'PLANNED' | 'APPROVAL_PENDING' | 'SUBMITTED' | 'EXPIRED'>;
  requestedQuantity: number | null;
  filledQuantity: number;
  remainingQuantity: number | null;
  averageFillPrice: number | null;
  fills: TradingFill[];
  feeAmount: number | null;
  feeCurrency: string | null;
  exchangeCreatedAt: string | null;
  exchangeUpdatedAt: string | null;
  cancelable: boolean | null;
  providerStatusCode: string | null;
};

export type StoredTradingState = {
  policy: TradingPolicy;
  connections: ExchangeConnection[];
  plans: TradingPlan[];
  orders: TradingOrder[];
  events: TradingOrderEvent[];
};

/**
 * Per-member automatic-trading run control (작동/정지).
 * "Running" itself is derived from the persisted policy
 * (mode=automatic && automaticEnabled && no member stop); this record keeps
 * why/when it last changed and which LIVE markets the member already
 * acknowledged run without per-order approval.
 */
export type AutoRunAction = 'RUN' | 'STOP' | 'AUTO_STOP' | 'KILL_SWITCH';

export type AutoRunControl = {
  liveConfirmedMarkets: TradingAssetClass[];
  lastAction: AutoRunAction | null;
  lastReason: string | null;
  changedAt: string | null;
};

export type AutoRunAuditEntry = {
  id: string;
  userId: string;
  action: AutoRunAction;
  reason: string | null;
  actor: 'member' | 'system';
  liveMarkets: TradingAssetClass[];
  paperMarkets: TradingAssetClass[];
  createdAt: string;
};
