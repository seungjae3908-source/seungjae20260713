/**
 * Order execution safety gate (order-execution-safety v1).
 *
 * This is the LAST server-side gate between a persisted order and a provider
 * call. It composes primitives that already exist (policy normalization, the
 * strictest-entry ceiling, Upbit KRW tick, duplicate/open-order identity) and
 * re-checks them at execution time, when the plan was approved earlier and the
 * price/quantity/window may have moved.
 *
 * It is deliberately NOT a second risk engine:
 *  - market data freshness, signal state, liquidity, slippage, fees and the
 *    risk envelope remain the job of TradePreSubmissionRiskService;
 *  - this gate only answers "must this exact order be stopped before it is
 *    handed to a broker?" and returns deterministic block codes.
 *
 * Rules (fail-closed):
 *  1. The order must belong to the plan and account it claims.
 *  2. The order must not already carry a submission intent (reconcile, never resubmit).
 *  3. A client order id is mandatory: without it neither dedupe nor recovery can work.
 *  4. New entries may not exceed the strictest entry ceiling
 *     (role cap / saved maxOrderKrw / market allocation / exchange limits).
 *  5. A limit price must be aligned to the exchange tick (block for entries,
 *     warn for risk-reducing exits so an exit is never trapped by a tick).
 *  6. An identical open order (same exchange + account mode + symbol + side)
 *     inside the duplicate window blocks a resubmission, and a client order id
 *     may never be reused.
 *  7. Risk-reducing exits are exempt from 4 and 6. Capital bookkeeping must
 *     never prevent closing risk.
 *
 * "A missing provider order id is a failure" stays enforced at the response
 * boundary (BITGET_ORDER_ID_MISSING / KIWOOM_EXCHANGE_ORDER_ID_UNKNOWN /
 * TOSS_EXCHANGE_ORDER_ID_UNKNOWN); this gate is the pre-submission half.
 */
import { isRiskReducingExitPlan } from './live-connection-verification.service';
import {
  finalAllowedEntryKrw,
  isAlignedToStep,
  normalizeTradingPolicy,
  requestedEntryExceedsAllowed,
  upbitKrwPriceStep,
  type AllowedEntryDecision,
} from './trade-automation-risk.service';
import {
  PRODUCTION_ADMIN_MAX_SINGLE_ENTRY_KRW,
  type TradingAssetClass,
  type TradingOrder,
  type TradingOrderState,
  type TradingPlan,
  type TradingPolicy,
} from './trade-automation.types';

export const ORDER_EXECUTION_SAFETY_VERSION = 'order-execution-safety-v1' as const;

/** Two identical entries inside this window are treated as a replay. */
export const ORDER_DUPLICATE_WINDOW_MS = 60_000 as const;

/** Bound the plan lookups a single execution may perform. */
export const ORDER_DUPLICATE_SCAN_LIMIT = 20 as const;

const OPEN_ORDER_STATES: ReadonlySet<TradingOrderState> = new Set<TradingOrderState>([
  'SUBMITTED', 'ACCEPTED', 'PARTIALLY_FILLED', 'CANCEL_REQUESTED', 'RECOVERY_REQUIRED',
]);

export type OrderExecutionSafetyPeerOrder = Readonly<{
  order: TradingOrder;
  /** Plan of the peer order; null when it could not be read (treated as unknown). */
  plan: TradingPlan | null;
}>;

export type OrderExecutionSafetyInput = Readonly<{
  plan: TradingPlan;
  order: TradingOrder;
  /** Stored policy as read at execution time (re-normalized here). */
  policy: TradingPolicy;
  /** Same-account orders observed immediately before submission. */
  peerOrders?: readonly OrderExecutionSafetyPeerOrder[];
  /** Exchange-reported spendable KRW. null/undefined = not read (never assumed 0). */
  exchangeAvailableKrw?: number | null;
  exchangeMinimumKrw?: number | null;
  exchangeMaximumKrw?: number | null;
  /** Role ceiling (member 500,000 / admin 1,000,000). Omitted = already bounded by policy. */
  roleCapKrw?: number | null;
  now?: Date;
  duplicateWindowMs?: number;
}>;

