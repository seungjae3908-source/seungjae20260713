import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ORDER_DUPLICATE_WINDOW_MS,
  ORDER_EXECUTION_SAFETY_VERSION,
  evaluateOrderExecutionSafety,
} from './trade-order-execution-safety.service';
import { normalizeTradingPolicy } from './trade-automation-risk.service';
import { InMemoryTradingRepository } from './trade-automation.repository';
import { TradeExecutionService } from './trade-execution.service';
import {
  DEFAULT_TRADING_POLICY,
  type TradingMarketSnapshot,
  type TradingOrder,
  type TradingPlan,
} from './trade-automation.types';

const USER_ID = '11111111-1111-1111-1111-111111111111';
const NOW = new Date('2026-12-07T00:44:00.000Z');

function plan(overrides: Partial<TradingPlan> = {}): TradingPlan {
  const timestamp = NOW.toISOString();
  return {
    exchange: 'upbit',
    accountMode: 'live',
    strategyId: 'breakout-v1',
    signalId: 'signal-1',
    symbol: 'BTC',
    market: 'KRW',
    side: 'buy',
    orderType: 'market',
    quantity: 1,
    quoteAmount: 20_000,
    limitPrice: null,
    estimatedKrw: 20_000,
    stopPrice: 19_000,
    targetPrices: [22_000],
    splitRatios: [100],
    reduceOnly: false,
    signalReasons: ['trend'],
    marketSnapshot: {} as TradingMarketSnapshot,
    id: 'plan-1',
    userId: USER_ID,
    idempotencyKey: 'idem-1',
    state: 'SUBMITTED',
    approvedAt: timestamp,
    approvalExpiresAt: null,
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides,
  };
}

function order(overrides: Partial<TradingOrder> = {}): TradingOrder {
  const timestamp = NOW.toISOString();
  return {
    id: 'order-1',
    userId: USER_ID,
    planId: 'plan-1',
    exchange: 'upbit',
    clientOrderId: 'client-1',
    exchangeOrderId: null,
    state: 'SUBMITTED',
    requestedQuantity: 1,
    filledQuantity: 0,
    averageFillPrice: null,
    retryCount: 0,
    lastErrorCode: null,
    submissionStartedAt: null,
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides,
  };
}

const POLICY = normalizeTradingPolicy(DEFAULT_TRADING_POLICY);

test('정상 주문은 통과하고 허용 한도·바인딩 한계를 함께 보고한다', () => {
  const decision = evaluateOrderExecutionSafety({
    plan: plan(), order: order(), policy: POLICY, now: NOW,
  });
  assert.equal(decision.version, ORDER_EXECUTION_SAFETY_VERSION);
  assert.equal(decision.allowed, true);
  assert.deepEqual(decision.blockCodes, []);
  assert.equal(decision.requestedKrw, 20_000);
  assert.equal(decision.allowedEntryKrw, 500_000);
  assert.equal(decision.bindingLimit, 'POLICY_MAX_ORDER');
  assert.equal(decision.duplicateOrderId, null);
  assert.equal(decision.priceTickAligned, true);
});

test('경계값: 허용 한도와 정확히 같은 금액은 통과하고 1원 초과는 차단한다', () => {
  const atCeiling = evaluateOrderExecutionSafety({
    plan: plan({ estimatedKrw: 500_000 }), order: order(), policy: POLICY, now: NOW,
  });
  assert.equal(atCeiling.allowed, true);

  const aboveCeiling = evaluateOrderExecutionSafety({
    plan: plan({ estimatedKrw: 500_001 }), order: order(), policy: POLICY, now: NOW,
  });
  assert.equal(aboveCeiling.allowed, false);
  assert.deepEqual(aboveCeiling.blockCodes, ['ORDER_EXCEEDS_POLICY_MAX_ORDER', 'ENTRY_EXCEEDS_ALLOWED_KRW']);
});

