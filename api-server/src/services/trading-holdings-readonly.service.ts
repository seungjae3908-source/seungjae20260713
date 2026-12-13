import type { CanonicalAccountSnapshot, CanonicalPosition } from '../features/account-readonly/account-readonly.contract';
import type { TradingOrder, TradingPlan } from './trade-automation.types';
import { EXECUTED_ORDER_STATES, PARTIAL_TERMINAL_ORDER_STATES, canonicalAutomaticLivePositions, partitionAutomaticLiveProviderPositions } from './automatic-live-position-isolation.service';
import type { StoredPaperJournalRecord } from './paper-journal.types';
import { ADMIN_FOUR_PAPER_MARKETS, adminMarketCurrentEpochSettlementScope,
  inspectAdminFourMarketPaperWallets, inspectMemberFourMarketPaperWallets } from './admin-four-market-paper-capital.service';

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const TOLERANCE = 1e-8;
const positive = (value: unknown) => finite(value) && value > 0 ? value : null;
const key = (symbol: string) => symbol.trim().toUpperCase().replace(/^KRW-/u, '');
const isAuto = (plan: TradingPlan) => plan.executionMode === 'automatic'
  || plan.signalReasons.includes('CANONICAL_LIVE_AUTO_HANDOFF')
  || plan.signalReasons.some(reason => reason.startsWith('AUTO_EXIT_ENTRY_PLAN:'));
const marketFor = (provider: string, market: string) => provider === 'upbit' ? 'UPBIT'
  : provider === 'bitget' ? 'BITGET' : market.toUpperCase();

function entryEvidence(plan: TradingPlan, orders: readonly TradingOrder[]) {
  const order = orders.find(row => row.planId === plan.id
    && ['FILLED', 'PARTIALLY_FILLED'].includes(row.state) && row.filledQuantity > 0);
  return {
    planId: plan.id, strategyId: plan.strategyId, signalId: plan.signalId,
    observedAt: plan.marketSnapshot.observedAt ?? null,
    filledAt: order?.exchangeUpdatedAt ?? order?.updatedAt ?? null,
    entryPrice: positive(order?.averageFillPrice),
    // Stored entry plan, NOT a claim that protective exchange orders exist.
    targetPrices: plan.targetPrices.filter(value => positive(value) != null).slice(0, 6),
    stopPrice: positive(plan.stopPrice), protectionStatus: order?.protectionStatus ?? 'UNKNOWN',
    reasons: plan.signalReasons.filter(reason => !/^(?:CANONICAL_|ACCOUNT_READONLY_|AUTO_EXIT_ENTRY_PLAN:|HANDOFF_ID:|FX:|STOCK_BROKER:|TOP_OF_BOOK_GAP_PROXY$)/u.test(reason))
      .slice(0, 20).map(reason => reason.slice(0, 500)),
  };
}

function holding(position: CanonicalPosition, provider: string, ownership: 'AUTO' | 'MANUAL' | 'UNRESOLVED',
  plan: TradingPlan | null, orders: readonly TradingOrder[], id: string) {
  return {
    id, provider, market: marketFor(provider, position.market), symbol: position.symbol,
    displayName: position.displayName?.trim().slice(0, 120) || position.symbol,
    ownership, quantity: finite(position.quantity) ? position.quantity : null,
    averageEntryPrice: positive(position.averageEntryPrice), currentPrice: positive(position.currentPrice),
    marketValue: finite(position.marketValue) ? position.marketValue : null,
    unrealizedPnl: finite(position.unrealizedPnl) ? position.unrealizedPnl : null,
    unrealizedPnlPercent: finite(position.unrealizedPnlPercent) ? position.unrealizedPnlPercent : null,
    currency: provider === 'upbit' || position.market === 'KR' ? 'KRW'
      : provider === 'bitget' ? 'USDT' : 'USD',
    side: position.side, leverage: position.leverage, marginMode: position.marginMode,
    entryEvidence: plan ? entryEvidence(plan, orders) : null,
  };
}