export type OrderExecutionSafetyDecision = Readonly<{
  version: typeof ORDER_EXECUTION_SAFETY_VERSION;
  allowed: boolean;
  blockCodes: readonly string[];
  warnings: readonly string[];
  /** Plan notional that was checked against the ceiling, in KRW. */
  requestedKrw: number;
  /** Strictest allowed single entry at execution time, in KRW. */
  allowedEntryKrw: number;
  bindingLimit: AllowedEntryDecision['bindingLimit'];
  priceTickAligned: boolean;
  duplicateOrderId: string | null;
  checkedAt: string;
}>;

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function add(values: string[], code: string) {
  if (!values.includes(code)) values.push(code);
}

function assetClassForPlan(plan: TradingPlan): TradingAssetClass {
  if (plan.exchange === 'bitget') return 'crypto_futures';
  if (plan.exchange === 'upbit') return 'crypto_spot';
  return String(plan.market).toUpperCase() === 'US' ? 'us_stock' : 'domestic_stock';
}

function normalizedSymbol(value: unknown) {
  return String(value ?? '').trim().toUpperCase();
}

function withinWindow(value: string | null | undefined, nowMs: number, windowMs: number) {
  const parsed = Date.parse(String(value ?? ''));
  // Unparsable legacy timestamps are treated as inside the window: an open
  // order with unknown age is not evidence that a replay is safe.
  if (!Number.isFinite(parsed)) return true;
  const age = nowMs - parsed;
  // A future timestamp is also suspicious, so keep it inside the window.
  return age <= windowMs;
}

/**
 * Pure, deterministic pre-submission check. No I/O, no provider calls.
 * Callers own the reads (policy / orders / plans) and must pass them in.
 */
