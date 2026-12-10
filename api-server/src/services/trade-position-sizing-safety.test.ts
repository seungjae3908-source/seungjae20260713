import test from 'node:test';
import assert from 'node:assert/strict';
import {
  POSITION_SIZING_VERSION,
  evaluatePositionSizing,
} from './trade-position-sizing-safety.service';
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
const NOW = new Date('2026-12-07T01:13:00.000Z');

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
    orderType: 'limit',
    quantity: 0.2,
    quoteAmount: null,
    limitPrice: 100_000,
    estimatedKrw: 20_000,
    stopPrice: 95_000,
    targetPrices: [110_000],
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
    requestedQuantity: 0.2,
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

test('정상: 1회 리스크(자본 0.2%)와 손절폭으로 허용 수량·최대 주문금액을 계산한다', () => {
  const decision = evaluatePositionSizing({ plan: plan(), policy: POLICY, now: NOW });
  assert.equal(decision.version, POSITION_SIZING_VERSION);
  assert.equal(decision.allowed, true);
  assert.deepEqual(decision.blockCodes, []);
  // 자본 1,000,000 × 0.2% = 2,000 KRW, 손절폭 5,000/100,000 = 5%
  assert.equal(decision.riskPercent, 0.2);
  assert.equal(decision.riskBudgetKrw, 2_000);
  assert.equal(decision.riskCapacityNotionalKrw, 40_000);
  assert.equal(decision.sizedQuantity, 0.4);
  assert.equal(decision.maximumOrderKrw, 40_000);
  assert.equal(decision.requestedNotionalKrw, 20_000);
  assert.equal(decision.riskHalved, false);
});

test('손절가가 없으면 진입하지 않는다(수량을 만들지 않음)', () => {
  const decision = evaluatePositionSizing({
    plan: plan({ stopPrice: 0 }), policy: POLICY, now: NOW,
  });
  assert.equal(decision.allowed, false);
  assert.ok(decision.blockCodes.includes('STOP_DISTANCE_UNAVAILABLE'));
  assert.equal(decision.riskCapacityNotionalKrw, null);
  assert.equal(decision.sizedQuantity, null);
});

test('경계값: 리스크 허용 금액과 정확히 같으면 통과하고 1원 초과는 차단한다', () => {
  const atCapacity = evaluatePositionSizing({
    plan: plan({ quantity: 0.4 }), policy: POLICY, now: NOW,
  });
  assert.equal(atCapacity.allowed, true);
  assert.equal(atCapacity.requestedNotionalKrw, 40_000);

  const above = evaluatePositionSizing({
    plan: plan({ quantity: 0.41 }), policy: POLICY, now: NOW,
  });
  assert.equal(above.allowed, false);
  assert.deepEqual(above.blockCodes, ['RISK_BUDGET_EXCEEDED']);
});

test('연패가 임계(3회)에 도달하면 1회 리스크를 절반으로 낮춘다', () => {
  const snapshot = { consecutiveLosses: 3 } as TradingMarketSnapshot;
  const decision = evaluatePositionSizing({
    plan: plan({ marketSnapshot: snapshot }), policy: POLICY, now: NOW,
  });
  assert.equal(decision.riskHalved, true);
  assert.equal(decision.riskPercent, 0.1);
  assert.equal(decision.riskBudgetKrw, 1_000);
  assert.equal(decision.riskCapacityNotionalKrw, 20_000);
  // 절반이 된 예산으로는 기존 20,000 KRW 주문이 통과하지만 40,000 은 막힌다.
  assert.equal(decision.allowed, true);
  const oversized = evaluatePositionSizing({
    plan: plan({ marketSnapshot: snapshot, quantity: 0.4 }), policy: POLICY, now: NOW,
  });
  assert.equal(oversized.allowed, false);
  assert.ok(oversized.blockCodes.includes('RISK_BUDGET_EXCEEDED'));
});

test('시장별 배분 합계가 총자본을 넘으면 신규 진입을 차단한다', () => {
  const policy = normalizeTradingPolicy({
    ...DEFAULT_TRADING_POLICY,
    totalCapitalKrw: 1_000_000,
    marketEnabled: { domestic_stock: true, us_stock: true, crypto_spot: true, crypto_futures: true },
    maxAssetClassKrw: {
      domestic_stock: 600_000, us_stock: 600_000, crypto_spot: 600_000, crypto_futures: 600_000,
    },
  });
  const decision = evaluatePositionSizing({ plan: plan(), policy, now: NOW });
  assert.equal(decision.allowed, false);
  assert.ok(decision.blockCodes.includes('MARKET_CAPITAL_OVER_ALLOCATED'));
});

