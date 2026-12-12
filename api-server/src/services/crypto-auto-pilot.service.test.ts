import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cryptoPilotSignal, runCryptoAutoPilotTick, runCryptoSpotExitGuard, CRYPTO_AUTO_PILOT_STRATEGY_ID,
  CRYPTO_AUTO_PILOT_PLAN_MARKER,
} from './crypto-auto-pilot.service';
import type { Candle } from './crypto-auto-pilot.service';

function series(closes: number[], volume = 1): Candle[] {
  return closes.map((close, index) => ({
    openTimeMs: 1_700_000_000_000 + index * 300_000,
    open: close - 0.5, high: close + 0.5, low: close - 0.5, close, volume,
  }));
}

function uptrendBreakout(): Candle[] {
  const base = new Array(60).fill(100);
  const candles = series(base, 1);
  // 마지막 봉: 이전 20봉 고가(100.5)를 넘고 거래량 2배
  const last = candles[candles.length - 1]!;
  candles[candles.length - 1] = { ...last, high: 106, close: 105, volume: 3 };
  return candles;
}

function downtrendBreakdown(): Candle[] {
  const base = new Array(60).fill(100);
  const candles = series(base, 1);
  const last = candles[candles.length - 1]!;
  candles[candles.length - 1] = { ...last, low: 94, close: 95, volume: 3 };
  return candles;
}

test('닫힌 캔들 돌파 + 거래량 확인이면 현물은 buy, 선물은 long', () => {
  const spot = cryptoPilotSignal(uptrendBreakout(), false);
  assert.equal(spot?.side, 'buy');
  assert.ok(spot!.stopPrice < spot!.entry);
  assert.ok(spot!.targetPrices[0]! > spot!.entry);
  assert.equal(cryptoPilotSignal(uptrendBreakout(), true)?.side, 'long');
});

test('하락 돌파는 선물에서만 short 를 낸다', () => {
  assert.equal(cryptoPilotSignal(downtrendBreakdown(), false), null);
  const short = cryptoPilotSignal(downtrendBreakdown(), true);
  assert.equal(short?.side, 'short');
  assert.ok(short!.stopPrice > short!.entry);
  assert.ok(short!.targetPrices[0]! < short!.entry);
});

test('봉이 부족하거나 거래량이 없으면 신호 없음', () => {
  assert.equal(cryptoPilotSignal(series(new Array(30).fill(100)), true), null);
  const thin = uptrendBreakout();
  thin[thin.length - 1] = { ...thin[thin.length - 1]!, volume: 0.1 };
  assert.equal(cryptoPilotSignal(thin, true), null);
});

test('무장이 없으면 파일럿은 아무 주문도 만들지 않는다', async () => {
  const repository = {
    getPolicy: async () => ({ cryptoLiveArm: null, emergencyStopped: false, newEntriesStopped: false }),
    getGlobalEmergencyStop: async () => false,
    listPlans: async () => [],
    listOrders: async () => [],
  } as never;
  const result = await runCryptoAutoPilotTick({
    repository, automation: {} as never, execution: {} as never, userId: 'u1',
  });
  assert.equal(result.status, 'NO_ARM');
  assert.equal(result.attempts.length, 0);
});

test('긴급정지 상태에서는 무장이 있어도 멈춘다', async () => {
  const now = Date.now();
  const repository = {
    getPolicy: async () => ({
      cryptoLiveArm: { armedAt: new Date(now - 60_000).toISOString(),
        expiresAt: new Date(now + 3_600_000).toISOString(),
        markets: ['CRYPTO_SPOT', 'CRYPTO_FUTURES'], maximumOrderKrw: 20_000, armedBy: 'owner' },
      emergencyStopped: false, newEntriesStopped: false,
      mode: 'automatic', automaticEnabled: true,
    }),
    getGlobalEmergencyStop: async () => true,
    listPlans: async () => [],
  } as never;
  const result = await runCryptoAutoPilotTick({
    repository, automation: {} as never, execution: {} as never, userId: 'u1',
  });
  assert.equal(result.status, 'STOPPED');
});

