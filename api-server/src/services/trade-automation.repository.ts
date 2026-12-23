import type { SupabaseClient } from '@supabase/supabase-js';
import { getSupabase, getUserSupabase, hasSupabaseServerKey } from '../lib/supabase';
import {
  DEFAULT_TRADING_POLICY,
  PRODUCTION_MEMBER_MAX_SINGLE_ENTRY_KRW,
  type AutoRunAuditEntry,
  type AutoRunControl,
  type ExchangeConnection,
  type TradingAssetClass,
  type TradingExchange,
  type TradingOrder,
  type TradingOrderEvent,
  type TradingOrderState,
  type TradingPlan,
  type TradingPolicy,
} from './trade-automation.types';
import { normalizeTradingPolicy } from './trade-automation-risk.service';
import { readCompleteTradingHistory } from './trade-history-completeness.service';
import { automaticLiveBudgetRequired, serverOwnedAutomaticLiveLedger, projectAutomaticLiveBudget, assertAutomaticLiveBudgetProjection,
  type AutomaticLiveBudgetCharge, type AutomaticLiveBudgetSnapshot } from './automatic-live-budget.service';

export type AtomicOrderResult = {
  order: TradingOrder;
  inserted: boolean;
};

export type AtomicTransitionResult = {
  order: TradingOrder;
  applied: boolean;
};

export interface TradingRepository {
  getGlobalEmergencyStop(): Promise<boolean>;
  setGlobalEmergencyStop(stopped: boolean, changedBy: string): Promise<void>;
  getPolicy(userId: string): Promise<TradingPolicy>;
  savePolicy(userId: string, policy: TradingPolicy): Promise<TradingPolicy>;
  getConnections(userId: string): Promise<ExchangeConnection[]>;
  getConnection(userId: string, exchange: TradingExchange): Promise<ExchangeConnection | null>;
  saveConnection(connection: ExchangeConnection): Promise<void>;
  deleteConnection(userId: string, exchange: TradingExchange): Promise<void>;
  findPlanByIdempotency(userId: string, key: string): Promise<TradingPlan | null>;
  getPlan(userId: string, id: string): Promise<TradingPlan | null>;
  listPlans(userId: string): Promise<TradingPlan[]>;
  insertPlan(plan: TradingPlan): Promise<{ plan: TradingPlan; inserted: boolean }>;
  compareAndSetPlan(plan: TradingPlan, expectedState: TradingOrderState, expectedVersion: number): Promise<TradingPlan | null>;
  savePlan(plan: TradingPlan): Promise<void>;
  getOrder(userId: string, id: string): Promise<TradingOrder | null>;
  findOrderByPlan(userId: string, planId: string): Promise<TradingOrder | null>;
  createOrderAtomic(order: TradingOrder, event: TradingOrderEvent, expectedPlanState: TradingOrderState): Promise<AtomicOrderResult | null>;
  transitionOrderAtomic(
    order: TradingOrder,
    expectedState: TradingOrderState,
    expectedVersion: number,
    event: TradingOrderEvent,
  ): Promise<AtomicTransitionResult>;
  claimOrderExecution(order: TradingOrder, expectedVersion: number, claimId: string): Promise<TradingOrder | null>;
  claimAutomaticLiveEntry?(order: TradingOrder, expectedVersion: number, claimId: string): Promise<TradingOrder | null>;
  assertAutomaticLiveEntryBudget?(plan: TradingPlan): Promise<void>;
  readAutomaticLiveBudgetGuard?(): Promise<{ ready: boolean; version: string }>;
  saveOrder(order: TradingOrder): Promise<void>;
  listOrders(userId: string): Promise<TradingOrder[]>;
  appendEvent(event: TradingOrderEvent): Promise<void>;
  listEvents(userId: string): Promise<TradingOrderEvent[]>;
  /** Account-owned scoped replay, without a user-wide 1,000-event truncation. */
  listEventsForOrder?(userId: string, orderId: string): Promise<TradingOrderEvent[]>;
  /** Automatic run (작동/정지) metadata; absent storage reads as the default record. */
  getRunControl?(userId: string): Promise<AutoRunControl>;
  saveRunControl?(userId: string, control: AutoRunControl): Promise<void>;
  /** Server-written audit trail for run/stop/auto-stop/kill-switch. */
  appendRunAudit?(entry: AutoRunAuditEntry): Promise<void>;
  listRunAudit?(userId: string, limit: number): Promise<AutoRunAuditEntry[]>;
  /** Admin global stop only: members that still have an open (cancelable) order. Server key required. */
  listOpenOrderUserIds?(): Promise<string[]>;
}

const OPEN_ORDER_STATES = ['SUBMITTED', 'ACCEPTED', 'PARTIALLY_FILLED', 'CANCEL_REQUESTED', 'RECOVERY_REQUIRED'];

export const DEFAULT_AUTO_RUN_CONTROL: AutoRunControl = Object.freeze({
  liveConfirmedMarkets: [] as TradingAssetClass[],
  lastAction: null,
  lastReason: null,
  changedAt: null,
}) as AutoRunControl;