test('거래소 잔고가 원장보다 1,000원 넘게 부족하면 신규 진입을 차단한다', () => {
  const blocked = evaluatePositionSizing({
    plan: plan(), policy: POLICY, now: NOW,
    ledger: { exchangeAvailableKrw: 900_000 },
  });
  assert.equal(blocked.allowed, false);
  assert.deepEqual(blocked.blockCodes, ['MARKET_LEDGER_EXCHANGE_DRIFT_UNRESOLVED']);
  assert.equal(blocked.driftKrw, -100_000);
  assert.equal(blocked.ledger?.driftStatus, 'DRIFT_UNRESOLVED');

  // 허용 오차(1,000원) 이내의 차이는 통과한다.
  const within = evaluatePositionSizing({
    plan: plan(), policy: POLICY, now: NOW,
    ledger: { exchangeAvailableKrw: 999_500 },
  });
  assert.equal(within.allowed, true);
  assert.equal(within.ledger?.driftStatus, 'WITHIN_TOLERANCE');

  // 잔고를 읽지 않았으면 차이는 UNVERIFIED 이며 0으로 간주하지 않는다.
  const unread = evaluatePositionSizing({ plan: plan(), policy: POLICY, now: NOW });
  assert.equal(unread.driftKrw, null);
  assert.equal(unread.driftStatus, 'UNVERIFIED');
});

test('미체결 주문이 시장 배분을 잠식하면 신규 진입 한도가 줄어든다', () => {
  const decision = evaluatePositionSizing({
    plan: plan({ quantity: 0.2 }), policy: POLICY, now: NOW,
    ledger: { openOrderReservedKrw: 990_000 },
  });
  // 배분 1,000,000 - 예약 990,000 = 10,000 KRW 만 남는다.
  assert.equal(decision.ledger?.availableKrw, 10_000);
  assert.equal(decision.allowed, false);
  assert.ok(decision.blockCodes.includes('ENTRY_EXCEEDS_ALLOWED_KRW'));
  assert.equal(decision.bindingLimit, 'LEDGER_AVAILABLE');
});

test('위험축소 청산은 손절가·예산 검사로 막지 않고 경고만 남긴다', () => {
  const decision = evaluatePositionSizing({
    plan: plan({ reduceOnly: true, side: 'sell', stopPrice: 0, quantity: 1, estimatedKrw: 100_000 }),
    policy: POLICY, now: NOW,
  });
  assert.equal(decision.allowed, true);
  assert.deepEqual(decision.blockCodes, []);
  assert.match(String(decision.warnings[0]), /RISK_REDUCING_EXIT_SIZING_SKIPPED/u);
});

test('실행 경로 연결: 실계좌 진입은 손절가가 없으면 가드에서 STOP_DISTANCE_UNAVAILABLE 로 막힌다', async () => {
  const repository = new InMemoryTradingRepository();
  const livePlan = plan({ accountMode: 'live', stopPrice: 0, executionMode: 'manual' });
  await repository.insertPlan(livePlan);
  await repository.saveOrder(order({ state: 'SUBMITTED' }));

  const service = new TradeExecutionService(repository) as unknown as {
    orderExecutionSafety(userId: string, plan: TradingPlan, order: TradingOrder): Promise<{
      allowed: boolean;
      blockCodes: readonly string[];
      positionSizing: { allowed: boolean; blockCodes: readonly string[] } | null;
    }>;
  };
  const decision = await service.orderExecutionSafety(USER_ID, livePlan, order());
  assert.equal(decision.allowed, false);
  assert.ok(decision.blockCodes.includes('STOP_DISTANCE_UNAVAILABLE'));
  assert.equal(decision.positionSizing?.allowed, false);
});

test('실행 경로 연결: 모의(Paper) 주문은 이 자본 게이트로 막지 않는다(연구 증거 규칙은 별도)', async () => {
  const repository = new InMemoryTradingRepository();
  const paperPlan = plan({ accountMode: 'paper', stopPrice: 0 });
  await repository.insertPlan(paperPlan);
  await repository.saveOrder(order({ state: 'SUBMITTED' }));

  const service = new TradeExecutionService(repository) as unknown as {
    orderExecutionSafety(userId: string, plan: TradingPlan, order: TradingOrder): Promise<{
      allowed: boolean;
      positionSizing: unknown;
    }>;
  };
  const decision = await service.orderExecutionSafety(USER_ID, paperPlan, order());
  assert.equal(decision.positionSizing, null);
  assert.equal(decision.allowed, true);
});