test('초과: 역할 상한(50만원)이 저장 정책 상한(100만원)보다 엄격하면 ROLE_CAP에서 차단한다', () => {
  const adminPolicy = normalizeTradingPolicy(
    { ...DEFAULT_TRADING_POLICY, maxOrderKrw: 1_000_000, totalCapitalKrw: 2_000_000,
      maxAssetClassKrw: { domestic_stock: 2_000_000, us_stock: 2_000_000, crypto_spot: 2_000_000, crypto_futures: 2_000_000 } },
    1_000_000,
  );
  const decision = evaluateOrderExecutionSafety({
    plan: plan({ estimatedKrw: 600_000 }), order: order(), policy: adminPolicy,
    roleCapKrw: 500_000, now: NOW,
  });
  assert.equal(decision.allowed, false);
  assert.deepEqual(decision.blockCodes, ['ENTRY_EXCEEDS_ALLOWED_KRW']);
  assert.equal(decision.allowedEntryKrw, 500_000);
  assert.equal(decision.bindingLimit, 'ROLE_CAP');

  const withinRole = evaluateOrderExecutionSafety({
    plan: plan({ estimatedKrw: 500_000 }), order: order(), policy: adminPolicy,
    roleCapKrw: 500_000, now: NOW,
  });
  assert.equal(withinRole.allowed, true);
});

test('중복: 같은 심볼·방향의 미체결 주문이 중복 윈도우 안에 있으면 재전송을 차단한다', () => {
  const peerPlan = plan({ id: 'plan-2', idempotencyKey: 'idem-2', signalId: 'signal-2' });
  const peer = order({
    id: 'order-2', planId: 'plan-2', clientOrderId: 'client-2', state: 'ACCEPTED',
    createdAt: new Date(NOW.getTime() - 30_000).toISOString(),
  });
  const blocked = evaluateOrderExecutionSafety({
    plan: plan(), order: order(), policy: POLICY,
    peerOrders: [{ order: peer, plan: peerPlan }], now: NOW,
  });
  assert.equal(blocked.allowed, false);
  assert.deepEqual(blocked.blockCodes, ['DUPLICATE_OPEN_ORDER_REPLAY']);
  assert.equal(blocked.duplicateOrderId, 'order-2');

  // 같은 주문이 중복 윈도우를 벗어나면 재시도를 막지 않는다.
  const stale = { ...peer, createdAt: new Date(NOW.getTime() - ORDER_DUPLICATE_WINDOW_MS - 1).toISOString() };
  const allowed = evaluateOrderExecutionSafety({
    plan: plan(), order: order(), policy: POLICY,
    peerOrders: [{ order: stale, plan: peerPlan }], now: NOW,
  });
  assert.equal(allowed.allowed, true);

  // 같은 clientOrderId 재사용은 상태(체결/취소)와 무관하게 차단한다.
  const reuse = evaluateOrderExecutionSafety({
    plan: plan(), order: order(), policy: POLICY,
    peerOrders: [{ order: { ...peer, clientOrderId: 'client-1', state: 'FILLED' }, plan: peerPlan }], now: NOW,
  });
  assert.equal(reuse.allowed, false);
  assert.deepEqual(reuse.blockCodes, ['DUPLICATE_CLIENT_ORDER_ID']);
});

test('Upbit 지정가 호가 단위: 10만원 이상 구간의 1원 단위 가격은 제출 전에 차단한다', () => {
  const decision = evaluateOrderExecutionSafety({
    plan: plan({ orderType: 'limit', limitPrice: 100_001 }),
    order: order(), policy: POLICY, now: NOW,
  });
  assert.equal(decision.allowed, false);
  assert.deepEqual(decision.blockCodes, ['UPBIT_PRICE_TICK']);
  assert.equal(decision.priceTickAligned, false);

  const aligned = evaluateOrderExecutionSafety({
    plan: plan({ orderType: 'limit', limitPrice: 100_100 }),
    order: order(), policy: POLICY, now: NOW,
  });
  assert.equal(aligned.allowed, true);
  assert.equal(aligned.priceTickAligned, true);
});