const AUTO_RUN_ASSET_CLASSES: readonly TradingAssetClass[] = ['domestic_stock', 'us_stock', 'crypto_spot', 'crypto_futures'];
const AUTO_RUN_ACTIONS = ['RUN', 'STOP', 'AUTO_STOP', 'KILL_SWITCH'] as const;

function autoRunMarkets(value: unknown): TradingAssetClass[] {
  if (!Array.isArray(value)) return [];
  return AUTO_RUN_ASSET_CLASSES.filter((market) => value.includes(market));
}

export function normalizeAutoRunControl(value: unknown): AutoRunControl {
  const row = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const action = (AUTO_RUN_ACTIONS as readonly unknown[]).includes(row.lastAction) ? row.lastAction as AutoRunControl['lastAction'] : null;
  return {
    liveConfirmedMarkets: autoRunMarkets(row.liveConfirmedMarkets),
    lastAction: action,
    lastReason: typeof row.lastReason === 'string' ? row.lastReason.slice(0, 120) : null,
    changedAt: typeof row.changedAt === 'string' && Number.isFinite(Date.parse(row.changedAt)) ? row.changedAt : null,
  };
}

function copy<T>(value: T): T {
  return structuredClone(value);
}

function planVersion(plan: TradingPlan) {
  return Number.isInteger(plan.version) && Number(plan.version) >= 0 ? Number(plan.version) : 0;
}

function orderVersion(order: TradingOrder) {
  return Number.isInteger(order.version) && Number(order.version) >= 0 ? Number(order.version) : 0;
}

function normalizedOrder(order: TradingOrder): TradingOrder {
  return {
    ...copy(order),
    version: orderVersion(order),
    remainingQuantity: order.remainingQuantity ?? (order.requestedQuantity == null
      ? null
      : Math.max(0, order.requestedQuantity - order.filledQuantity)),
    currentLimitPrice: order.currentLimitPrice ?? null,
    fills: copy(order.fills ?? []),
    feeAmount: order.feeAmount ?? null,
    feeCurrency: order.feeCurrency ?? null,
    taxAmount: order.taxAmount ?? null,
    taxCurrency: order.taxCurrency ?? null,
    settlementFxEvidence: order.settlementFxEvidence ?? null,
    paperFundingSettlementEvidence: order.paperFundingSettlementEvidence ?? null,
    exchangeCreatedAt: order.exchangeCreatedAt ?? null,
    exchangeUpdatedAt: order.exchangeUpdatedAt ?? null,
    cancelable: order.cancelable ?? null,
    providerStatusCode: order.providerStatusCode ?? null,
    nextRetryAt: order.nextRetryAt ?? null,
    lastReconciledAt: order.lastReconciledAt ?? null,
    manualReviewRequired: order.manualReviewRequired === true,
    cancelOperationId: order.cancelOperationId ?? null,
    executionClaimId: order.executionClaimId ?? null,
    recoveryLeaseOwner: order.recoveryLeaseOwner ?? null,
    recoveryLeaseUntil: order.recoveryLeaseUntil ?? null,
    protectionStatus: order.protectionStatus ?? 'NOT_REQUIRED',
    protectionErrorCode: order.protectionErrorCode ?? null,
    amendments: copy(order.amendments ?? []),
    lastAmendRequestId: order.lastAmendRequestId ?? null,
  };
}

export class InMemoryTradingRepository implements TradingRepository {
  private globalEmergencyStopped = false;
  private policies = new Map<string, TradingPolicy>();
  private connections = new Map<string, ExchangeConnection>();
  private plans = new Map<string, TradingPlan>();
  private orders = new Map<string, TradingOrder>();
  private events: TradingOrderEvent[] = [];
  private executionClaims = new Map<string, { id: string; claimedAt: number }>();
  private budgetHolds = new Map<string, AutomaticLiveBudgetCharge>();
  private budgetQueues = new Map<string, Promise<void>>();
  private runControls = new Map<string, AutoRunControl>();
  private runAudit: AutoRunAuditEntry[] = [];

  async getRunControl(userId: string) { return copy(this.runControls.get(userId) ?? normalizeAutoRunControl(DEFAULT_AUTO_RUN_CONTROL)); }
  async saveRunControl(userId: string, control: AutoRunControl) { this.runControls.set(userId, normalizeAutoRunControl(control)); }
  async appendRunAudit(entry: AutoRunAuditEntry) { this.runAudit.push(copy(entry)); }
  async listRunAudit(userId: string, limit: number) {
    return this.runAudit.filter((entry) => entry.userId === userId).slice(-Math.max(0, limit)).reverse().map(copy);
  }

