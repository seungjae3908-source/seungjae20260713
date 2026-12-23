/**
 * Risk-based position sizing (risk-position-sizing v1).
 *
 * The rule this module enforces, in order:
 *
 *   1회 리스크 = 총자본 × riskPerTradePercent
 *   수량        = 1회 리스크 ÷ |진입가 − 손절가|
 *
 * Consequences that are enforced here, not left to the caller's arithmetic:
 *  - no stop price  -> no entry (a position whose loss cannot be bounded is
 *    not a trade, it is an open-ended bet);
 *  - the requested notional may not exceed the risk budget nor the strictest
 *    entry ceiling (role cap / saved maxOrderKrw / market allocation / ledger
 *    availability / exchange limits);
 *  - per-market allocations may not spend the same KRW twice;
 *  - an unexplained exchange-vs-ledger shortfall above the tolerance blocks
 *    NEW entries until a person resolves it (exits are never blocked);
 *  - after `maxConsecutiveLosses` losses in a row the risk percent is halved.
 *
 * Unknown values stay unknown: realized PnL, costs and exchange balances are
 * `null` when unread and never treated as zero profit or zero cost. A missing
 * exchange balance only leaves the drift check UNVERIFIED; it does not invent
 * availability.
 *
 * Pure function: no I/O, no provider calls, caller supplies every input.
 */
import { isRiskReducingExitPlan } from './live-connection-verification.service';
import {
  MARKET_LEDGER_DEFAULT_DRIFT_TOLERANCE_KRW,
  buildMarketCapitalAllocation,
  finalAllowedEntryKrw,
  normalizeTradingPolicy,
  projectMarketLedger,
  type AllowedEntryDecision,
  type MarketLedgerProjection,
} from './trade-automation-risk.service';
import {
  PRODUCTION_ADMIN_MAX_SINGLE_ENTRY_KRW,
  type TradingAssetClass,
  type TradingPlan,
  type TradingPolicy,
} from './trade-automation.types';

export const POSITION_SIZING_VERSION = 'risk-position-sizing-v1' as const;

/** Consecutive losses that halve the risk percent (policy default is 3). */
export const RISK_HALVING_MIN_LOSSES = 3 as const;

export type PositionSizingLedgerInput = Readonly<{
  /** KRW locked by this market's open (unfilled) entry orders. */
  openOrderReservedKrw?: number | null;
  /** Margin already committed to open positions of this market. */
  positionMarginKrw?: number | null;
  /** Realized PnL of closed trades. null = not proven (never assumed 0). */
  realizedPnlKrw?: number | null;
  /** Fees/funding/slippage actually charged. null = unknown (never assumed 0). */
  costsKrw?: number | null;
  /** Exchange-reported available KRW. null = not read. */
  exchangeAvailableKrw?: number | null;
  driftToleranceKrw?: number;
}>;

export type PositionSizingInput = Readonly<{
  plan: TradingPlan;
  policy: TradingPolicy;
  ledger?: PositionSizingLedgerInput;
  /** Role ceiling (member 500,000 / admin 1,000,000). Omitted = policy only. */
  roleCapKrw?: number | null;
  /** Exchange minimum order value in KRW (Upbit 5,000). */
  exchangeMinimumKrw?: number | null;
  /**
   * Enforce the risk budget as a hard limit. Automatic entries always do.
   * Manual live approvals keep the stop/allocation/ledger checks but may size
   * a trade by their own approval amount (the exchange preflight still runs).
   */
  enforceRiskBudget?: boolean;
  now?: Date;
}>;

export type PositionSizingDecision = Readonly<{
  version: typeof POSITION_SIZING_VERSION;
  allowed: boolean;
  blockCodes: readonly string[];
  warnings: readonly string[];
  entryPrice: number | null;
  stopPrice: number | null;
  stopDistancePerUnit: number | null;
  stopDistancePercent: number | null;
  /** Risk percent actually used (after consecutive-loss halving). */
  riskPercent: number | null;
  riskBudgetKrw: number | null;
  /** Notional whose stop-out equals exactly the risk budget. */
  riskCapacityNotionalKrw: number | null;
  /** Quantity the risk budget allows (rounded DOWN to the market's lot size). */
  sizedQuantity: number | null;
  requestedQuantity: number | null;
  requestedNotionalKrw: number | null;
  /** Strictest of risk capacity / role cap / policy / allocation / ledger / exchange. */
  maximumOrderKrw: number;
  bindingLimit: AllowedEntryDecision['bindingLimit'];
  marketAllocatedKrw: number;
  ledger: MarketLedgerProjection | null;
  driftKrw: number | null;
  driftStatus: MarketLedgerProjection['driftStatus'] | null;
  consecutiveLosses: number;
  riskHalved: boolean;
  checkedAt: string;
}>;

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function positive(value: unknown): value is number {
  return finite(value) && value > 0;
}