test('위험축소 청산은 자본 한도·중복 진입 검사를 적용하지 않고 경고만 남긴다', () => {
  const exitPlan = plan({ id: 'plan-exit', reduceOnly: true, side: 'sell', estimatedKrw: 600_000 });
  const peerPlan = plan({ id: 'plan-2', idempotencyKey: 'idem-2' });
  const peer = order({ id: 'order-2', planId: 'plan-2', clientOrderId: 'client-2', state: 'ACCEPTED' });
  const decision = evaluateOrderExecutionSafety({
    plan: exitPlan,
    order: order({ planId: 'plan-exit', clientOrderId: 'client-exit' }),
    policy: POLICY,
    peerOrders: [{ order: peer, plan: peerPlan }],
    now: NOW,
  });
  assert.equal(decision.allowed, true);
  assert.deepEqual(decision.blockCodes, []);
  assert.equal(decision.warnings.length, 1);
  assert.match(String(decision.warnings[0]), /RISK_REDUCING_EXIT/u);
});

test('주문 경로 연결: 저장된 미체결 주문을 실제로 읽어 중복 재전송을 막는다', async () => {
  const repository = new InMemoryTradingRepository();
  await repository.insertPlan(plan());
  await repository.insertPlan(plan({ id: 'plan-2', idempotencyKey: 'idem-2', signalId: 'signal-2' }));
  const nowIso = new Date().toISOString();
  await repository.saveOrder(order({ id: 'order-2', planId: 'plan-2', clientOrderId: 'client-2', state: 'ACCEPTED', createdAt: nowIso, updatedAt: nowIso }));

  const service = new TradeExecutionService(repository) as unknown as {
    orderExecutionSafety(userId: string, plan: TradingPlan, order: TradingOrder): Promise<{
      allowed: boolean;
      blockCodes: readonly string[];
      duplicateOrderId: string | null;
    }>;
  };
  const decision = await service.orderExecutionSafety(USER_ID, plan(), order());
  assert.equal(decision.allowed, false);
  assert.deepEqual(decision.blockCodes, ['DUPLICATE_OPEN_ORDER_REPLAY']);
  assert.equal(decision.duplicateOrderId, 'order-2');

  // 같은 계좌의 정상 주문 1건뿐이면 통과한다.
  const clean = new InMemoryTradingRepository();
  await clean.insertPlan(plan());
  const cleanService = new TradeExecutionService(clean) as unknown as typeof service;
  const passed = await cleanService.orderExecutionSafety(USER_ID, plan(), order());
  assert.equal(passed.allowed, true);
});

test('실행 경로: 가드가 막은 주문은 거래소 호출 전에 REJECTED로 끝나고 사유를 남긴다', async () => {
  const repository = new InMemoryTradingRepository();
  const paperPlan = plan({ accountMode: 'paper', exchange: 'upbit' });
  await repository.insertPlan(paperPlan);
  await repository.insertPlan(plan({
    id: 'plan-2', idempotencyKey: 'idem-2', signalId: 'signal-2', accountMode: 'paper', exchange: 'upbit',
  }));
  const nowIso = new Date().toISOString();
  await repository.saveOrder(order({
    id: 'order-2', planId: 'plan-2', clientOrderId: 'client-2', state: 'ACCEPTED',
    createdAt: nowIso, updatedAt: nowIso,
  }));
  const target = order({ id: 'order-1', clientOrderId: 'client-1', state: 'SUBMITTED', createdAt: nowIso, updatedAt: nowIso });
  await repository.saveOrder(target);

  const service = new TradeExecutionService(repository);
  const result = await service.execute(USER_ID, paperPlan, target);
  assert.equal(result.state, 'REJECTED');
  assert.equal(result.lastErrorCode, 'DUPLICATE_OPEN_ORDER_REPLAY');
  assert.equal(result.exchangeOrderId, null);
  assert.equal(result.submissionStartedAt, null);

  const events = await repository.listEvents(USER_ID);
  const blocked = events.filter((event) => event.orderId === 'order-1');
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0]!.reason, 'ORDER_EXECUTION_SAFETY_BLOCKED');
  assert.equal(blocked[0]!.metadata.orderSubmissionAttempted, false);
});