  async getGlobalEmergencyStop() { return this.globalEmergencyStopped; }
  async setGlobalEmergencyStop(stopped: boolean, _changedBy: string) { this.globalEmergencyStopped = stopped; }
  async getPolicy(userId: string) { return copy(this.policies.get(userId) ?? normalizeTradingPolicy(DEFAULT_TRADING_POLICY)); }
  async savePolicy(userId: string, policy: TradingPolicy) { this.policies.set(userId, copy(policy)); return copy(policy); }
  async getConnections(userId: string) { return [...this.connections.values()].filter((item) => item.userId === userId).map(copy); }
  async getConnection(userId: string, exchange: TradingExchange) {
    const value = this.connections.get(`${userId}:${exchange}`);
    return value ? copy(value) : null;
  }
  async saveConnection(connection: ExchangeConnection) { this.connections.set(`${connection.userId}:${connection.exchange}`, copy(connection)); }
  async deleteConnection(userId: string, exchange: TradingExchange) { this.connections.delete(`${userId}:${exchange}`); }
  async findPlanByIdempotency(userId: string, key: string) {
    const value = [...this.plans.values()].find((item) => item.userId === userId && item.idempotencyKey === key);
    return value ? copy(value) : null;
  }
  async getPlan(userId: string, id: string) {
    const value = this.plans.get(id);
    return value?.userId === userId ? copy(value) : null;
  }
  async listPlans(userId: string) {
    return [...this.plans.values()].filter((item) => item.userId === userId)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)).map(copy);
  }
  async insertPlan(plan: TradingPlan) {
    const existing = [...this.plans.values()].find((item) => item.userId === plan.userId
      && item.idempotencyKey === plan.idempotencyKey);
    if (existing) return { plan: existing, inserted: false };
    Object.assign(plan, { ...copy(plan), version: planVersion(plan) });
    this.plans.set(plan.id, plan);
    return { plan, inserted: true };
  }
  async compareAndSetPlan(plan: TradingPlan, expectedState: TradingOrderState, expectedVersion: number) {
    const current = this.plans.get(plan.id);
    if (!current || current.userId !== plan.userId || current.state !== expectedState
      || planVersion(current) !== expectedVersion) return null;
    Object.assign(current, { ...copy(plan), version: expectedVersion + 1 });
    return current;
  }
  async savePlan(plan: TradingPlan) {
    const current = this.plans.get(plan.id);
    const normalized = { ...copy(plan), version: planVersion(plan) };
    if (current) {
      Object.assign(current, normalized);
      return;
    }
    Object.assign(plan, normalized);
    this.plans.set(plan.id, plan);
  }
  async getOrder(userId: string, id: string) {
    const value = this.orders.get(id);
    return value?.userId === userId ? normalizedOrder(value) : null;
  }
  async findOrderByPlan(userId: string, planId: string) {
    const value = [...this.orders.values()].find((item) => item.userId === userId && item.planId === planId);
    return value ? normalizedOrder(value) : null;
  }
  async createOrderAtomic(order: TradingOrder, event: TradingOrderEvent, expectedPlanState: TradingOrderState) {
    const plan = this.plans.get(order.planId);
    if (!plan || plan.userId !== order.userId || plan.state !== expectedPlanState) return null;
    const existing = [...this.orders.values()].find((item) => item.userId === order.userId
      && (item.planId === order.planId
        || (item.exchange === order.exchange && item.clientOrderId === order.clientOrderId)));
    if (existing) return { order: existing, inserted: false };
    Object.assign(order, normalizedOrder(order));
    this.orders.set(order.id, order);
    this.events.push(copy(event));
    return { order, inserted: true };
  }
  async transitionOrderAtomic(
    order: TradingOrder,
    expectedState: TradingOrderState,
    expectedVersion: number,
    event: TradingOrderEvent,
  ) {
    const current = this.orders.get(order.id);
    if (!current || current.userId !== order.userId || current.state !== expectedState
      || orderVersion(current) !== expectedVersion) {
      return { order: current ? normalizedOrder(current) : normalizedOrder(order), applied: false };
    }
    Object.assign(current, normalizedOrder({ ...copy(order), version: expectedVersion + 1 }));
    this.events.push(copy(event));
    this.executionClaims.delete(current.id);
    return { order: current, applied: true };
  }
  async claimOrderExecution(order: TradingOrder, expectedVersion: number, claimId: string) {
    const plan = this.plans.get(order.planId);
    if (plan && automaticLiveBudgetRequired(plan)) throw new Error('AUTOMATIC_LIVE_ATOMIC_BUDGET_CLAIM_REQUIRED');
    return this.claimExecution(order, expectedVersion, claimId);
  }
  private claimExecution(order: TradingOrder, expectedVersion: number, claimId: string) {
    const current = this.orders.get(order.id);
    if (!current || current.userId !== order.userId || current.state !== 'SUBMITTED'
      || orderVersion(current) !== expectedVersion || current.submissionStartedAt) return null;
    const previous = this.executionClaims.get(order.id);
    if (previous && Date.now() - previous.claimedAt < 30_000) return null;
    this.executionClaims.set(order.id, { id: claimId, claimedAt: Date.now() });
    Object.assign(current, normalizedOrder({ ...current, version: expectedVersion + 1, executionClaimId: claimId,
      updatedAt: new Date().toISOString() }));
    return current;
  }
  private async serializedBudget<T>(userId: string, operation: () => Promise<T>): Promise<T> {
    const prior = this.budgetQueues.get(userId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const tail = prior.then(() => current);
    this.budgetQueues.set(userId, tail);
    await prior;
    try { return await operation(); }
    finally { release(); if (this.budgetQueues.get(userId) === tail) this.budgetQueues.delete(userId); }
  }
  private async budgetSnapshot(userId: string): Promise<AutomaticLiveBudgetSnapshot> {
    const orders = await this.listOrders(userId);
    return { policy: await this.getPolicy(userId), emergencyStopped: this.globalEmergencyStopped,
      plans: await this.listPlans(userId), orders,
      holds: [...this.budgetHolds.values()].filter((hold) => orders.some((row) => row.id === hold.orderId)).map(copy) };
  }
  async claimAutomaticLiveEntry(order: TradingOrder, expectedVersion: number, claimId: string) {
    return this.serializedBudget(order.userId, async () => {
      const current = this.orders.get(order.id);
      if (!current || orderVersion(current) !== expectedVersion || current.submissionStartedAt) return null;
      const snapshot = await this.budgetSnapshot(order.userId);
      const projection = await projectAutomaticLiveBudget(snapshot, order.userId, order.id, (value) => {
        if (!value) throw new Error('AUTOMATIC_LIVE_BUDGET_POLICY_REQUIRED');
        return value;
      });
      assertAutomaticLiveBudgetProjection(projection, snapshot.holds);
      const claimed = this.claimExecution(order, expectedVersion, claimId);
      if (!claimed) return null;
      projection.releases.forEach((id) => this.budgetHolds.delete(id));
      this.budgetHolds.set(order.id, { orderId: projection.orderId, market: projection.market,
        instrument: projection.instrument, strategy: projection.strategy,
        amountKrw: projection.amountKrw, riskKrw: projection.riskKrw });
      return claimed;
    });
  }
  async assertAutomaticLiveEntryBudget(plan: TradingPlan) {
    return this.serializedBudget(plan.userId, async () => {
      const order = await this.findOrderByPlan(plan.userId, plan.id);
      if (!order || !order.executionClaimId || !this.budgetHolds.has(order.id)) {
        throw new Error('AUTOMATIC_LIVE_BUDGET_RESERVATION_REQUIRED');
      }
      const snapshot = await this.budgetSnapshot(plan.userId);
      const projection = await projectAutomaticLiveBudget(snapshot, plan.userId, order.id, (value) => {
        if (!value) throw new Error('AUTOMATIC_LIVE_BUDGET_POLICY_REQUIRED');
        return value;
      });
      assertAutomaticLiveBudgetProjection(projection, snapshot.holds);
    });
  }
  async saveOrder(order: TradingOrder) {
    const current = this.orders.get(order.id);
    const normalized = normalizedOrder(order);
    if (current) {
      Object.assign(current, normalized);
      return;
    }
    Object.assign(order, normalized);
    this.orders.set(order.id, order);
  }
  async listOrders(userId: string) {
    return [...this.orders.values()].filter((item) => item.userId === userId)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)).map(normalizedOrder);
  }
  async listOpenOrderUserIds() {
    return [...new Set([...this.orders.values()]
      .filter((item) => OPEN_ORDER_STATES.includes(item.state)).map((item) => item.userId))].sort();
  }
  async appendEvent(event: TradingOrderEvent) { this.events.push(copy(event)); }
  async listEvents(userId: string) { return this.events.filter((item) => item.userId === userId).map(copy); }
  async listEventsForOrder(userId: string, orderId: string) {
    return this.events.filter((item) => item.userId === userId && item.orderId === orderId).map(copy);
  }
}