const safety = {
  schemaVersion: 'trading-holdings-readonly-v1',
  readOnly: true, orderRequests: 0, cancelRequests: 0, amendRequests: 0,
  transferRequests: 0, withdrawalRequests: 0, credentialsReturned: false,
  liveTradingAuthorityGranted: false, autoTradingAuthorityGranted: false,
} as const;

/** Display only. Never adopts assets, creates plans, or grants execution authority. */
export function liveTradingHoldings(snapshot: CanonicalAccountSnapshot, plans: readonly TradingPlan[], orders: readonly TradingOrder[]) {
  if (!Array.isArray(snapshot.positions)) throw new Error('HOLDINGS_PROVIDER_DATA_UNAVAILABLE');
  let owned: ReturnType<typeof canonicalAutomaticLivePositions> = [];
  let autoPositions: CanonicalPosition[] = [];
  let blocker: string | null = null;
  try {
    if (!snapshot.connected || snapshot.stale || snapshot.status !== 'CONNECTED' || snapshot.errorCode != null) {
      throw new Error('HOLDINGS_SNAPSHOT_NOT_FRESH');
    }
    owned = canonicalAutomaticLivePositions(plans, orders);
    autoPositions = partitionAutomaticLiveProviderPositions(snapshot, owned).automaticOwned;
  } catch (error) {
    blocker = error instanceof Error ? error.message.split(':')[0]! : 'HOLDINGS_OWNERSHIP_UNRESOLVED';
  }
  // 현물은 같은 종목을 수동 보유와 섞어 담을 수 있어 계좌 잔고만으로 소유가 갈리지
  // 않는다. 실행 경로(isolation)는 수동 보유가 있다고 자동 청산을 막지 않지만,
  // 화면에서 잔고 전체를 '자동'으로 표시하면 수동 보유분까지 자동 진입 증거로
  // 오인된다. 그래서 표시 계층에서는 자동 소유분을 초과하는 잔량이 있으면
  // UNRESOLVED 로 내리고(증거 없음) ownershipVerified 를 false 로 낮춘다.
  const displayTolerance = 1e-8;
  let ownershipMixed = false;
  const items = snapshot.positions.flatMap((position, index) => {
    if (snapshot.provider === 'upbit' && key(position.symbol) === 'KRW' || position.quantity === 0) return [];
    const autoOwned = !blocker && autoPositions.includes(position);
    const ownedRow = autoOwned ? owned.find(row => row.plan.exchange === snapshot.provider
      && key(row.plan.symbol) === key(position.symbol)
      && (snapshot.provider === 'upbit' || snapshot.provider === 'bitget'
        || row.plan.market.toUpperCase() === position.market.toUpperCase())) ?? null : null;
    const providedQuantity = finite(position.quantity) ? Math.abs(position.quantity) : null;
    const surplus = ownedRow && providedQuantity != null
      ? providedQuantity - Math.abs(ownedRow.remainingQuantity)
      : 0;
    const mixed = autoOwned && (!ownedRow || providedQuantity == null
      || surplus > Math.max(displayTolerance, Math.abs(ownedRow.remainingQuantity) * 1e-6));
    if (mixed) ownershipMixed = true;
    const ownership = blocker || mixed ? 'UNRESOLVED' as const : autoOwned ? 'AUTO' as const : 'MANUAL' as const;
    return [holding(position, snapshot.provider, ownership,
      ownership === 'AUTO' ? ownedRow?.plan ?? null : null,
      orders, snapshot.provider + ':' + position.market + ':' + position.symbol + ':' + index)];
  });
  return { ...safety, accountMode: 'live', checkedAt: snapshot.checkedAt, stale: snapshot.stale,
    ownershipVerified: blocker == null && !ownershipMixed, blocker, items };
}

