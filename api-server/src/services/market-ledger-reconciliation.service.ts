/**
 * market-ledger-reconciliation v1 — 시장별 원장과 거래소 잔고의 차이를 "증거가 있을 때만" 확정한다.
 *
 * 왜 그냥 잔고를 넣으면 안 되는가(docs 12.1절):
 * projectMarketLedger 의 가용액은 `배분 + 실현손익 − 비용 − 예약 − 보유증거금`이다.
 * 실현손익·비용·증거금을 모른 채 거래소 잔고만 대입하면, 미실현 손실이나 보유 증거금이
 * "설명되지 않은 부족"으로 계산되어 정상 진입을 오차단한다.
 *
 * 그래서 이 모듈은 (1) 구성요소를 원장에서 계산하고,
 * (2) 확인할 수 없는 항목이 하나라도 있으면 UNVERIFIED 로 남기며(차단하지 않음),
 * (3) 모든 증거가 갖춰진 경우에만 WITHIN_TOLERANCE / DRIFT_UNRESOLVED 를 확정한다.
 *
 * null 은 "모른다"이고 0 은 "확인된 0"이다. 실현손익 0은 거래가 없을 때만 쓴다.
 */
import type { CanonicalAccountSnapshot, CanonicalPosition } from '../features/account-readonly/account-readonly.contract';
import type { TradingOrder, TradingPlan, TradingPolicy } from './trade-automation.types';
import {
  projectMarketLedger,
  type MarketLedgerProjection,
} from './trade-automation-risk.service';
import type { TradingAssetClass } from './trade-automation.types';
import { canonicalAutomaticLivePositions } from './automatic-live-position-isolation.service';
import { tradingAssetClassForPlan } from './trade-position-sizing-safety.service';

export const MARKET_LEDGER_RECONCILIATION_VERSION = 'market-ledger-reconciliation-v1';

export type MarketLedgerReconciliationStatus =
  | 'NOT_APPLICABLE'
  | 'UNVERIFIED'
  | 'WITHIN_TOLERANCE'
  | 'DRIFT_UNRESOLVED';

export const MARKET_LEDGER_SNAPSHOT_MAX_AGE_MS = 5 * 60_000;

const EXIT_PARENT = 'AUTO_EXIT_ENTRY_PLAN:';
const QUANTITY_TOLERANCE = 1e-8;
const OPEN_ORDER_STATES = new Set<TradingOrder['state']>([
  'SUBMITTED',
  'ACCEPTED',
  'PARTIALLY_FILLED',
  'CANCEL_REQUESTED',
  'RECOVERY_REQUIRED',
]);

export interface MarketLedgerReconciliationInput {
  plan: TradingPlan;
  policy: TradingPolicy;
  snapshot: CanonicalAccountSnapshot;
  plans: readonly TradingPlan[];
  orders: readonly TradingOrder[];
  /** 실행 중인 주문은 예약에서 제외한다(이미 자기가 쓸 금액). */
  excludeOrderId?: string | null;
  driftToleranceKrw?: number;
  /** KRW 가 아닌 잔고의 환산율. 없으면 브로커 평가액에서 유도한다. */
  fxToKrw?: Readonly<Record<string, number | null | undefined>> | null;
  /**
   * 계좌 시작 이후 순 외부 흐름(입금 − 출금). null = 원장 없음 → 확인 불가.
   * 0 은 "외부 흐름 없음을 확인했다"는 뜻이다.
   */
  capitalMovementsKrw?: number | null;
  nowMs?: number;
}

export interface MarketLedgerEvidence {
  autoPositionCostKrw: number | null;
  manualPositionCostKrw: number | null;
  openOrderReservedKrw: number | null;
  realizedPnlKrw: number | null;
  costsKrw: number | null;
  cashAvailableKrw: number | null;
  capitalMovementsKrw: number | null;
  balanceCurrency: string | null;
  fxToKrw: number | null;
  fxSource: string | null;
  closedTradeCount: number;
  openPositionCount: number;
  manualPositionCount: number;
  unverifiedCodes: string[];
  warnings: string[];
}

