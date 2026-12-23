import type { CanonicalAccountSnapshot, CanonicalPosition, AccountProvider } from '../features/account-readonly/account-readonly.contract';
import { createVaultBackedAccountReaders } from '../features/account-readonly/account-readonly.runtime';
import type { TradingRepository } from './trade-automation.repository';
import type { TradingOrder, TradingPlan } from './trade-automation.types';
import { PRODUCTION_MIN_BITGET_LEVERAGE } from './trade-automation.types';
import { decryptTradingCredentials } from './trade-credential-vault.service';
import { tradingHistoryComplete } from './trade-history-completeness.service';

export const AUTOMATIC_LIVE_POSITION_ISOLATION_POLICY = 'manual-protected-auto-ledger-v1';
const TOLERANCE = 1e-8;
// 체결이 확정된 주문 상태.
export const EXECUTED_ORDER_STATES: ReadonlySet<string> = new Set(['PARTIALLY_FILLED', 'FILLED']);
// 부분체결 후 취소/만료는 거래소에서 정상적으로 나오는 결과다. 체결수량이
// 남아 있으면 그 수량은 실제 소유분이므로 체결로 인정해야 한다. 인정하지 않으면
// 자동 소유분이 과소 계산되어 청산이 OWNERSHIP_REQUIRED 로 막히고(포지션 방치),
// 보유 원장도 영구히 UNRESOLVED 로 남는다.
export const PARTIAL_TERMINAL_ORDER_STATES: ReadonlySet<string> = new Set(['CANCELED', 'CANCELLED', 'EXPIRED']);
const EXIT_PARENT = 'AUTO_EXIT_ENTRY_PLAN:';
const symbolKey = (value: string) => value.trim().toUpperCase().replace(/^KRW-/u, '');
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const automatic = (plan: TradingPlan) => plan.executionMode === 'automatic'
  || plan.signalReasons.includes('CANONICAL_LIVE_AUTO_HANDOFF')
  || plan.signalReasons.some((reason) => reason.startsWith(EXIT_PARENT));
const sameInstrument = (plan: TradingPlan, provider: AccountProvider, position: CanonicalPosition) =>
  plan.exchange === provider && symbolKey(plan.symbol) === symbolKey(position.symbol)
  && (provider !== 'kiwoom' && provider !== 'toss'
    || plan.market.toUpperCase() === position.market.toUpperCase());

export type AutomaticLiveOwnedPosition = Readonly<{ plan: TradingPlan; remainingQuantity: number }>;

