/**
 * 회원별 정지(일시정지/긴급정지) 정책과 "자동매매가 진입한 포지션" 선택 규칙.
 *
 * 이 파일은 순수 함수만 담는다(DB·거래소 호출 없음). 라우트는 여기서 계산한
 * 정책을 저장하고, 여기서 고른 포지션만 청산 대상으로 넘긴다.
 *
 * 핵심 안전 규칙:
 * - 일시정지: 보유 포지션은 유지, 미체결 주문만 취소.
 * - 긴급정지: 미체결 주문 전체 취소 + executionMode==='automatic' 인 진입 포지션만 청산.
 *   수동 매수(executionMode==='manual') 포지션은 절대 청산 대상에 넣지 않는다.
 */
import type { TradingOrder, TradingPlan, TradingPolicy } from './trade-automation.types';

// 부분체결 후 취소도 체결분은 실제 소유/청산 수량이다. 빼면 남은 수량이
// 과대 계산되어 청산 주문이 초과 접수된다.
const FILLED_STATES = new Set(['PARTIALLY_FILLED', 'FILLED', 'CANCELED', 'CANCELLED', 'EXPIRED']);
const EXIT_PARENT_PREFIX = 'AUTO_EXIT_ENTRY_PLAN:';
const EPSILON = 1e-8;

const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;

/** 자동매매가 만든 진입 계획인지. 수동 계획은 executionMode가 'manual'이다. */
export function isAutomaticEntryPlan(plan: TradingPlan): boolean {
  if (plan.executionMode !== 'automatic') return false;
  if (plan.reduceOnly === true) return false;
  if (plan.signalReasons.some((reason) => reason.startsWith(EXIT_PARENT_PREFIX))) return false;
  return true;
}

export type ActiveAutomaticPosition = {
  planId: string;
  exchange: TradingPlan['exchange'];
  market: string;
  symbol: string;
  side: TradingPlan['side'];
  quantity: number;
  entryPrice: number | null;
  /** 평단가 별칭(차트 평단선·보유 칩 표시용). entryPrice 와 같은 값이다. */
  averageEntryPrice: number | null;
  /** 진입 계획 생성 시각 — 보유 칩을 진입 순서대로 정렬하는 데 쓴다. */
  openedAt: string | null;
  stopPrice: number | null;
  targetPrices: number[];
  leverage: number | null;
  executionMode: 'automatic';
};

/**
 * 회원의 "현재 자동매매로 보유 중인" 포지션을 계산한다.
 * - 자동 진입 계획 + 실제 체결(FILLED/PARTIALLY_FILLED)만 인정한다.
 * - 같은 진입 계획에 연결된 자동 청산(AUTO_EXIT_ENTRY_PLAN) 체결 수량을 뺀다.
 * - 체결 수량을 증명할 수 없으면 목록에서 제외한다(추정 금지).
 */
export function activeAutomaticPositions(
  plans: readonly TradingPlan[],
  orders: readonly TradingOrder[],
  accountMode: 'live' | 'paper' | 'all' = 'live',
): ActiveAutomaticPosition[] {
  const fillsByPlan = new Map<string, { quantity: number; priceSum: number; priceQty: number }>();
  for (const order of orders) {
    if (!FILLED_STATES.has(order.state) || !positive(order.filledQuantity)) continue;
    const row = fillsByPlan.get(order.planId) ?? { quantity: 0, priceSum: 0, priceQty: 0 };
    row.quantity += order.filledQuantity;
    if (positive(order.averageFillPrice)) {
      row.priceSum += order.averageFillPrice * order.filledQuantity;
      row.priceQty += order.filledQuantity;
    }
    fillsByPlan.set(order.planId, row);
  }

  const exitedByEntry = new Map<string, number>();
  for (const plan of plans) {
    if (!plan.reduceOnly) continue;
    const parent = plan.signalReasons
      .find((reason) => reason.startsWith(EXIT_PARENT_PREFIX))
      ?.slice(EXIT_PARENT_PREFIX.length);
    if (!parent) continue;
    const filled = fillsByPlan.get(plan.id)?.quantity ?? 0;
    if (filled <= 0) continue;
    exitedByEntry.set(parent, (exitedByEntry.get(parent) ?? 0) + filled);
  }

  return plans.flatMap((plan) => {
    if (!isAutomaticEntryPlan(plan)) return [];
    // 기본은 실계좌 기준이다. 모의 계획까지 섞으면 차트의 '자동 진입 보유'
    // 표시에 10월 모의 체결이 현재 보유처럼 뜬다(실측: 20건).
    if (accountMode !== 'all' && plan.accountMode !== accountMode) return [];
    const fill = fillsByPlan.get(plan.id);
    if (!fill || fill.quantity <= EPSILON) return [];
    const remaining = fill.quantity - (exitedByEntry.get(plan.id) ?? 0);
    if (remaining <= EPSILON) return [];
    return [{
      planId: plan.id,
      exchange: plan.exchange,
      market: plan.market,
      symbol: plan.symbol,
      side: plan.side,
      quantity: Number(remaining.toFixed(12)),
      entryPrice: fill.priceQty > 0 ? Number((fill.priceSum / fill.priceQty).toFixed(12)) : null,
      averageEntryPrice: fill.priceQty > 0 ? Number((fill.priceSum / fill.priceQty).toFixed(12)) : null,
      openedAt: typeof plan.createdAt === 'string' && plan.createdAt.trim() !== '' ? plan.createdAt : null,
      stopPrice: positive(plan.stopPrice) ? plan.stopPrice : null,
      targetPrices: plan.targetPrices.filter(positive).slice(0, 6),
      leverage: plan.leverage ?? null,
      executionMode: 'automatic' as const,
    }];
  });
}

/**
 * 일시정지: 신규 자동 진입만 멈추고 보유 포지션·보호주문은 유지한다.
 * 다시 '자동'을 누르면 바로 재개될 수 있도록 newEntriesStopped는 세우지 않는다.
 * (긴급정지 상태였다면 그 상태는 그대로 둔다 — 일시정지가 해제하지 않는다.)
 */
export function pausePolicy(policy: TradingPolicy): TradingPolicy {
  return {
    ...policy,
    mode: 'approval',
    automaticEnabled: false,
    emergencyStopped: policy.emergencyStopped === true,
  };
}

/** 긴급정지: 신규 진입을 전면 차단하고 실거래 무장까지 해제한다. */
export function emergencyStopPolicy(policy: TradingPolicy): TradingPolicy {
  return {
    ...policy,
    mode: 'approval',
    automaticEnabled: false,
    emergencyStopped: true,
    newEntriesStopped: true,
    cryptoLiveArm: null,
    marketEnabled: { domestic_stock: false, us_stock: false, crypto_spot: false, crypto_futures: false },
    exchangeEnabled: { bitget: false, upbit: false, kiwoom: false, toss: false },
  };
}