export interface MarketLedgerReconciliation {
  version: typeof MARKET_LEDGER_RECONCILIATION_VERSION;
  market: TradingAssetClass;
  provider: string;
  status: MarketLedgerReconciliationStatus;
  /** true 일 때만 신규 진입을 막는다(UNVERIFIED 는 막지 않는다). */
  blocksNewEntries: boolean;
  projection: MarketLedgerProjection | null;
  evidence: MarketLedgerEvidence;
  blockCodes: string[];
  checkedAt: string;
}

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const nonNegative = (value: unknown): number | null => (finite(value) && value >= 0 ? value : null);

const isAutomatic = (plan: TradingPlan): boolean =>
  plan.executionMode === 'automatic'
  || plan.signalReasons.includes('CANONICAL_LIVE_AUTO_HANDOFF')
  || plan.signalReasons.some((reason) => reason.startsWith(EXIT_PARENT));

const isFilled = (order: TradingOrder): boolean =>
  (order.state === 'FILLED' || order.state === 'PARTIALLY_FILLED')
  && finite(order.filledQuantity) && order.filledQuantity > QUANTITY_TOLERANCE;

function quoteCurrencyFor(market: TradingAssetClass): 'KRW' | 'USD' | 'USDT' {
  if (market === 'us_stock') return 'USD';
  if (market === 'crypto_futures') return 'USDT';
  return 'KRW';
}

/** 주문에 바인딩된 검증된 환율. 없거나 오래됐거나 출처가 다르면 null(추정 금지). */
function orderFxToKrw(order: TradingOrder, currency: 'KRW' | 'USD' | 'USDT'): number | null {
  if (currency === 'KRW') return 1;
  const evidence = order.settlementFxEvidence;
  if (!evidence || !finite(evidence.krwPerQuoteCurrency) || evidence.krwPerQuoteCurrency <= 0) return null;
  const expectedSource = currency === 'USD' ? 'YAHOO:USDKRW=X' : 'UPBIT:KRW-USDT';
  if (evidence.source !== expectedSource) return null;
  const observedAt = Date.parse(evidence.observedAt);
  const filledAt = Date.parse(order.exchangeUpdatedAt ?? order.updatedAt);
  if (!Number.isFinite(observedAt) || !Number.isFinite(filledAt)) return null;
  const maxAge = currency === 'USD' ? 24 * 60 * 60_000 : 10 * 60_000;
  if (observedAt > filledAt + 5_000 || filledAt - observedAt > maxAge) return null;
  return evidence.krwPerQuoteCurrency;
}

function orderFee(order: TradingOrder): { fee: number; currency: string | null } | null {
  const fills = order.fills ?? [];
  if (fills.length > 0) {
    if (fills.some((fill) => !finite(fill.feeAmount) || !fill.feeCurrency || fill.feeCurrency !== fills[0]!.feeCurrency)) {
      return null;
    }
    return { fee: fills.reduce((sum, fill) => sum + Number(fill.feeAmount), 0), currency: fills[0]!.feeCurrency };
  }
  if (!finite(order.feeAmount) || !order.feeCurrency) return null;
  return { fee: order.feeAmount, currency: order.feeCurrency };
}

function orderFilledNotional(order: TradingOrder): number | null {
  if (!finite(order.filledQuantity) || !finite(order.averageFillPrice)) return null;
  return order.filledQuantity * order.averageFillPrice;
}

function positionSymbolKey(value: string): string {
  return value.trim().toUpperCase().replace(/^KRW-/u, '');
}

function positionMarketMatch(plan: TradingPlan, position: CanonicalPosition): boolean {
  if (plan.exchange === 'kiwoom' || plan.exchange === 'toss') {
    return String(position.market).trim().toUpperCase() === String(plan.market).trim().toUpperCase();
  }
  return true;
}

/**
 * 계좌 잔고에서 이 시장의 사용 가능 현금을 KRW 로 계산한다.
 * 환율은 (1) 호출자 제공 → (2) 브로커 평가액 비율 순으로만 사용한다.
 */