/** Only actual canonical fills confer ownership. Plans and manual holdings never do. */
export function canonicalAutomaticLivePositions(plans: readonly TradingPlan[], orders: readonly TradingOrder[]): AutomaticLiveOwnedPosition[] {
  // Repository page bounds cannot prove that older AUTO fills never existed.
  if (!tradingHistoryComplete(plans, 200) || !tradingHistoryComplete(orders, 500)) {
    throw new Error('BACKGROUND_LIVE_OWNERSHIP_HISTORY_INCOMPLETE');
  }
  // Full history may contain up to 100,000 rows. Repeated find/filter scans
  // made ownership validation quadratic and could starve the worker's stop
  // supervision as a real account accumulated history. Index the complete
  // snapshot once; retain every fill and every exact exit-parent validation.
  const plansById = new Map<string, TradingPlan>();
  const exitsByEntryId = new Map<string, TradingPlan[]>();
  for (const plan of plans) {
    if (plansById.has(plan.id)) throw new Error('BACKGROUND_LIVE_CANONICAL_OWNERSHIP_AMBIGUOUS');
    plansById.set(plan.id, plan);
    if (plan.accountMode !== 'live' || !plan.reduceOnly || !automatic(plan)) continue;
    for (const parentId of new Set(plan.signalReasons.filter((reason) => reason.startsWith(EXIT_PARENT))
      .map((reason) => reason.slice(EXIT_PARENT.length)))) {
      const exits = exitsByEntryId.get(parentId) ?? [];
      exits.push(plan);
      exitsByEntryId.set(parentId, exits);
    }
  }
  const filled = (order: TradingOrder) => finite(order.filledQuantity) && order.filledQuantity > TOLERANCE
    && (EXECUTED_ORDER_STATES.has(order.state) || PARTIAL_TERMINAL_ORDER_STATES.has(order.state));
  const fillsByPlanId = new Map<string, TradingOrder[]>();
  const orderIds = new Set<string>();
  for (const order of orders) {
    if (orderIds.has(order.id)) throw new Error('BACKGROUND_LIVE_CANONICAL_OWNERSHIP_AMBIGUOUS');
    orderIds.add(order.id);
    const plan = plansById.get(order.planId);
    if (!plan && order.filledQuantity > TOLERANCE) throw new Error('BACKGROUND_LIVE_CANONICAL_PLAN_MISSING');
    if (plan?.accountMode === 'live' && automatic(plan)) {
      const executed = finite(order.filledQuantity) ? order.filledQuantity : 0;
      const claimsFill = EXECUTED_ORDER_STATES.has(order.state);
      const partialTerminal = PARTIAL_TERMINAL_ORDER_STATES.has(order.state) && executed > TOLERANCE;
      // 체결 상태인데 수량이 없거나, 체결 수량이 있는데 상태가 체결/부분체결/
      // 부분체결취소가 아니면 증거가 모순이다. 이때만 대조 실패로 막는다.
      if ((claimsFill !== executed > TOLERANCE) && !partialTerminal) {
        throw new Error('BACKGROUND_LIVE_CANONICAL_FILL_RECONCILIATION_REQUIRED');
      }
    }
    if (filled(order)) {
      const fills = fillsByPlanId.get(order.planId) ?? [];
      fills.push(order);
      fillsByPlanId.set(order.planId, fills);
    }
  }
  return plans.flatMap((plan) => {
    if (plan.accountMode !== 'live' || plan.reduceOnly || !automatic(plan)) return [];
    const entries = fillsByPlanId.get(plan.id) ?? [];
    if (entries.length === 0) return [];
    if (entries.length !== 1 || entries[0]!.userId !== plan.userId || entries[0]!.exchange !== plan.exchange) {
      throw new Error('BACKGROUND_LIVE_CANONICAL_OWNERSHIP_AMBIGUOUS');
    }
    let exited = 0;
    for (const exit of exitsByEntryId.get(plan.id) ?? []) {
      if (exit.userId !== plan.userId || exit.exchange !== plan.exchange
        || symbolKey(exit.symbol) !== symbolKey(plan.symbol) || exit.market !== plan.market) {
        throw new Error('BACKGROUND_LIVE_CANONICAL_EXIT_PARENT_MISMATCH');
      }
      const closingSide = plan.exchange === 'bitget'
        ? plan.side === 'long' ? 'short' : plan.side === 'short' ? 'long' : null
        : plan.side === 'buy' ? 'sell' : null;
      if (closingSide === null || exit.side !== closingSide
        || exit.signalReasons.filter((reason) => reason.startsWith(EXIT_PARENT)).length !== 1) {
        // A same-direction fill cannot reduce AUTO ownership, including partial
        // closes. Checking only fully closed budget reservations is too late.
        throw new Error('BACKGROUND_LIVE_CANONICAL_EXIT_DIRECTION_INVALID');
      }
      const exitOrders = fillsByPlanId.get(exit.id) ?? [];
      if (exitOrders.length > 1 || exitOrders.some((order) => order.userId !== plan.userId || order.exchange !== plan.exchange)) {
        throw new Error('BACKGROUND_LIVE_CANONICAL_OWNERSHIP_AMBIGUOUS');
      }
      exited += exitOrders.reduce((sum, order) => sum + order.filledQuantity, 0);
    }
    if (exited > entries[0]!.filledQuantity + TOLERANCE) throw new Error('BACKGROUND_LIVE_CANONICAL_EXIT_QUANTITY_DRIFT');
    const remainingQuantity = entries[0]!.filledQuantity - exited;
    return remainingQuantity > TOLERANCE ? [{ plan, remainingQuantity }] : [];
  });
}