/** Simulated canonical fills only. Wallet epochs are supplied by the Paper-only route. */
export function paperTradingHoldings(plans: readonly TradingPlan[], orders: readonly TradingOrder[], origin: 'automatic' | 'manual',
  wallet?: { records: readonly StoredPaperJournalRecord[]; role: 'admin' | 'member'; nowMs: number }) {
  if (plans.length >= 200 || orders.length >= 500) throw new Error('HOLDINGS_HISTORY_INCOMPLETE');
  let paperPlans = plans.filter(plan => plan.accountMode === 'paper');
  if (origin === 'automatic' && wallet) {
    const summary = wallet.role === 'admin' ? inspectAdminFourMarketPaperWallets(wallet.records, wallet.nowMs)
      : inspectMemberFourMarketPaperWallets(wallet.records, wallet.nowMs);
    if (!summary.ready) throw new Error('HOLDINGS_PAPER_WALLET_EPOCH_UNVERIFIED');
    const scopes = ADMIN_FOUR_PAPER_MARKETS.map(market => adminMarketCurrentEpochSettlementScope({
      market, plans: paperPlans, orders, openedAtMs: summary.marketWallets[market].openedAtMs!, nowMs: wallet.nowMs,
    }));
    if (scopes.some(scope => !scope.valid)) throw new Error('HOLDINGS_PAPER_WALLET_EPOCH_UNVERIFIED');
    paperPlans = scopes.flatMap(scope => scope.plans);
    orders = scopes.flatMap(scope => scope.orders);
  }
  const paperIds = new Set(paperPlans.map(plan => plan.id));
  const paperOrders = orders.filter(order => paperIds.has(order.planId));
  // 레거시/모의 기록 중에는 '체결' 인데 수량이 비어 있는 행이 있다(실측:
  // 2026-10-06 TRADING_CORE_QA_CANARY 모의 주문 2건, state=FILLED,
  // filledQuantity=0, requestedQuantity=null). 이런 행은 소유 수량을 증명할 수
  // 없어서 자동 소유분으로 인정할 수 없지만, 그 하나 때문에 보유포지션 패널
  // 전체가 영구히 '체결 대조 준비 중' 으로 비어 버린다. 표시 계층에서는 그
  // 계획만 제외하고 나머지 증거는 그대로 보여주되, 제외 사실을 함께 노출한다.
  // (실행 경로인 canonicalAutomaticLivePositions 는 계속 fail-closed 유지)
  const unreconcilable = new Set<string>();
  for (const order of paperOrders) {
    const executed = finite(order.filledQuantity) ? order.filledQuantity : 0;
    const claimsFill = EXECUTED_ORDER_STATES.has(order.state);
    const partialTerminal = PARTIAL_TERMINAL_ORDER_STATES.has(order.state) && executed > TOLERANCE;
    if ((claimsFill !== executed > TOLERANCE) && !partialTerminal) unreconcilable.add(order.planId);
  }
  const shownPlans = paperPlans.filter(plan => !unreconcilable.has(plan.id));
  const shownOrders = paperOrders.filter(order => !unreconcilable.has(order.planId));
  const projected = canonicalAutomaticLivePositions(
    shownPlans.map(plan => ({ ...plan, accountMode: 'live' as const, executionMode: 'automatic' as const })),
    shownOrders,
  );
  const items = projected.flatMap(({ plan, remainingQuantity }) => {
    const original = shownPlans.find(row => row.id === plan.id)!;
    if (isAuto(original) !== (origin === 'automatic')) return [];
    const order = shownOrders.find(row => row.planId === plan.id)!;
    return [holding({
      market: plan.market, symbol: plan.symbol, quantity: remainingQuantity, availableQuantity: remainingQuantity,
      averageEntryPrice: positive(order.averageFillPrice), currentPrice: null, marketValue: null,
      unrealizedPnl: null, unrealizedPnlPercent: null, side: plan.side, leverage: plan.leverage ?? null,
      liquidationPrice: null, marginMode: plan.marginMode ?? null,
        }, plan.exchange, origin === 'automatic' ? 'AUTO' : 'MANUAL', original, shownOrders, plan.id)];
  });
  return { ...safety, accountMode: 'paper', checkedAt: new Date().toISOString(), stale: false,
    ownershipVerified: true, blocker: null,
    // 대조 불가로 제외한 계획 수(0 이면 전부 증거 있음). 화면에서 숨기지 않고 알린다.
    unreconcilablePlanCount: unreconcilable.size, items };
}