export function evaluateOrderExecutionSafety(
  input: OrderExecutionSafetyInput,
): OrderExecutionSafetyDecision {
  const now = input.now ?? new Date();
  const nowMs = now.getTime();
  const windowMs = finite(input.duplicateWindowMs) && input.duplicateWindowMs >= 0
    ? input.duplicateWindowMs
    : ORDER_DUPLICATE_WINDOW_MS;
  const { plan, order } = input;
  const blockCodes: string[] = [];
  const warnings: string[] = [];
  const riskReducing = isRiskReducingExitPlan(plan);

  // ---- 1. identity: the order must describe this plan and this account ----
  if (order.planId !== plan.id) add(blockCodes, 'ORDER_PLAN_MISMATCH');
  if (order.exchange !== plan.exchange) add(blockCodes, 'ORDER_EXCHANGE_MISMATCH');
  if (order.userId !== plan.userId) add(blockCodes, 'ORDER_USER_MISMATCH');

  // ---- 2. a prior submission intent is never resubmitted ----
  if (String(order.submissionStartedAt ?? '').trim() !== '') {
    add(blockCodes, 'SUBMISSION_INTENT_REQUIRES_RECONCILIATION');
  }

  // ---- 3. dedupe / recovery identity ----
  if (String(order.clientOrderId ?? '').trim() === '') add(blockCodes, 'CLIENT_ORDER_ID_MISSING');

  // ---- 4. strictest entry ceiling ----
  // Normalize against the absolute hard ceiling (administrator cap) so a stored
  // administrator policy is not silently reduced to the member cap here. A
  // lower role cap is applied separately as one more strictest-limit candidate.
  const policy = normalizeTradingPolicy(input.policy, PRODUCTION_ADMIN_MAX_SINGLE_ENTRY_KRW);
  const requestedKrw = Number(plan.estimatedKrw);
  const assetClass = assetClassForPlan(plan);
  const marketEnabled = policy.marketEnabled?.[assetClass] === true;
  const marketAllocatedKrw = Number(policy.maxAssetClassKrw?.[assetClass]);
  const decision = finalAllowedEntryKrw({
    // Omitted role cap is "not declared" for finalAllowedEntryKrw, which skips
    // it instead of silently substituting a different role's ceiling.
    roleCapKrw: finite(input.roleCapKrw) && input.roleCapKrw > 0
      ? input.roleCapKrw
      : Number.POSITIVE_INFINITY,
    policyMaxOrderKrw: policy.maxOrderKrw,
    marketAllocatedKrw: finite(marketAllocatedKrw) ? marketAllocatedKrw : Number.POSITIVE_INFINITY,
    // Ledger availability is not read by this gate; unknown is not zero.
    ledgerAvailableKrw: Number.POSITIVE_INFINITY,
    exchangeAvailableKrw: finite(input.exchangeAvailableKrw) ? input.exchangeAvailableKrw : null,
    exchangeMinimumKrw: finite(input.exchangeMinimumKrw) ? input.exchangeMinimumKrw : null,
    exchangeMaximumKrw: finite(input.exchangeMaximumKrw) ? input.exchangeMaximumKrw : null,
  });

  if (!riskReducing) {
    if (!finite(requestedKrw) || requestedKrw <= 0) {
      add(blockCodes, 'ORDER_NOTIONAL_UNKNOWN');
    } else if (requestedKrw > policy.maxOrderKrw + 1e-9) {
      add(blockCodes, 'ORDER_EXCEEDS_POLICY_MAX_ORDER');
    }
    if (!marketEnabled) {
      // Manual approvals and paper lanes are governed by the plan-level risk
      // engine. Only the automatic policy's market switch is re-asserted here,
      // using the engine's own code so the two never disagree.
      if (policy.mode === 'automatic' && policy.automaticEnabled) add(blockCodes, 'MARKET_NOT_ENABLED');
    }
    for (const code of decision.blockCodes) add(blockCodes, code);
    if (requestedEntryExceedsAllowed(requestedKrw, decision)) add(blockCodes, 'ENTRY_EXCEEDS_ALLOWED_KRW');
  } else {
    warnings.push('RISK_REDUCING_EXIT: 자본 배분·중복 진입 검사를 적용하지 않고 청산을 우선합니다.');
  }

  // ---- 5. limit price tick (Upbit KRW) ----
  const limitPrice = finite(plan.limitPrice) && plan.limitPrice > 0
    ? plan.limitPrice
    : finite(order.currentLimitPrice) && Number(order.currentLimitPrice) > 0
      ? Number(order.currentLimitPrice)
      : null;
  let priceTickAligned = true;
  if (plan.exchange === 'upbit' && plan.orderType === 'limit' && limitPrice != null) {
    priceTickAligned = isAlignedToStep(limitPrice, upbitKrwPriceStep(limitPrice));
    if (!priceTickAligned) {
      if (riskReducing) warnings.push('UPBIT_PRICE_TICK: 청산 지정가는 거래소가 거부할 수 있습니다(가격 우선).');
      else add(blockCodes, 'UPBIT_PRICE_TICK');
    }
  }

  // ---- 6. duplicate open order / client order id replay ----
  let duplicateOrderId: string | null = null;
  const symbol = normalizedSymbol(plan.symbol);
  const peers = input.peerOrders ?? [];
  for (const peer of peers.slice(0, ORDER_DUPLICATE_SCAN_LIMIT)) {
    const other = peer.order;
    if (other.id === order.id) continue;
    if (String(other.clientOrderId ?? '').trim() !== ''
      && String(other.clientOrderId) === String(order.clientOrderId)) {
      add(blockCodes, 'DUPLICATE_CLIENT_ORDER_ID');
      duplicateOrderId = duplicateOrderId ?? other.id;
      continue;
    }
    if (riskReducing) continue;
    if (!OPEN_ORDER_STATES.has(other.state)) continue;
    if (other.exchange !== plan.exchange) continue;
    if (!withinWindow(other.createdAt, nowMs, windowMs)) continue;
    const peerPlan = peer.plan;
    if (!peerPlan) {
      // Unknown plan identity for an open order: fail closed only when the
      // order claims the same plan identity window (same plan is impossible
      // because ids differ), otherwise stay silent rather than guess.
      continue;
    }
    if (peerPlan.id === plan.id) continue;
    if (peerPlan.accountMode !== plan.accountMode) continue;
    if (String(peerPlan.side) !== String(plan.side)) continue;
    if (normalizedSymbol(peerPlan.symbol) !== symbol) continue;
    add(blockCodes, 'DUPLICATE_OPEN_ORDER_REPLAY');
    duplicateOrderId = duplicateOrderId ?? other.id;
  }

  return Object.freeze({
    version: ORDER_EXECUTION_SAFETY_VERSION,
    allowed: blockCodes.length === 0,
    blockCodes: Object.freeze([...blockCodes]),
    warnings: Object.freeze([...warnings]),
    requestedKrw: finite(requestedKrw) ? requestedKrw : 0,
    allowedEntryKrw: decision.allowedKrw,
    bindingLimit: decision.bindingLimit,
    priceTickAligned,
    duplicateOrderId,
    checkedAt: now.toISOString(),
  });
}