/** Recomputed from fresh broker data; no baseline/adoption/synthetic fill is persisted. */
export function partitionAutomaticLiveProviderPositions(
  snapshot: Pick<CanonicalAccountSnapshot, 'provider' | 'positions'>,
  owned: readonly AutomaticLiveOwnedPosition[],
) {
  if (!Array.isArray(snapshot.positions)) throw new Error('BACKGROUND_LIVE_PROVIDER_POSITIONS_UNAVAILABLE');
  const manualProtected: CanonicalPosition[] = [];
  const automaticOwned: CanonicalPosition[] = [];
  const seen = new Set<string>();
  for (const position of snapshot.positions) {
    if (snapshot.provider === 'upbit' && symbolKey(position.symbol) === 'KRW') continue;
    if (!finite(position.quantity)) throw new Error('BACKGROUND_LIVE_PROVIDER_POSITION_QUANTITY_UNAVAILABLE');
    // Even broker dust is protected manual property. Tolerance is for AUTO
    // reconciliation, never permission to buy into or sell a manual holding.
    if (position.quantity === 0) continue;
    if (snapshot.provider !== 'bitget' && position.quantity < 0) throw new Error('BACKGROUND_LIVE_CASH_SHORT_POSITION_FORBIDDEN');
    const key = `${position.market.toUpperCase()}:${symbolKey(position.symbol)}${snapshot.provider === 'bitget'
      // 비트겟은 hedge_mode 를 쓰므로 같은 심볼에 long/short 포지션이 동시에 존재한다.
      // 심볼만으로 중복을 판정하면 정상적인 헤지 포지션이 AMBIGUOUS 로 오판되어
      // 보유 원장이 영구히 UNRESOLVED 가 된다(실측: FIGHTUSDT long+short).
      ? `:${String(position.side ?? '').toLowerCase()}` : ''}`;
    if (!symbolKey(position.symbol) || seen.has(key)) throw new Error('BACKGROUND_LIVE_PROVIDER_POSITION_AMBIGUOUS');
    seen.add(key);
    const matches = owned.filter(({ plan }) => sameInstrument(plan, snapshot.provider, position));
    if (matches.length === 0) { manualProtected.push(position); continue; }
    if (matches.length !== 1) throw new Error('BACKGROUND_LIVE_CANONICAL_OWNERSHIP_AMBIGUOUS');
    const match = matches[0]!;
    if (snapshot.provider === 'bitget' && String(position.side).toLowerCase() !== match.plan.side) {
      throw new Error('BACKGROUND_LIVE_PROVIDER_POSITION_SIDE_MISMATCH');
    }
    if (snapshot.provider === 'bitget' && position.leverage !== match.plan.leverage) throw new Error('BACKGROUND_LIVE_PROVIDER_LEVERAGE_DRIFT');
    if (!finite(position.availableQuantity)) throw new Error('BACKGROUND_LIVE_POSITION_QUANTITY_DRIFT');
    const providerQuantity = Math.abs(position.quantity);
    const availableQuantity = Math.abs(position.availableQuantity);
    if (snapshot.provider === 'bitget') {
      // 선물은 포지션 단위로 소유가 분리되므로 엄격히 일치해야 한다.
      if (Math.abs(providerQuantity - match.remainingQuantity) > Math.max(TOLERANCE, match.remainingQuantity * 1e-6)
        || Math.abs(availableQuantity - match.remainingQuantity) > Math.max(TOLERANCE, match.remainingQuantity * 1e-6)) {
        throw new Error('BACKGROUND_LIVE_POSITION_QUANTITY_DRIFT');
      }
    } else if (providerQuantity + TOLERANCE < match.remainingQuantity
      || availableQuantity + TOLERANCE < match.remainingQuantity) {
      // 현물은 같은 코인을 수동 보유와 섞어 보관한다(계좌 잔고는 소유 구분이 없다).
      // "전량 일치"를 요구하면 대표님이 같은 코인을 조금이라도 들고 있는 한
      // 자동 청산이 영구히 차단된다(실측: 12/09 수동 BTC 보유 → DRIFT).
      // 자동 소유분 이상의 잔량은 그대로 수동 보호분으로 남고, 청산 수량은
      // assertAutomaticLiveTargetIsolation 이 부모 잔여수량 이하로 제한한다.
      // 자동 소유분조차 없으면(=잔고 부족) 이전과 동일하게 DRIFT 로 막는다.
      throw new Error('BACKGROUND_LIVE_POSITION_QUANTITY_DRIFT');
    }
    automaticOwned.push(position);
  }
  for (const position of owned.filter(({ plan }) => plan.exchange === snapshot.provider)) {
    if (!automaticOwned.some((row) => sameInstrument(position.plan, snapshot.provider, row))) {
      throw new Error('BACKGROUND_LIVE_OWNED_POSITION_MISSING');
    }
  }
  return { manualProtected, automaticOwned };
}