function add(values: string[], code: string) {
  if (!values.includes(code)) values.push(code);
}

/** Market lane of a plan, shared with callers that total per-market exposure. */
export function tradingAssetClassForPlan(
  plan: Pick<TradingPlan, 'exchange' | 'market'>,
): TradingAssetClass {
  if (plan.exchange === 'bitget') return 'crypto_futures';
  if (plan.exchange === 'upbit') return 'crypto_spot';
  return String(plan.market).toUpperCase() === 'US' ? 'us_stock' : 'domestic_stock';
}

function entryPriceOf(plan: TradingPlan) {
  const candidates = [
    plan.entryPrice,
    plan.marketSnapshot?.currentPrice,
    plan.limitPrice,
    plan.quoteAmount != null && plan.quantity != null && plan.quantity > 0
      ? plan.quoteAmount / plan.quantity : null,
  ];
  return candidates.find((value): value is number => positive(value)) ?? null;
}

/** Integer-lot markets floor to whole units; crypto keeps 8 decimals. */
function floorQuantity(plan: TradingPlan, quantity: number) {
  if (!Number.isFinite(quantity) || quantity <= 0) return 0;
  const integerLot = plan.exchange === 'kiwoom'
    || (plan.exchange === 'toss' && String(plan.market).toUpperCase() !== 'US');
  if (integerLot) return Math.floor(quantity);
  return Math.floor(quantity * 1e8) / 1e8;
}