test('신호가 없으면 계획을 만들지 않고 NO_SIGNAL 로 끝난다', async () => {
  const now = Date.now();
  const repository = {
    getPolicy: async () => ({
      cryptoLiveArm: { armedAt: new Date(now - 60_000).toISOString(),
        expiresAt: new Date(now + 3_600_000).toISOString(),
        markets: ['CRYPTO_SPOT', 'CRYPTO_FUTURES'], maximumOrderKrw: 20_000, armedBy: 'owner' },
      emergencyStopped: false, newEntriesStopped: false,
      mode: 'automatic', automaticEnabled: true,
    }),
    getGlobalEmergencyStop: async () => false,
    listPlans: async () => [],
    listOrders: async () => [],
  } as never;
  let created = 0;
  const result = await runCryptoAutoPilotTick({
    repository,
    automation: { createPlan: async () => { created += 1; throw new Error('SHOULD_NOT_CREATE'); } } as never,
    execution: {} as never,
    userId: 'u1',
    candles: async () => series(new Array(60).fill(100)),
    balances: async () => ({ availableKrw: 200_000, accountValueKrw: 200_000 }),
  });
  assert.equal(result.status, 'NO_SIGNAL');
  assert.equal(created, 0);
});

test('전략 식별자는 코드와 문서에 고정되어 있다', () => {
  assert.equal(CRYPTO_AUTO_PILOT_STRATEGY_ID, 'crypto_pilot_closed_5m_trend_breakout');
});

function armedPolicy(now: number) {
  return {
    cryptoLiveArm: { armedAt: new Date(now - 60_000).toISOString(),
      expiresAt: new Date(now + 3_600_000).toISOString(),
      markets: ['CRYPTO_SPOT', 'CRYPTO_FUTURES'], maximumOrderKrw: 20_000, armedBy: 'owner' },
    emergencyStopped: false, newEntriesStopped: false,
    mode: 'automatic', automaticEnabled: true,
    marketEnabled: { crypto_spot: true, crypto_futures: true },
  };
}

test('신호가 나면 계획 생성→자동승인→주문→실행 순서로 진행된다', async () => {
  const now = Date.now();
  const candles = uptrendBreakout();
  const calls: string[] = [];
  const repository = {
    getPolicy: async () => armedPolicy(now),
    getGlobalEmergencyStop: async () => false,
    listPlans: async () => [],
    listOrders: async () => [],
  } as never;
  const automation = {
    createPlan: async (_userId: string, input: { strategyId: string; estimatedKrw: number; side: string }) => {
      calls.push(`createPlan:${input.strategyId}:${input.side}:${input.estimatedKrw}`);
      return { plan: { id: 'p1', state: 'APPROVAL_PENDING' }, duplicate: false, decision: { allowed: true, blockCodes: [] } };
    },
    beginAutomaticPlan: async () => { calls.push('beginAutomaticPlan'); return { id: 'p1', state: 'SUBMITTED' }; },
    createOrder: async () => { calls.push('createOrder'); return { order: { id: 'o1' } }; },
  } as never;
  const execution = { execute: async () => { calls.push('execute'); return { state: 'ACCEPTED' }; } } as never;
  const result = await runCryptoAutoPilotTick({
    repository, automation, execution, userId: 'u1', nowMs: now,
    candles: async () => candles,
    balances: async () => ({ availableKrw: 300_000, accountValueKrw: 300_000 }),
    universe: [{ exchange: 'upbit', symbol: 'KRW-BTC' }],
  });
  assert.equal(result.status, 'ORDERED');
  assert.deepEqual(calls, [
    `createPlan:${CRYPTO_AUTO_PILOT_STRATEGY_ID}:buy:10000`,
    'beginAutomaticPlan', 'createOrder', 'execute',
  ]);
  assert.equal(result.attempts[0]!.outcome, 'EXECUTED_ACCEPTED');
});