export function assertAutomaticLiveSnapshotIsolation(snapshot: CanonicalAccountSnapshot, owned: readonly AutomaticLiveOwnedPosition[], maximumLeverage = 10) {
  if (!snapshot.connected || snapshot.stale || snapshot.status !== 'CONNECTED' || snapshot.errorCode != null) {
    throw new Error('BACKGROUND_LIVE_ACCOUNT_SNAPSHOT_NOT_FRESH');
  }
  if (!Array.isArray(snapshot.openOrders)) throw new Error('BACKGROUND_LIVE_OPEN_ORDERS_UNAVAILABLE');
  // 미체결 주문이 하나라도 있으면 전부 차단하는 규칙은 안전해 보이지만,
  // 대표님이 거래소 앱에서 직접 넣어둔 다른 종목 지정가 1건 때문에 자동매매
  // 전체가 영구 차단된다(실측: FIGHTUSDT 매도 지정가 → liveEntryWarmupComplete=false).
  // 종목·잔량을 식별할 수 있는 주문은 그 종목의 신규 진입만 막고(아래
  // assertAutomaticLiveTargetIsolation), 식별할 수 없는 주문은 계속 전체를 막는다.
  for (const order of snapshot.openOrders) {
    if (!symbolKey(String(order.symbol ?? ''))) throw new Error('BACKGROUND_LIVE_OPEN_ORDERS_UNRECONCILED');
    if (!finite(order.remainingQuantity) || order.remainingQuantity <= TOLERANCE) {
      throw new Error('BACKGROUND_LIVE_OPEN_ORDERS_UNRECONCILED');
    }
  }
  const partition = partitionAutomaticLiveProviderPositions(snapshot, owned);
  if (snapshot.provider === 'bitget') {
    // 롱·숏을 동시에 운용하려면 계정이 hedge_mode 여야 한다(같은 심볼에 롱/숏 공존).
    // 원웨이만 허용하면 대표님 계정 설정과 충돌해 선물 자동진입이 영구 차단된다.
    // 두 모드 모두 허용하되, hedge 계정은 포지션 방향(long/short)이 반드시 있어야
    // 청산·중복판정이 어긋나지 않는다.
    const positionMode = String(snapshot.positionMode ?? '').trim().toLowerCase();
    if (positionMode !== 'one_way_mode' && positionMode !== 'hedge_mode') {
      throw new Error('BITGET_POSITION_MODE_UNSUPPORTED');
    }
    for (const position of [...partition.manualProtected, ...partition.automaticOwned]) {
      if (position.marginMode !== 'isolated') throw new Error('BITGET_MARGIN_MODE_MISMATCH');
      if (!Number.isInteger(position.leverage) || position.leverage! < PRODUCTION_MIN_BITGET_LEVERAGE || position.leverage! > maximumLeverage) throw new Error('BITGET_LEVERAGE_LIMIT');
      if (positionMode === 'hedge_mode') {
        const side = String(position.side ?? '').trim().toLowerCase();
        if (side !== 'long' && side !== 'short') throw new Error('BITGET_HEDGE_POSITION_SIDE_REQUIRED');
      }
    }
  }
  return partition;
}

