import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cryptoPilotSignal, runCryptoAutoPilotTick, runCryptoSpotExitGuard, CRYPTO_AUTO_PILOT_STRATEGY_ID,
  CRYPTO_AUTO_PILOT_PLAN_MARKER, cryptoPilotBitgetQuantity, snapProtectionPrices,
  createSingleFlightGuard, createCryptoPilotStateReader,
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
    createPlan: async (_u: string, plan: { side: string; reduceOnly: boolean; quantity: number; signalReasons: string[] }) => {
      calls.push(`createPlan:${plan.side}:reduceOnly=${plan.reduceOnly}:qty=${plan.quantity}`);
      // 자동 청산은 진입 계획 계보를 반드시 달고 나가야 한다(격리 검사 통과 조건).
      assert.ok(plan.signalReasons.includes('AUTO_EXIT_ENTRY_PLAN:plan-1'), '청산 계획에 진입 계보가 없음');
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

test('bitget quantity: 승인금액(KRW)을 환율로 환산해 계약 스텝에 맞춘다', () => {
  const rules = { symbol: 'ETHUSDT', quantityStep: 0.0001, minimumQuantity: 0.0001, minimumNotionalUsdt: 5, priceStep: 0.1 };
  // 10,000원 / 1,380 = 7.246 USDT 명목 → 7.246/3,000 = 0.002415 → 스텝 0.0001 → 0.0024
  assert.equal(cryptoPilotBitgetQuantity({
    entry: 3_000, orderKrw: 10_000, krwPerUsdt: 1_380, rules,
  }), 0.0024);
  // 레버리지를 명목가에 곱하면 승인금액의 3배 주문이 된다(과거 결함). 배수를 적용하지 않는다.
  assert.ok(cryptoPilotBitgetQuantity({
    entry: 3_000, orderKrw: 10_000, krwPerUsdt: 1_380, rules,
  })! < 0.0072);
  // BTCUSDT 는 최소 1스텝(0.0001 BTC ≈ 9 USDT)이 10,000원보다 커서 주문하지 않는다.
  assert.equal(cryptoPilotBitgetQuantity({
    entry: 90_000, orderKrw: 10_000, krwPerUsdt: 1_380,
    rules: { symbol: 'BTCUSDT', quantityStep: 0.0001, minimumQuantity: 0.0001, minimumNotionalUsdt: 5, priceStep: 0.1 },
  }), null);
  // 최소명목(5 USDT) 미달이면 주문하지 않는다.
  assert.equal(cryptoPilotBitgetQuantity({
    entry: 3_000, orderKrw: 1_000, krwPerUsdt: 1_380, rules,
  }), null);
  // 환율/계약규칙을 모르면 계산하지 않는다(추정 금지).
  assert.equal(cryptoPilotBitgetQuantity({
    entry: 3_000, orderKrw: 10_000, krwPerUsdt: null, rules,
  }), null);
  assert.equal(cryptoPilotBitgetQuantity({
    entry: 3_000, orderKrw: 10_000, krwPerUsdt: 1_380, rules: null,
  }), null);
});

test('선물 보호 가격은 계약 호가 단위에 정렬된다', () => {
  // BTCUSDT pricePlace=1, priceEndStep=1 → 0.1 단위. 정렬하지 않으면
  // 거래소가 BITGET_AUTOMATIC_PROTECTION_PRICE_STEP 로 주문을 거부한다.
  const snapped = snapProtectionPrices({ entry: 90_000.05, stop: 89_500.07, target: 91_000.03, step: 0.1, long: true });
  assert.ok(snapped);
  const onStep = (value: number) => Math.abs(value / 0.1 - Math.round(value / 0.1)) < 1e-9;
  assert.ok(onStep(snapped!.stopPrice));
  assert.ok(onStep(snapped!.targetPrices[0]!));
  assert.ok(snapped!.stopPrice < 90_000.05 && snapped!.targetPrices[0]! > 90_000.05);
  // 반대 방향(숏)도 유효해야 한다.
  const short = snapProtectionPrices({ entry: 3_000, stop: 3_010, target: 2_980, step: 0.0001, long: false });
  assert.ok(short && short.stopPrice > 3_000 && short.targetPrices[0]! < 3_000);
  // 스텝을 모르면 계산하지 않는다(추정 금지).
  assert.equal(snapProtectionPrices({ entry: 3_000, stop: 3_010, target: 2_980, step: 0, long: false }), null);
});

test('현물 자동청산 성공/차단은 접수·완료·실패 3종 알림으로 남는다', async () => {
  const exited: Array<{ kind: string; action: string; symbol: string; reason?: string | null }> = [];
  const baseRepository = {
    listPlans: async () => [pilotPlan()],
    listOrders: async () => [filledOrder('plan-1')],
    getPolicy: async () => armedPolicy(Date.now()),
  } as never;

  // 1) 청산이 체결되면 '완료' 알림이 나가고, 원인(손절)이 함께 남는다.
  await runCryptoSpotExitGuard({
    repository: baseRepository,
    automation: {
      createPlan: async () => ({ plan: { id: 'exit-1', state: 'SUBMITTED' }, duplicate: false, decision: { allowed: true, blockCodes: [] } }),
      createOrder: async () => ({ order: { id: 'o2' } }),
    } as never,
    execution: { execute: async () => ({ state: 'FILLED', lastErrorCode: null }) } as never,
    userId: 'u1', price: async () => 59_000_000,
    notify: (event) => { exited.push(event as never); },
  });
  assert.equal(exited.length, 1);
  assert.equal(exited[0]!.kind, 'DONE');
  assert.equal(exited[0]!.action, 'EXIT');
  assert.equal(exited[0]!.symbol, 'KRW-BTC');
  assert.match(String(exited[0]!.reason), /CRYPTO_PILOT_STOP_LOSS/);

  // 2) 리스크 게이트가 청산을 막으면 '실패' 알림에 차단 코드가 반드시 들어간다.
  //    이 알림이 없으면 자동 청산이 조용히 멈춘 것을 운영자가 알 수 없다.
  const blocked: Array<{ kind: string; reason?: string | null }> = [];
  const result = await runCryptoSpotExitGuard({
    repository: baseRepository,
    automation: {
      createPlan: async () => ({ plan: null, duplicate: false, decision: { allowed: false, blockCodes: ['DAILY_ORDER_LIMIT'] } }),
    } as never,
    execution: {} as never,
    userId: 'u1', price: async () => 59_000_000,
    notify: (event) => { blocked.push(event as never); },
  });
  assert.equal(result.status, 'NO_OPEN_POSITION');
  assert.equal(blocked[0]!.kind, 'FAILED');
  assert.match(String(blocked[0]!.reason), /CRYPTO_PILOT_STOP_LOSS:DAILY_ORDER_LIMIT/);
});

test('단일 실행 잠금: 멈춘 청산 본문은 예산 2배 경과 후 강제 해제되어 다음 주기가 다시 실행된다', async () => {
  const logs: Array<{ message: string; detail?: Record<string, unknown> }> = [];
  let calls = 0;
  let now = 1_000;
  let releaseFirst: (() => void) | null = null;
  const guard = createSingleFlightGuard({
    label: 'exit', timeoutMs: 30,
    log: (message, detail) => { logs.push({ message, detail }); },
    skipMessage: 'exit tick skipped', abortedMessage: 'exit tick hung aborted',
    skipLogIntervalMs: 0,
    now: () => now,
    run: async () => {
      calls += 1;
      if (calls === 1) await new Promise<void>((resolve) => { releaseFirst = resolve; });
    },
  });
  const first = guard.invoke(); // 1차 실행이 끝나지 않는다(DB/공급자 무한 대기 모사)
  await Promise.resolve();
  now += 10;
  await guard.invoke(); // 아직 예산 2배 전이므로 겹침 스킵
  assert.equal(calls, 1);
  assert.ok(logs.some((line) => line.message === 'exit tick skipped'));
  now += 80;
  await guard.invoke(); // 예산 2배 경과 → 강제 해제 후 새 실행
  const aborted = logs.find((line) => line.message === 'exit tick hung aborted');
  assert.ok(aborted);
  assert.equal(aborted!.detail?.code, 'CRYPTO_AUTO_PILOT_HUNG_ABORTED');
  assert.equal(calls, 2);
  assert.equal(guard.isActive(), false);
  (releaseFirst as (() => void) | null)?.();
  await first;
});

test('공유 상태 읽기: 진입/청산 tick 이 겹쳐도 전체 이력은 한 번만 읽고 TTL 안에는 재사용한다', async () => {
  let plans = 0, orders = 0, policies = 0;
  let release: (() => void) | null = null;
  let now = 1_000;
  const repository = {
    listPlans: async () => { plans += 1; await new Promise<void>((resolve) => { release = resolve; }); return [{ id: 'p1' }]; },
    listOrders: async () => { orders += 1; return [{ id: 'o1' }]; },
    getPolicy: async () => { policies += 1; return { mode: 'automatic' }; },
  } as never;
  const reader = createCryptoPilotStateReader({ repository, userId: 'u1', ttlMs: 15_000, now: () => now });
  const first = reader.read();
  const second = reader.read(); // 동시 호출 → 같은 in-flight 약속 공유
  await Promise.resolve();
  assert.equal(plans, 1);
  (release as (() => void) | null)?.();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a, b);
  assert.equal(orders, 1);
  assert.equal(policies, 1);
  // TTL 안에는 추가 DB 읽기 없음
  now += 5_000;
  await reader.read();
  assert.equal(plans, 1);
  assert.equal(orders, 1);
  // TTL 경과 후 다시 읽는다
  now += 15_000;
  release = null;
  const third = reader.read();
  await Promise.resolve();
  (release as (() => void) | null)?.();
  await third;
  assert.equal(plans, 2);
  // 쓰기 뒤 무효화하면 TTL 안이라도 다시 읽는다
  reader.invalidate();
  release = null;
  const fourth = reader.read();
  await Promise.resolve();
  (release as (() => void) | null)?.();
  await fourth;
  assert.equal(plans, 3);
});

test('공유 상태 읽기: 실패한 읽기는 캐시하지 않는다', async () => {
  let calls = 0;
  const repository = {
    listPlans: async () => { calls += 1; if (calls === 1) throw new Error('DB_DOWN'); return []; },
    listOrders: async () => [],
    getPolicy: async () => ({ mode: 'automatic' }),
  } as never;
  let now = 1_000;
  const reader = createCryptoPilotStateReader({ repository, userId: 'u1', ttlMs: 15_000, now: () => now });
  await assert.rejects(reader.read(), /DB_DOWN/);
  assert.equal(reader.peek(), null);
  const value = await reader.read();
  assert.equal(value.plans.length, 0);
  assert.equal(calls, 2);
});