test('계획이 리스크로 막히면 주문하지 않고 차단 사유를 남긴다', async () => {
  const now = Date.now();
  const repository = {
    getPolicy: async () => armedPolicy(now),
    getGlobalEmergencyStop: async () => false,
    listPlans: async () => [],
    listOrders: async () => [],
  } as never;
  let ordered = 0;
  const automation = {
    createPlan: async () => ({ plan: null, duplicate: false,
      decision: { allowed: false, blockCodes: ['OPEN_POSITION_LIMIT'] } }),
    createOrder: async () => { ordered += 1; return { order: {} }; },
  } as never;
  const result = await runCryptoAutoPilotTick({
    repository, automation, execution: {} as never, userId: 'u1', nowMs: now,
    candles: async () => uptrendBreakout(),
    balances: async () => ({ availableKrw: 300_000, accountValueKrw: 300_000 }),
    universe: [{ exchange: 'upbit', symbol: 'KRW-BTC' }],
  });
  assert.equal(result.status, 'NO_SIGNAL');
  assert.equal(result.attempts[0]!.outcome, 'PLAN_BLOCKED');
  assert.deepEqual(result.attempts[0]!.blockCodes, ['OPEN_POSITION_LIMIT']);
  assert.equal(ordered, 0);
});

test('잔고를 못 읽으면 주문하지 않는다(fail-closed)', async () => {
  const now = Date.now();
  const repository = {
    getPolicy: async () => armedPolicy(now),
    getGlobalEmergencyStop: async () => false,
    listPlans: async () => [],
    listOrders: async () => [],
  } as never;
  const result = await runCryptoAutoPilotTick({
    repository, automation: {} as never, execution: {} as never, userId: 'u1', nowMs: now,
    candles: async () => uptrendBreakout(),
    balances: async () => null,
    universe: [{ exchange: 'upbit', symbol: 'KRW-BTC' }],
  });
  assert.equal(result.attempts[0]!.outcome, 'BALANCE_UNAVAILABLE');
});

test('정지 버튼(auto off)이면 무장이 남아 있어도 진입하지 않는다', async () => {
  const now = Date.now();
  const repository = {
    getPolicy: async () => ({ ...armedPolicy(now), automaticEnabled: false, mode: 'approval' }),
    getGlobalEmergencyStop: async () => false,
    listPlans: async () => [],
    listOrders: async () => [],
  } as never;
  let created = 0;
  const result = await runCryptoAutoPilotTick({
    repository,
    automation: { createPlan: async () => { created += 1; throw new Error('SHOULD_NOT_CREATE'); } } as never,
    execution: {} as never, userId: 'u1', nowMs: now,
    candles: async () => uptrendBreakout(),
    balances: async () => ({ availableKrw: 300_000, accountValueKrw: 300_000 }),
    universe: [{ exchange: 'upbit', symbol: 'KRW-BTC' }],
  });
  assert.equal(result.status, 'STOPPED');
  assert.equal(result.reason, 'AUTO_RUN_OFF');
  assert.equal(created, 0);
});

function pilotPlan(over: Record<string, unknown> = {}) {
  return {
    id: 'plan-1', userId: 'u1', strategyId: CRYPTO_AUTO_PILOT_STRATEGY_ID,
    exchange: 'upbit', accountMode: 'live', market: 'KRW', symbol: 'KRW-BTC',
    side: 'buy', orderType: 'market', quantity: 0.0001, quoteAmount: 10_000,
    estimatedKrw: 10_000, stopPrice: 60_000_000, targetPrices: [70_000_000],
    splitRatios: [1], leverage: null, marginMode: null, reduceOnly: false,
    signalReasons: [CRYPTO_AUTO_PILOT_PLAN_MARKER],
    createdAt: new Date().toISOString(), ...over,
  } as never;
}
const filledOrder = (planId: string, at = new Date().toISOString()) => ({
  id: 'o1', planId, state: 'FILLED', filledQuantity: 0.0001, createdAt: at,
} as never);