export function assertAutomaticLiveTargetIsolation(snapshot: CanonicalAccountSnapshot, owned: readonly AutomaticLiveOwnedPosition[], plan: TradingPlan) {
  const partition = assertAutomaticLiveSnapshotIsolation(snapshot, owned);
  if (snapshot.provider !== plan.exchange) throw new Error('BACKGROUND_LIVE_ACCOUNT_PROVIDER_MISMATCH');
  // 같은 종목에 미체결 주문이 남아 있으면 그 종목의 신규 진입은 막는다. 수동
  // 주문이 체결되면 자동 진입분과 섞여 소유 구분이 깨지기 때문이다. 청산은
  // 자동 소유분 상한 안에서만 나가므로 막지 않는다(막으면 보호가 사라진다).
  if (!plan.reduceOnly
    && (snapshot.openOrders ?? []).some((order) => symbolKey(String(order.symbol ?? '')) === symbolKey(plan.symbol))) {
    throw new Error('BACKGROUND_LIVE_OPEN_ORDER_ON_TARGET');
  }
  // 헷지 계정은 같은 심볼의 반대 방향 포지션이 정상이다. 방향까지 같을 때만
  // '이미 보유/수동 보호 자산'으로 판정해 롱·숏 동시 운용을 막지 않는다.
  const hedge = snapshot.provider === 'bitget'
    && String(snapshot.positionMode ?? '').trim().toLowerCase() === 'hedge_mode';
  const planHoldSide = plan.side === 'short' || plan.side === 'sell' ? 'short' : 'long';
  const sameDirection = (position: CanonicalPosition) =>
    !hedge || String(position.side ?? '').trim().toLowerCase() === planHoldSide;
  if (partition.manualProtected.some((position) => sameInstrument(plan, snapshot.provider, position)
    && sameDirection(position))) {
    throw new Error('BACKGROUND_LIVE_MANUAL_ASSET_PROTECTED');
  }
  if (!plan.reduceOnly) {
    if (partition.automaticOwned.some((position) => sameInstrument(plan, snapshot.provider, position)
      && sameDirection(position))) {
      throw new Error('BACKGROUND_LIVE_AUTOMATIC_POSITION_ALREADY_OPEN');
    }
    return;
  }
  const parentId = plan.signalReasons.find((reason) => reason.startsWith(EXIT_PARENT))?.slice(EXIT_PARENT.length);
  const parent = owned.find((position) => position.plan.id === parentId
    && position.plan.userId === plan.userId && sameInstrument(position.plan, snapshot.provider, {
      symbol: plan.symbol, market: plan.market,
    } as CanonicalPosition));
  if (!parent || !finite(plan.quantity) || plan.quantity <= 0 || plan.quantity > parent.remainingQuantity + TOLERANCE) {
    throw new Error('BACKGROUND_LIVE_CANONICAL_EXIT_OWNERSHIP_REQUIRED');
  }
  if (snapshot.provider === 'bitget' && plan.side !== (parent.plan.side === 'long' ? 'short' : 'long')
    || snapshot.provider !== 'bitget' && plan.side !== 'sell') throw new Error('REDUCE_ONLY_SIDE_INVALID');
}

/** Execution stores secretKey; the Kiwoom read-only provider uses appSecret. No vault write. */
export function automaticExecutionReadonlyCredentials(provider: AccountProvider, raw: Record<string, string>) {
  if (provider !== 'kiwoom') return raw;
  const appSecret = typeof raw.appSecret === 'string' ? raw.appSecret.trim() : '';
  const secretKey = typeof raw.secretKey === 'string' ? raw.secretKey.trim() : '';
  if (appSecret && secretKey && appSecret !== secretKey) throw new Error('CREDENTIALS_UNAVAILABLE');
  return { ...raw, appSecret: appSecret || secretKey };
}

/** Uses the execution connection's encrypted vault, with a transport restricted to reads. */
export async function readAutomaticLiveExecutionAccount(repository: TradingRepository, userId: string, provider: AccountProvider) {
  const readers = createVaultBackedAccountReaders({
    decryptCredentials: (envelope) => automaticExecutionReadonlyCredentials(provider, decryptTradingCredentials(envelope)),
    repositoryFactory: (owner) => ({
      async get(requester, requestedProvider) {
        if (owner !== userId || requester !== owner || requestedProvider !== provider) throw new Error('ACCOUNT_READONLY_USER_SCOPE_MISMATCH');
        const connection = await repository.getConnection(userId, provider);
        if (!connection || connection.accountMode !== 'live') return null;
        return { ...connection, provider, userId, encryptedCredentials: connection.encryptedCredentials ?? null };
      },
      async save() { throw new Error('READONLY_REQUEST_REJECTED'); },
      async remove() { throw new Error('READONLY_REQUEST_REJECTED'); },
    }),
  });
  return readers[provider]!({ userId, accessToken: 'server-execution-readonly' });
}

export function automaticLiveIsolationReceipt(snapshot: CanonicalAccountSnapshot, owned: readonly AutomaticLiveOwnedPosition[], maximumLeverage: number) {
  const partition = assertAutomaticLiveSnapshotIsolation(snapshot, owned, maximumLeverage);
  return {
    policyVersion: AUTOMATIC_LIVE_POSITION_ISOLATION_POLICY, provider: snapshot.provider,
    ready: true, manualProtectedPositionCount: partition.manualProtected.length,
    automaticOwnedPositionCount: partition.automaticOwned.length, ambiguousPositionCount: 0,
    manualEntryBlocked: true, canonicalExitOnly: true, fresh: true,
    orderRequests: 0, cancelRequests: 0, amendRequests: 0, transferRequests: 0, withdrawalRequests: 0,
    liveTradingAuthorityGranted: false, autoTradingAuthorityGranted: false,
  };
}