export function evaluatePositionSizing(
  input: PositionSizingInput,
): PositionSizingDecision {
  const now = input.now ?? new Date();
  const { plan } = input;
  const policy = normalizeTradingPolicy(input.policy, PRODUCTION_ADMIN_MAX_SINGLE_ENTRY_KRW);
  const riskReducing = isRiskReducingExitPlan(plan);
  const blockCodes: string[] = [];
  const warnings: string[] = [];

  const entryPrice = entryPriceOf(plan);
  const stopPrice = positive(plan.stopPrice) ? Number(plan.stopPrice) : null;
  const stopDistancePerUnit = entryPrice != null && stopPrice != null
    ? Math.abs(entryPrice - stopPrice) : null;
  const stopDistancePercent = stopDistancePerUnit != null && entryPrice != null && entryPrice > 0
    ? stopDistancePerUnit / entryPrice * 100 : null;

  const assetClass = tradingAssetClassForPlan(plan);
  const allocation = buildMarketCapitalAllocation(policy);
  const marketAllocatedKrw = Number(policy.maxAssetClassKrw?.[assetClass]);
  const ledgerInput = input.ledger ?? {};
  const ledger = projectMarketLedger({
    market: assetClass,
    allocatedKrw: Number.isFinite(marketAllocatedKrw) ? marketAllocatedKrw : 0,
    openOrderReservedKrw: Number(ledgerInput.openOrderReservedKrw ?? 0) || 0,
    positionMarginKrw: Number(ledgerInput.positionMarginKrw ?? 0) || 0,
    realizedPnlKrw: ledgerInput.realizedPnlKrw ?? null,
    costsKrw: ledgerInput.costsKrw ?? null,
    exchangeAvailableKrw: ledgerInput.exchangeAvailableKrw ?? null,
    driftToleranceKrw: ledgerInput.driftToleranceKrw ?? MARKET_LEDGER_DEFAULT_DRIFT_TOLERANCE_KRW,
  });
  const allowedEntry = finalAllowedEntryKrw({
    roleCapKrw: positive(input.roleCapKrw) ? input.roleCapKrw : Number.POSITIVE_INFINITY,
    policyMaxOrderKrw: policy.maxOrderKrw,
    marketAllocatedKrw: Number.isFinite(marketAllocatedKrw) ? marketAllocatedKrw : Number.POSITIVE_INFINITY,
    ledgerAvailableKrw: ledger.availableKrw,
    exchangeAvailableKrw: finite(ledgerInput.exchangeAvailableKrw) ? ledgerInput.exchangeAvailableKrw : null,
    exchangeMinimumKrw: finite(input.exchangeMinimumKrw) ? input.exchangeMinimumKrw : null,
    exchangeMaximumKrw: null,
  });

  // Account capital: never larger than the saved total, never smaller than 1.
  const accountValue = positive(plan.marketSnapshot?.accountValueKrw)
    ? Number(plan.marketSnapshot.accountValueKrw) : policy.totalCapitalKrw;
  const capitalBase = Math.max(1, Math.min(policy.totalCapitalKrw, accountValue));

  const declaredLosses = Number(plan.marketSnapshot?.consecutiveLosses);
  const consecutiveLosses = Number.isFinite(declaredLosses) && declaredLosses > 0
    ? Math.floor(declaredLosses) : 0;
  const halvingThreshold = Math.max(RISK_HALVING_MIN_LOSSES, policy.maxConsecutiveLosses);
  const riskHalved = consecutiveLosses >= halvingThreshold;
  const configuredRiskPercent = Number(policy.riskPerTradePercent?.[plan.exchange]);
  const riskPercent = finite(configuredRiskPercent) && configuredRiskPercent > 0
    ? (riskHalved ? configuredRiskPercent / 2 : configuredRiskPercent)
    : null;

  let riskBudgetKrw: number | null = null;
  let riskCapacityNotionalKrw: number | null = null;
  let sizedQuantity: number | null = null;
  const requestedQuantity = finite(plan.quantity) && Number(plan.quantity) > 0
    ? Number(plan.quantity) : null;
  const requestedNotionalKrw = entryPrice != null && requestedQuantity != null
    ? entryPrice * requestedQuantity
    : finite(plan.estimatedKrw) && Number(plan.estimatedKrw) > 0
      ? Number(plan.estimatedKrw) : null;

  if (riskReducing) {
    warnings.push('RISK_REDUCING_EXIT_SIZING_SKIPPED: 청산은 수량·자본 배분 검사로 막지 않습니다.');
  } else {
    if (riskHalved) {
      warnings.push(`CONSECUTIVE_LOSS_RISK_HALVED: ${consecutiveLosses}연패로 1회 리스크를 절반(${riskPercent}%)으로 낮췄습니다.`);
    }
    if (!riskPercent) add(blockCodes, 'RISK_PERCENT_UNAVAILABLE');
    if (entryPrice == null) add(blockCodes, 'ENTRY_PRICE_UNAVAILABLE');
    if (stopPrice == null) add(blockCodes, 'STOP_DISTANCE_UNAVAILABLE');
    else if (stopDistancePerUnit != null && stopDistancePerUnit <= 0) add(blockCodes, 'STOP_DISTANCE_ZERO');

    if (riskPercent && entryPrice != null && stopDistancePercent != null && stopDistancePercent > 0) {
      riskBudgetKrw = capitalBase * riskPercent / 100;
      riskCapacityNotionalKrw = riskBudgetKrw / (stopDistancePercent / 100);
      const ceiling = Math.min(riskCapacityNotionalKrw, allowedEntry.allowedKrw);
      sizedQuantity = floorQuantity(plan, ceiling / entryPrice);
      if (sizedQuantity <= 0 && input.enforceRiskBudget !== false) {
        add(blockCodes, 'POSITION_SIZE_BELOW_MINIMUM');
      }
    }

    for (const code of allocation.blockCodes) add(blockCodes, code);
    for (const code of allowedEntry.blockCodes) add(blockCodes, code);
    for (const code of ledger.blockCodes) add(blockCodes, code);

    if (requestedNotionalKrw == null) {
      add(blockCodes, 'ORDER_NOTIONAL_UNKNOWN');
    } else {
      if (input.enforceRiskBudget !== false && riskCapacityNotionalKrw != null
        && requestedNotionalKrw > riskCapacityNotionalKrw + 1e-9) {
        add(blockCodes, 'RISK_BUDGET_EXCEEDED');
      }
      if (requestedNotionalKrw > allowedEntry.allowedKrw + 1e-9) {
        add(blockCodes, 'ENTRY_EXCEEDS_ALLOWED_KRW');
      }
    }
    if (ledger.driftStatus === 'DRIFT_UNRESOLVED') {
      // projectMarketLedger already reports the code; keep the reason visible.
      warnings.push(`MARKET_LEDGER_EXCHANGE_DRIFT_UNRESOLVED: 거래소 잔고와 원장 차이 ${ledger.driftKrw} KRW — 신규 진입만 중단합니다.`);
    }
  }

  const maximumOrderKrw = riskCapacityNotionalKrw == null
    ? allowedEntry.allowedKrw
    : Math.min(riskCapacityNotionalKrw, allowedEntry.allowedKrw);

  return Object.freeze({
    version: POSITION_SIZING_VERSION,
    allowed: blockCodes.length === 0,
    blockCodes: Object.freeze([...blockCodes]),
    warnings: Object.freeze([...warnings]),
    entryPrice,
    stopPrice,
    stopDistancePerUnit,
    stopDistancePercent,
    riskPercent,
    riskBudgetKrw,
    riskCapacityNotionalKrw,
    sizedQuantity,
    requestedQuantity,
    requestedNotionalKrw,
    maximumOrderKrw,
    bindingLimit: allowedEntry.bindingLimit,
    marketAllocatedKrw: Number.isFinite(marketAllocatedKrw) ? marketAllocatedKrw : 0,
    ledger,
    driftKrw: ledger.driftKrw,
    driftStatus: ledger.driftStatus,
    consecutiveLosses,
    riskHalved,
    checkedAt: now.toISOString(),
  });
}