test('현물: 손절가 이탈 시에만 reduceOnly 매도 계획을 만든다', async () => {
  const calls: string[] = [];
  const repository = {
    listPlans: async () => [pilotPlan()],
    listOrders: async () => [filledOrder('plan-1')],
    getPolicy: async () => armedPolicy(Date.now()),
  } as never;
  const automation = {
    createPlan: async (_u: string, plan: { side: string; reduceOnly: boolean; quantity: number }) => {
      calls.push(`createPlan:${plan.side}:reduceOnly=${plan.reduceOnly}:qty=${plan.quantity}`);
      return { plan: { id: 'exit-1', state: 'SUBMITTED' }, duplicate: false, decision: { allowed: true, blockCodes: [] } };
    },
    createOrder: async () => { calls.push('createOrder'); return { order: { id: 'o2' } }; },
  } as never;
  const execution = { execute: async () => { calls.push('execute'); return { state: 'FILLED' }; } } as never;
  const result = await runCryptoSpotExitGuard({
    repository, automation, execution, userId: 'u1',
    price: async () => 59_000_000,
  });
  assert.equal(result.status, 'EXIT_REQUESTED');
  assert.equal(result.exits[0]!.reason, 'CRYPTO_PILOT_STOP_LOSS');
  assert.deepEqual(calls, ['createPlan:sell:reduceOnly=true:qty=0.0001', 'createOrder', 'execute']);
});

test('현물: 범위 안이면 아무 주문도 하지 않는다', async () => {
  const repository = {
    listPlans: async () => [pilotPlan()],
    listOrders: async () => [filledOrder('plan-1')],
    getPolicy: async () => armedPolicy(Date.now()),
  } as never;
  let created = 0;
  const result = await runCryptoSpotExitGuard({
    repository,
    automation: { createPlan: async () => { created += 1; throw new Error('NO'); } } as never,
    execution: {} as never, userId: 'u1',
    price: async () => 65_000_000,
  });
  assert.equal(result.status, 'HELD');
  assert.equal(created, 0);
});

test('현물: 파일럿 계획이 아닌 기존 보유는 절대 건드리지 않는다', async () => {
  const foreignPlan = pilotPlan({ id: 'plan-x', strategyId: 'some_other_strategy' });
  const repository = {
    listPlans: async () => [foreignPlan],
    listOrders: async () => [filledOrder('plan-x')],
    getPolicy: async () => armedPolicy(Date.now()),
  } as never;
  let created = 0;
  const result = await runCryptoSpotExitGuard({
    repository,
    automation: { createPlan: async () => { created += 1; throw new Error('NO'); } } as never,
    execution: {} as never, userId: 'u1',
    price: async () => 1,
  });
  assert.equal(result.status, 'NO_OPEN_POSITION');
  assert.equal(created, 0);
});

test('현물: 이미 청산 계획을 낸 건은 중복 청산하지 않는다', async () => {
  const exitPlan = pilotPlan({ id: 'plan-exit', side: 'sell', reduceOnly: true });
  const repository = {
    listPlans: async () => [pilotPlan(), exitPlan],
    listOrders: async () => [
      filledOrder('plan-1', '2026-12-09T10:00:00.000Z'),
      { id: 'o9', planId: 'plan-exit', state: 'FILLED', filledQuantity: 0.0001,
        createdAt: '2026-12-09T10:30:00.000Z' } as never,
    ],
    getPolicy: async () => armedPolicy(Date.now()),
  } as never;
  let created = 0;
  const result = await runCryptoSpotExitGuard({
    repository,
    automation: { createPlan: async () => { created += 1; throw new Error('NO'); } } as never,
    execution: {} as never, userId: 'u1', price: async () => 1,
  });
  assert.equal(created, 0);
  assert.equal(result.status, 'NO_OPEN_POSITION');
});