function databaseError() {
  return new Error('TRADE_AUTOMATION_STORAGE_UNAVAILABLE');
}

function assertOwner(actual: string, expected: string) {
  if (actual !== expected) throw new Error('USER_SCOPE_MISMATCH');
}

function isUniqueViolation(error: unknown) {
  return error !== null && typeof error === 'object' && 'code' in error
    && String((error as { code?: unknown }).code) === '23505';
}

function firstRecord(value: unknown): Record<string, unknown> | null {
  const candidate = Array.isArray(value) ? value[0] : value;
  return candidate !== null && typeof candidate === 'object' && !Array.isArray(candidate)
    ? candidate as Record<string, unknown> : null;
}

function planRow(plan: TradingPlan) {
  return {
    user_id: plan.userId,
    id: plan.id,
    idempotency_key: plan.idempotencyKey,
    state: plan.state,
    version: planVersion(plan),
    payload: { ...plan, version: planVersion(plan) },
    approval_expires_at: plan.approvalExpiresAt,
    updated_at: plan.updatedAt,
  };
}

function orderRow(order: TradingOrder) {
  const normalized = normalizedOrder(order);
  return {
    user_id: normalized.userId,
    id: normalized.id,
    plan_id: normalized.planId,
    client_order_id: normalized.clientOrderId,
    exchange_order_id: normalized.exchangeOrderId,
    exchange: normalized.exchange,
    state: normalized.state,
    version: orderVersion(normalized),
    remaining_quantity: normalized.remainingQuantity,
    fills: normalized.fills,
    fee_amount: normalized.feeAmount,
    fee_currency: normalized.feeCurrency,
    exchange_created_at: normalized.exchangeCreatedAt,
    exchange_updated_at: normalized.exchangeUpdatedAt,
    cancelable: normalized.cancelable,
    provider_status_code: normalized.providerStatusCode,
    next_retry_at: normalized.nextRetryAt,
    last_reconciled_at: normalized.lastReconciledAt,
    manual_review_required: normalized.manualReviewRequired,
    protection_status: normalized.protectionStatus,
    protection_error_code: normalized.protectionErrorCode,
    payload: normalized,
    updated_at: normalized.updatedAt,
  };
}