function cashAvailableKrw(
  snapshot: CanonicalAccountSnapshot,
  currency: 'KRW' | 'USD' | 'USDT',
  fxToKrw: MarketLedgerReconciliationInput['fxToKrw'],
): { krw: number | null; fx: number | null; source: string | null; code: string | null } {
  const balance = (snapshot.balances ?? []).find(
    (row) => String(row.currency ?? '').trim().toUpperCase() === currency,
  );
  if (!balance || !finite(balance.available)) {
    return { krw: null, fx: null, source: null, code: `CASH_BALANCE_UNAVAILABLE:${currency}` };
  }
  if (currency === 'KRW') return { krw: balance.available, fx: 1, source: 'BROKER_BALANCE:KRW', code: null };

  const supplied = fxToKrw?.[currency];
  if (finite(supplied) && supplied > 0) {
    return { krw: balance.available * supplied, fx: supplied, source: 'CALLER_FX', code: null };
  }
  if (finite(balance.total) && balance.total > 0 && finite(balance.estimatedKrwValue)) {
    const derived = balance.estimatedKrwValue / balance.total;
    if (finite(derived) && derived > 0) {
      return { krw: balance.available * derived, fx: derived, source: 'BROKER_BALANCE_VALUATION', code: null };
    }
  }
  return { krw: null, fx: null, source: null, code: `FX_UNVERIFIED:${currency}` };
}