function createScopedTradingRepository(
  client: SupabaseClient,
  secureClient: () => SupabaseClient,
  authenticatedUserId: string,
  maximumSingleEntryKrw: number,
): TradingRepository {
  const owned = (userId: string) => assertOwner(userId, authenticatedUserId);
  const writeClientForPlan = (plan: TradingPlan) => serverOwnedAutomaticLiveLedger(plan) ? secureClient() : client;
  const writeClientForOrder = async (order: Pick<TradingOrder, 'userId' | 'planId'>) => {
    owned(order.userId);
    const result = await client.from('trade_order_plans').select('payload')
      .eq('user_id', order.userId).eq('id', order.planId).maybeSingle();
    if (result.error) throw databaseError();
    // Missing/hidden parents do not justify privileged writes. Ordinary RLS/FK
    // still rejects them; never use a client-provided executionMode as proof.
    return result.data?.payload ? writeClientForPlan(result.data.payload as TradingPlan) : client;
  };
  const budgetOperation = async (order: TradingOrder, expectedVersion: number, claimId: string, verifyOnly: boolean) => {
    owned(order.userId);
    if (!claimId) throw new Error('AUTOMATIC_LIVE_BUDGET_CLAIM_REQUIRED');
    const privileged = secureClient();
    // This bounded retry only handles a confirmed pre-mutation snapshot race.
    // A network/unknown result is never retried or interpreted as no order.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const read = await privileged.rpc('read_automatic_live_budget_snapshot', { p_user_id: order.userId });
      if (read.error || !read.data) throw new Error('AUTOMATIC_LIVE_BUDGET_STORAGE_UNAVAILABLE');
      const snapshot = read.data as AutomaticLiveBudgetSnapshot;
      const current = snapshot.orders?.find((row) => row.id === order.id);
      if (!current || orderVersion(current) !== expectedVersion) return null;
      const projection = await projectAutomaticLiveBudget(snapshot, order.userId, order.id,
        (value) => normalizeTradingPolicy(value, maximumSingleEntryKrw));
      const result = await privileged.rpc('reserve_automatic_live_entry_budget', {
        p_user_id: order.userId, p_order_id: order.id, p_claim_id: claimId,
        p_expected_snapshot: snapshot, p_projection: projection, p_verify_only: verifyOnly,
      });
      if (result.error?.code === '40001') continue; // Confirmed whole-transaction rollback, not network uncertainty.
      if (result.error || !result.data) throw new Error('AUTOMATIC_LIVE_BUDGET_STORAGE_UNAVAILABLE');
      const response = result.data as { status: string; order?: TradingOrder; blockCode?: string };
      if (response.status === 'SNAPSHOT_STALE') continue;
      if (response.status === 'CLAIM_UNAVAILABLE') return null;
      if (response.status === 'BLOCKED') throw new Error(response.blockCode ?? 'AUTOMATIC_LIVE_BUDGET_BLOCKED');
      if (response.status !== 'RESERVED' || !response.order) throw new Error('AUTOMATIC_LIVE_BUDGET_RESPONSE_INVALID');
      return normalizedOrder(response.order);
    }
    throw new Error('AUTOMATIC_LIVE_BUDGET_SNAPSHOT_CHANGED');
  };
  const completeHistory = async <T>(table: 'trade_order_plans' | 'trade_orders', userId: string,
    project: (value: unknown) => T) => {
    owned(userId);
    return readCompleteTradingHistory<T>({
      async snapshot() {
        const { data, error, count } = await client.from(table).select('updated_at', { count: 'exact' })
          .eq('user_id', userId).order('updated_at', { ascending: false }).limit(1);
        if (error || count == null) throw databaseError();
        return { count, lastUpdatedAt: data?.[0]?.updated_at ?? null };
      },
      async page(afterId, pageSize) {
        let query = client.from(table).select('id,updated_at,payload').eq('user_id', userId)
          .order('id', { ascending: true }).limit(pageSize);
        if (afterId != null) query = query.gt('id', afterId);
        const { data, error } = await query;
        if (error) throw databaseError();
        return data ?? [];
      },
      project,
    });
  };

  /**
   * 정책(trade_automation_profiles) 전용 클라이언트. 서버 키가 있으면 그것을,
   * 없으면 회원 토큰 클라이언트를 쓴다. 어느 쪽이든 조회/저장은 항상
   * 인증된 회원의 user_id로만 수행된다(owned() 가드).
   */
  const policyClient = () => {
    try { return secureClient(); } catch { return client; }
  };

  const selectPlanByIdempotency = async (userId: string, key: string) => {
    owned(userId);
    const { data, error } = await client.from('trade_order_plans').select('payload')
      .eq('user_id', userId).eq('idempotency_key', key).maybeSingle();
    if (error) throw databaseError();
    return data?.payload as TradingPlan | null;
  };
  const selectOrderByPlan = async (userId: string, planId: string) => {
    owned(userId);
    const { data, error } = await client.from('trade_orders').select('payload')
      .eq('user_id', userId).eq('plan_id', planId).maybeSingle();
    if (error) throw databaseError();
    return data?.payload ? normalizedOrder(data.payload as TradingOrder) : null;
  };

  return {
    async getGlobalEmergencyStop() {
      try {
        const { data, error } = await secureClient().from('trade_system_controls')
          .select('emergency_stopped').eq('control_key', 'global').maybeSingle();
        if (error || !data) return true;
        return data.emergency_stopped === true;
      } catch {
        return true;
      }
    },
    async setGlobalEmergencyStop(stopped, changedBy) {
      owned(changedBy);
      const { error } = await secureClient().from('trade_system_controls').upsert({
        control_key: 'global', emergency_stopped: stopped, changed_by: changedBy,
        updated_at: new Date().toISOString(),
      }, { onConflict: 'control_key' });
      if (error) throw databaseError();
    },
    async getPolicy(userId) {
      owned(userId);
      // 회원별 정책은 서버 키로 읽는다. 브라우저 토큰 테이블 권한은 관리자 전용으로
      // 남아 있고(직접 테이블 접근 차단), 서버는 항상 요청 회원의 user_id로만 조회한다.
      const { data, error } = await policyClient().from('trade_automation_profiles').select('payload')
        .eq('user_id', userId).maybeSingle();
      if (error) throw databaseError();
      return normalizeTradingPolicy(
        (data?.payload ?? DEFAULT_TRADING_POLICY) as Partial<TradingPolicy>,
        maximumSingleEntryKrw,
      );
    },
    async savePolicy(userId, policy) {
      owned(userId);
      // 저장도 같은 이유로 서버 키를 쓴다(회원 본인 행만, user_id 강제).
      const { error } = await policyClient().from('trade_automation_profiles').upsert({
        user_id: userId, payload: policy, updated_at: new Date().toISOString(),
      }, { onConflict: 'user_id' });
      if (error) throw databaseError();
      return policy;
    },
    async getRunControl(userId) {
      owned(userId);
      // 쓰기(saveRunControl)와 같은 저장 경로로 읽는다(관리자 전용 RLS 우회 금지, 본인 행만).
      const { data, error } = await policyClient().from('trade_automation_run_controls')
        .select('live_confirmed_markets,last_action,last_reason,changed_at')
        .eq('user_id', userId).maybeSingle();
      if (error) throw new Error('AUTO_RUN_STORAGE_UNAVAILABLE');
      return normalizeAutoRunControl(data ? {
        liveConfirmedMarkets: data.live_confirmed_markets,
        lastAction: data.last_action,
        lastReason: data.last_reason,
        changedAt: data.changed_at,
      } : DEFAULT_AUTO_RUN_CONTROL);
    },
    async saveRunControl(userId, control) {
      owned(userId);
      const normalized = normalizeAutoRunControl(control);
      // Server-only write: members can read but never forge their run record.
      const { error } = await secureClient().from('trade_automation_run_controls').upsert({
        user_id: userId,
        live_confirmed_markets: normalized.liveConfirmedMarkets,
        last_action: normalized.lastAction,
        last_reason: normalized.lastReason,
        changed_at: normalized.changedAt,
        updated_at: new Date().toISOString(),
      }, { onConflict: 'user_id' });
      if (error) throw new Error('AUTO_RUN_STORAGE_UNAVAILABLE');
    },
    async appendRunAudit(entry) {
      owned(entry.userId);
      const { error } = await secureClient().from('trade_automation_run_audit').insert({
        id: entry.id,
        user_id: entry.userId,
        action: entry.action,
        reason: entry.reason,
        actor: entry.actor,
        live_markets: entry.liveMarkets,
        paper_markets: entry.paperMarkets,
        created_at: entry.createdAt,
      });
      if (error) throw new Error('AUTO_RUN_AUDIT_STORAGE_UNAVAILABLE');
    },
    async listRunAudit(userId, limit) {
      owned(userId);
      const { data, error } = await client.from('trade_automation_run_audit')
        .select('id,user_id,action,reason,actor,live_markets,paper_markets,created_at')
        .eq('user_id', userId).order('created_at', { ascending: false })
        .limit(Math.max(1, Math.min(50, limit)));
      if (error) throw new Error('AUTO_RUN_AUDIT_STORAGE_UNAVAILABLE');
      return (data ?? []).map((row) => ({
        id: String(row.id),
        userId: String(row.user_id),
        action: String(row.action) as AutoRunAuditEntry['action'],
        reason: row.reason == null ? null : String(row.reason),
        actor: row.actor === 'system' ? 'system' as const : 'member' as const,
        liveMarkets: autoRunMarkets(row.live_markets),
        paperMarkets: autoRunMarkets(row.paper_markets),
        createdAt: String(row.created_at),
      }));
    },
    async getConnections(userId) {
      owned(userId);
      const { data, error } = await client.from('trade_exchange_connections')
        .select('user_id,exchange,account_mode,configured,last_verified_at,last_error_code,updated_at')
        .eq('user_id', userId);
      if (error) throw databaseError();
      return (data ?? []).map(toConnection);
    },
    async getConnection(userId, exchange) {
      owned(userId);
      const { data, error } = await secureClient().from('trade_exchange_connections').select('*')
        .eq('user_id', userId).eq('exchange', exchange).maybeSingle();
      if (error) throw databaseError();
      return data ? toConnection(data) : null;
    },
    async saveConnection(connection) {
      owned(connection.userId);
      const { error } = await secureClient().from('trade_exchange_connections').upsert({
        user_id: connection.userId, exchange: connection.exchange, account_mode: connection.accountMode,
        encrypted_credentials: connection.encryptedCredentials, configured: connection.configured,
        last_verified_at: connection.lastVerifiedAt, last_error_code: connection.lastErrorCode,
        updated_at: connection.updatedAt,
      }, { onConflict: 'user_id,exchange' });
      if (error) throw databaseError();
    },
    async deleteConnection(userId, exchange) {
      owned(userId);
      const { error } = await secureClient().from('trade_exchange_connections')
        .delete().eq('user_id', userId).eq('exchange', exchange);
      if (error) throw databaseError();
    },
    async findPlanByIdempotency(userId, key) { return selectPlanByIdempotency(userId, key); },
    async getPlan(userId, id) {
      owned(userId);
      const { data, error } = await client.from('trade_order_plans').select('payload')
        .eq('user_id', userId).eq('id', id).maybeSingle();
      if (error) throw databaseError();
      return data?.payload as TradingPlan | null;
    },
    async listPlans(userId) {
      return completeHistory('trade_order_plans', userId, (value) => value as TradingPlan);
    },
    async insertPlan(plan) {
      owned(plan.userId);
      const { error } = await writeClientForPlan(plan).from('trade_order_plans').insert(planRow(plan));
      if (!error) return { plan: { ...plan, version: planVersion(plan) }, inserted: true };
      if (!isUniqueViolation(error)) throw databaseError();
      const existing = await selectPlanByIdempotency(plan.userId, plan.idempotencyKey);
      if (!existing) throw databaseError();
      return { plan: existing, inserted: false };
    },
    async compareAndSetPlan(plan, expectedState, expectedVersion) {
      owned(plan.userId);
      const payload = { ...plan, version: expectedVersion, updatedAt: plan.updatedAt };
      const { data, error } = await writeClientForPlan(plan).rpc('transition_trade_plan_atomic', {
        p_user_id: plan.userId,
        p_plan_id: plan.id,
        p_expected_state: expectedState,
        p_expected_version: expectedVersion,
        p_next_state: plan.state,
        p_payload: payload,
      });
      if (error) throw databaseError();
      return data ? data as TradingPlan : null;
    },
    async savePlan(plan) {
      owned(plan.userId);
      const { error } = await writeClientForPlan(plan).from('trade_order_plans').upsert(planRow(plan), { onConflict: 'user_id,id' });
      if (error) throw databaseError();
    },
    async getOrder(userId, id) {
      owned(userId);
      const { data, error } = await client.from('trade_orders').select('payload')
        .eq('user_id', userId).eq('id', id).maybeSingle();
      if (error) throw databaseError();
      return data?.payload ? normalizedOrder(data.payload as TradingOrder) : null;
    },
    async findOrderByPlan(userId, planId) { return selectOrderByPlan(userId, planId); },
    async createOrderAtomic(order, event, expectedPlanState) {
      owned(order.userId);
      const writer = await writeClientForOrder(order);
      const { data, error } = await writer.rpc('create_trade_order_atomic', {
        p_user_id: order.userId,
        p_plan_id: order.planId,
        p_expected_plan_state: expectedPlanState,
        p_order_payload: normalizedOrder(order),
        p_event_payload: event,
      });
      if (error) {
        if (!isUniqueViolation(error)) throw databaseError();
        const existing = await selectOrderByPlan(order.userId, order.planId);
        return existing ? { order: existing, inserted: false } : null;
      }
      const row = firstRecord(data);
      if (!row?.order_payload) return null;
      return { order: normalizedOrder(row.order_payload as TradingOrder), inserted: row.inserted === true };
    },
    async transitionOrderAtomic(order, expectedState, expectedVersion, event) {
      owned(order.userId);
      const writer = await writeClientForOrder(order);
      const { data, error } = await writer.rpc('transition_trade_order_atomic', {
        p_user_id: order.userId,
        p_order_id: order.id,
        p_expected_state: expectedState,
        p_expected_version: expectedVersion,
        p_next_state: order.state,
        p_order_payload: normalizedOrder(order),
        p_event_payload: event,
      });
      if (error) throw databaseError();
      if (data) return { order: normalizedOrder(data as TradingOrder), applied: true };
      const current = await this.getOrder(order.userId, order.id);
      return { order: current ?? normalizedOrder(order), applied: false };
    },
    async claimOrderExecution(order, expectedVersion, claimId) {
      owned(order.userId);
      const { data, error } = await client.rpc('claim_trade_order_execution', {
        p_user_id: order.userId,
        p_order_id: order.id,
        p_expected_version: expectedVersion,
        p_claim_id: claimId,
        p_lease_seconds: 30,
      });
      if (error) throw databaseError();
      return data ? normalizedOrder(data as TradingOrder) : null;
    },
    async claimAutomaticLiveEntry(order, expectedVersion, claimId) {
      return budgetOperation(order, expectedVersion, claimId, false);
    },
    async readAutomaticLiveBudgetGuard() {
      const result = await secureClient().rpc('read_automatic_live_budget_guard');
      if (result.error || result.data?.version !== 'automatic-live-atomic-budget-v3'
        || result.data?.ready !== true) throw new Error('AUTOMATIC_LIVE_ATOMIC_BUDGET_GUARD_NOT_READY');
      return { ready: true, version: result.data.version };
    },
    async assertAutomaticLiveEntryBudget(plan) {
      owned(plan.userId);
      const order = await selectOrderByPlan(plan.userId, plan.id);
      if (!order || !order.executionClaimId
        || !await budgetOperation(order, orderVersion(order), order.executionClaimId, true)) {
        throw new Error('AUTOMATIC_LIVE_BUDGET_RESERVATION_REQUIRED');
      }
    },
    async saveOrder(order) {
      owned(order.userId);
      const writer = await writeClientForOrder(order);
      const { error } = await writer.from('trade_orders').upsert(orderRow(order), { onConflict: 'user_id,id' });
      if (error) throw databaseError();
    },
    async listOrders(userId) {
      return completeHistory('trade_orders', userId, (value) => normalizedOrder(value as TradingOrder));
    },
    async listOpenOrderUserIds() {
      // Reads member ids only; each member's orders are then handled through
      // that member's own hard-scoped repository.
      const { data, error } = await secureClient().from('trade_orders').select('user_id')
        .in('state', OPEN_ORDER_STATES).limit(1000);
      if (error) throw databaseError();
      return [...new Set((data ?? []).map((row) => String((row as { user_id: unknown }).user_id)))].sort();
    },
    async appendEvent(event) {
      owned(event.userId);
      const current = await this.getOrder(event.userId, event.orderId);
      const writer = current ? await writeClientForOrder(current) : client;
      const { error } = await writer.from('trade_order_events').insert({
        user_id: event.userId, id: event.id, order_id: event.orderId, to_state: event.toState,
        payload: event, created_at: event.createdAt,
      });
      if (error) throw databaseError();
    },
    async listEvents(userId) {
      owned(userId);
      const { data, error } = await client.from('trade_order_events').select('payload')
        .eq('user_id', userId).order('created_at', { ascending: false }).limit(1_000);
      if (error) throw databaseError();
      return (data ?? []).map((row) => row.payload as TradingOrderEvent);
    },
    async listEventsForOrder(userId, orderId) {
      owned(userId);
      if (!orderId) throw new Error('EXECUTION_SYNC_ORDER_ID_INVALID');
      // Do not let other members or older, unrelated events consume this limit.
      const { data, error } = await client.from('trade_order_events').select('payload')
        .eq('user_id', userId).eq('order_id', orderId)
        .order('created_at', { ascending: true }).limit(1_001);
      if (error) throw databaseError();
      if ((data ?? []).length > 1_000) throw new Error('EXECUTION_SYNC_ORDER_EVENT_LIMIT_REACHED');
      return (data ?? []).map((row) => row.payload as TradingOrderEvent);
    },
  };
}

export function createSupabaseTradingRepository(
  accessToken: string,
  authenticatedUserId: string,
  maximumSingleEntryKrw: number = PRODUCTION_MEMBER_MAX_SINGLE_ENTRY_KRW,
): TradingRepository {
  if (!accessToken || !authenticatedUserId) throw new Error('LOGIN_REQUIRED');
  const client = getUserSupabase(accessToken);
  const secureClient = () => {
    if (!hasSupabaseServerKey()) throw new Error('TRADE_CREDENTIAL_STORAGE_UNAVAILABLE');
    return getSupabase();
  };
  return createScopedTradingRepository(client, secureClient, authenticatedUserId, maximumSingleEntryKrw);
}

export function createServiceRoleTradingRepository(
  authenticatedUserId: string,
  injectedClient?: SupabaseClient,
  maximumSingleEntryKrw: number = PRODUCTION_MEMBER_MAX_SINGLE_ENTRY_KRW,
): TradingRepository {
  if (!authenticatedUserId) throw new Error('LOGIN_REQUIRED');
  if (!injectedClient && !hasSupabaseServerKey()) {
    throw new Error('TRADE_AUTOMATION_SERVICE_ROLE_REQUIRED');
  }
  const client = injectedClient ?? getSupabase();
  return createScopedTradingRepository(client, () => client, authenticatedUserId, maximumSingleEntryKrw);
}

function toConnection(row: Record<string, unknown>): ExchangeConnection {
  return {
    userId: String(row.user_id), exchange: String(row.exchange) as TradingExchange,
    accountMode: String(row.account_mode) as ExchangeConnection['accountMode'],
    configured: row.configured === true,
    encryptedCredentials: row.encrypted_credentials ? String(row.encrypted_credentials) : null,
    lastVerifiedAt: row.last_verified_at ? String(row.last_verified_at) : null,
    lastErrorCode: row.last_error_code ? String(row.last_error_code) : null,
    updatedAt: String(row.updated_at),
  };
}

export function safeConnections(connections: ExchangeConnection[]) {
  return connections.map(({ encryptedCredentials: _secret, ...connection }) => ({ ...connection, credentialsExposed: false }));
}

export function databaseClientForTests(client: SupabaseClient) {
  return client;
}