export function evaluateMarketLedgerReconciliation(
  input: MarketLedgerReconciliationInput,
): MarketLedgerReconciliation {
  const nowMs = finite(input.nowMs) ? Number(input.nowMs) : Date.now();
  const checkedAt = new Date(nowMs).toISOString();
  const market = tradingAssetClassForPlan(input.plan);
  const provider = input.plan.exchange;
  const currency = quoteCurrencyFor(market);
  const unverifiedCodes: string[] = [];
  const warnings: string[] = [];

  const emptyEvidence: MarketLedgerEvidence = {
    autoPositionCostKrw: null,
    manualPositionCostKrw: null,
    openOrderReservedKrw: null,
    realizedPnlKrw: null,
    costsKrw: null,
    cashAvailableKrw: null,
    capitalMovementsKrw: finite(input.capitalMovementsKrw) ? Number(input.capitalMovementsKrw) : null,
    balanceCurrency: currency,
    fxToKrw: null,
    fxSource: null,
    closedTradeCount: 0,
    openPositionCount: 0,
    manualPositionCount: 0,
    unverifiedCodes,
    warnings,
  };

  const notApplicable = (code: string): MarketLedgerReconciliation => ({
    version: MARKET_LEDGER_RECONCILIATION_VERSION,
    market,
    provider,
    status: 'NOT_APPLICABLE',
    blocksNewEntries: false,
    projection: null,
    evidence: { ...emptyEvidence, unverifiedCodes: [code] },
    blockCodes: [code],
    checkedAt,
  });

  if (input.plan.accountMode !== 'live') return notApplicable('MARKET_LEDGER_PAPER_ACCOUNT');
  if (!isAutomatic(input.plan)) return notApplicable('MARKET_LEDGER_MANUAL_PLAN');
  if (input.snapshot.provider !== provider) {
    unverifiedCodes.push('EXCHANGE_SNAPSHOT_PROVIDER_MISMATCH');
  }

  // 스냅샷 신선도: 오래된 잔고로 드리프트를 "확정"하지 않는다.
  const snapshotAt = Date.parse(input.snapshot.checkedAt);
  if (input.snapshot.connected !== true || input.snapshot.stale === true) {
    unverifiedCodes.push('EXCHANGE_SNAPSHOT_NOT_CONNECTED');
  } else if (!Number.isFinite(snapshotAt) || nowMs - snapshotAt > MARKET_LEDGER_SNAPSHOT_MAX_AGE_MS) {
    unverifiedCodes.push('EXCHANGE_SNAPSHOT_STALE');
  }

  // 계좌 범위: 자동 원장은 수동 보유·미추적 주문이 섞인 계좌에서 확정하지 않는다.
  const marketPlans = input.plans.filter(
    (plan) => plan.accountMode === 'live' && tradingAssetClassForPlan(plan) === market,
  );
  const plansById = new Map(marketPlans.map((plan) => [plan.id, plan]));
  const marketOrders = input.orders.filter((order) => {
    const plan = plansById.get(order.planId);
    return plan != null && order.exchange === provider;
  });

  for (const order of input.orders) {
    if (order.exchange !== provider) continue;
    const plan = input.plans.find((row) => row.id === order.planId);
    if (plan && tradingAssetClassForPlan(plan) !== market) continue;
    if (!plan) {
      unverifiedCodes.push('UNTRACKED_ORDER_IN_ACCOUNT');
      break;
    }
  }

  const filledOrders = marketOrders.filter(isFilled);
  for (const order of filledOrders) {
    const plan = plansById.get(order.planId);
    if (!plan || !isAutomatic(plan)) {
      unverifiedCodes.push('UNAUTHENTICATED_FILLED_ORDER_IN_ACCOUNT');
      break;
    }
  }

  // 보유 포지션: 자동 소유분의 원가와 수동 보유 유무를 분리한다.
  let owned: ReturnType<typeof canonicalAutomaticLivePositions> = [];
  try {
    owned = canonicalAutomaticLivePositions(
      input.plans.filter((plan) => tradingAssetClassForPlan(plan) === market),
      input.orders.filter((order) => order.exchange === provider),
    );
  } catch {
    unverifiedCodes.push('AUTO_POSITION_HISTORY_INCOMPLETE');
  }

  const positions = (input.snapshot.positions ?? []).filter(
    (position) => finite(position.quantity) && Math.abs(position.quantity) > QUANTITY_TOLERANCE,
  );
  const ownedSymbols = new Set(owned.map((row) => positionSymbolKey(row.plan.symbol)));
  const manualPositions = positions.filter(
    (position) => positionMarketMatch(input.plan, position) && !ownedSymbols.has(positionSymbolKey(position.symbol)),
  );
  if (manualPositions.length > 0) {
    unverifiedCodes.push('MANUAL_POSITION_SCOPE_UNVERIFIED');
  }

  let autoPositionCost: number | null = 0;
  for (const row of owned) {
    const entryOrder = filledOrders.find((order) => order.planId === row.plan.id);
    const notional = entryOrder ? orderFilledNotional(entryOrder) : null;
    const fx = entryOrder ? orderFxToKrw(entryOrder, currency) : null;
    if (notional == null || fx == null || !finite(entryOrder!.filledQuantity) || entryOrder!.filledQuantity <= 0) {
      autoPositionCost = null;
      unverifiedCodes.push('AUTO_POSITION_COST_UNVERIFIED');
      break;
    }
    autoPositionCost += (notional / entryOrder!.filledQuantity) * row.remainingQuantity * fx;
  }

  // 비용: 체결된 모든 주문의 수수료·세금. 하나라도 미확인이면 null(0으로 채우지 않는다).
  let costs: number | null = 0;
  for (const order of filledOrders) {
    const fee = orderFee(order);
    const fx = orderFxToKrw(order, currency);
    if (!fee || fx == null) {
      costs = null;
      unverifiedCodes.push('ORDER_COST_UNVERIFIED');
      break;
    }
    // 수수료가 결제 통화와 다르면(예: 업비트 BTC 수수료) 환산 근거가 없다.
    if (fee.currency !== currency) {
      costs = null;
      unverifiedCodes.push(`ORDER_FEE_CURRENCY_UNSUPPORTED:${fee.currency ?? 'UNKNOWN'}`);
      break;
    }
    let tax = 0;
    const orderPlan = plansById.get(order.planId);
    if (market === 'domestic_stock' && orderPlan?.side === 'sell') {
      if (!finite(order.taxAmount)) {
        costs = null;
        unverifiedCodes.push('SELL_TAX_UNVERIFIED');
        break;
      }
      if (fx == null) {
        costs = null;
        unverifiedCodes.push('SELL_TAX_UNVERIFIED');
        break;
      }
      tax = order.taxAmount;
    } else if (order.taxAmount != null) {
      if (!finite(order.taxAmount) || (order.taxCurrency != null && order.taxCurrency !== currency)) {
        costs = null;
        unverifiedCodes.push('ORDER_COST_UNVERIFIED');
        break;
      }
      tax = order.taxAmount;
    }
    costs += (fee.fee + tax) * fx;
  }
  if (market === 'crypto_futures' && filledOrders.some((order) => plansById.get(order.planId)?.reduceOnly)) {
    // 라이브 펀딩 정산 원장이 아직 서버에 없다. 모르는 비용을 0으로 두지 않는다.
    costs = null;
    unverifiedCodes.push('LIVE_FUNDING_UNVERIFIED');
  }

  // 실현손익: 자동 진입 → AUTO_EXIT_ENTRY_PLAN 으로 연결된 청산만 계산한다.
  let realized: number | null = 0;
  let closedTradeCount = 0;
  for (const entryPlan of marketPlans) {
    if (entryPlan.reduceOnly || !isAutomatic(entryPlan)) continue;
    const entryOrder = filledOrders.find((order) => order.planId === entryPlan.id);
    if (!entryOrder) continue;
    const exits = marketPlans.filter(
      (plan) => plan.reduceOnly
        && plan.signalReasons.some((reason) => reason === `${EXIT_PARENT}${entryPlan.id}`),
    );
    let closedQuantity = 0;
    let exitNet = 0;
    for (const exitPlan of exits) {
      const exitOrder = filledOrders.find((order) => order.planId === exitPlan.id);
      if (!exitOrder) continue;
      const fx = orderFxToKrw(exitOrder, currency);
      const notional = orderFilledNotional(exitOrder);
      const fee = orderFee(exitOrder);
      if (fx == null || notional == null || !fee || !finite(exitOrder.filledQuantity)
        || fee.currency !== currency) {
        realized = null;
        unverifiedCodes.push('REALIZED_PNL_UNVERIFIED');
        break;
      }
      let tax = 0;
      if (market === 'domestic_stock') {
        if (!finite(exitOrder.taxAmount)) {
          realized = null;
          unverifiedCodes.push('SELL_TAX_UNVERIFIED');
          break;
        }
        tax = exitOrder.taxAmount;
      } else if (exitOrder.taxAmount != null) {
        if (!finite(exitOrder.taxAmount)
          || (exitOrder.taxCurrency != null && exitOrder.taxCurrency !== currency)) {
          realized = null;
          unverifiedCodes.push('REALIZED_PNL_UNVERIFIED');
          break;
        }
        tax = exitOrder.taxAmount;
      }
      exitNet += (notional - fee.fee - tax) * fx;
      closedQuantity += exitOrder.filledQuantity;
    }
    if (realized == null) break;
    if (closedQuantity <= QUANTITY_TOLERANCE) continue;

    if (closedQuantity > entryOrder.filledQuantity + QUANTITY_TOLERANCE) {
      realized = null;
      unverifiedCodes.push('REALIZED_PNL_QUANTITY_DRIFT');
      break;
    }
    const entryFx = orderFxToKrw(entryOrder, currency);
    const entryNotional = orderFilledNotional(entryOrder);
    const entryFee = orderFee(entryOrder);
    if (entryFx == null || entryNotional == null || !entryFee || entryFee.currency !== currency) {
      realized = null;
      unverifiedCodes.push('REALIZED_PNL_UNVERIFIED');
      break;
    }
    const entryCost = (entryNotional / entryOrder.filledQuantity) * closedQuantity * entryFx
      + entryFee.fee * (closedQuantity / entryOrder.filledQuantity) * entryFx;
    realized += exitNet - entryCost;
    closedTradeCount += 1;
  }

  // 예약: 이 시장 자동 진입의 미체결 주문. 청산(reduceOnly)은 신규 자본을 쓰지 않는다.
  const reservedByPlan = new Map<string, number>();
  let reserved: number | null = 0;
  for (const order of marketOrders) {
    if (!OPEN_ORDER_STATES.has(order.state) || order.id === input.excludeOrderId) continue;
    const plan = plansById.get(order.planId);
    if (!plan || plan.reduceOnly || isFilled(order)) continue;
    const estimate = nonNegative(plan.estimatedKrw);
    if (estimate == null) {
      reserved = null;
      unverifiedCodes.push('OPEN_ORDER_RESERVATION_UNVERIFIED');
      break;
    }
    reservedByPlan.set(plan.id, Math.max(reservedByPlan.get(plan.id) ?? 0, estimate));
  }
  if (reserved != null) reserved = [...reservedByPlan.values()].reduce((sum, value) => sum + value, 0);

  const cash = cashAvailableKrw(input.snapshot, currency, input.fxToKrw);
  if (cash.code) unverifiedCodes.push(cash.code);

  const allocation = nonNegative(input.policy.maxAssetClassKrw?.[market]);
  if (!finite(allocation) || allocation <= 0) unverifiedCodes.push('MARKET_ALLOCATION_UNAVAILABLE');

  const movements = finite(input.capitalMovementsKrw) ? Number(input.capitalMovementsKrw) : null;
  if (movements == null) unverifiedCodes.push('CAPITAL_MOVEMENT_LEDGER_UNAVAILABLE');

  const evidence: MarketLedgerEvidence = {
    autoPositionCostKrw: autoPositionCost,
    manualPositionCostKrw: manualPositions.length === 0 ? 0 : null,
    openOrderReservedKrw: reserved,
    realizedPnlKrw: realized,
    costsKrw: costs,
    cashAvailableKrw: cash.krw,
    capitalMovementsKrw: movements,
    balanceCurrency: currency,
    fxToKrw: cash.fx,
    fxSource: cash.source,
    closedTradeCount,
    openPositionCount: owned.length,
    manualPositionCount: manualPositions.length,
    unverifiedCodes: [...new Set(unverifiedCodes)],
    warnings,
  };

  // 비교 가능한 잔고: 입금/출금만큼 거래소 잔고를 보정한다(외부 흐름은 손익이 아니다).
  const comparableCash = cash.krw != null && movements != null ? cash.krw - movements : null;
  const projection = finite(allocation) && reserved != null && autoPositionCost != null
    ? projectMarketLedger({
        market,
        allocatedKrw: allocation,
        openOrderReservedKrw: reserved,
        positionMarginKrw: autoPositionCost,
        realizedPnlKrw: realized,
        costsKrw: costs,
        exchangeAvailableKrw: comparableCash,
        driftToleranceKrw: input.driftToleranceKrw,
      })
    : null;

  const uniqueCodes = [...new Set([...(projection?.blockCodes ?? []), ...unverifiedCodes])];
  // 드리프트가 실제로 확인된 경우에는 다른 미확인 항목이 있어도 DRIFT_UNRESOLVED 다.
  // (차단 사유를 UNVERIFIED 로 희석하면 원장 불일치를 놓친다)
  const status: MarketLedgerReconciliationStatus = projection?.driftStatus === 'DRIFT_UNRESOLVED'
    ? 'DRIFT_UNRESOLVED'
    : uniqueCodes.length > 0
      ? 'UNVERIFIED'
      : projection?.driftStatus === 'WITHIN_TOLERANCE'
        ? 'WITHIN_TOLERANCE'
        : 'UNVERIFIED';

  return {
    version: MARKET_LEDGER_RECONCILIATION_VERSION,
    market,
    provider,
    status,
    blocksNewEntries: status === 'DRIFT_UNRESOLVED',
    projection,
    evidence,
    blockCodes: uniqueCodes,
    checkedAt,
  };
}
