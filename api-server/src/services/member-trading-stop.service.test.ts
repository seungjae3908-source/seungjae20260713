import test from 'node:test';
import assert from 'node:assert/strict';
import {
  activeAutomaticPositions,
  emergencyStopPolicy,
  isAutomaticEntryPlan,
  pausePolicy,
} from './member-trading-stop.service';
import type { TradingOrder, TradingPlan, TradingPolicy } from './trade-automation.types';

/**
 * 긴급정지 핵심 계약 — "수동 매수는 살아있고 자동 매수만 청산된다".
 * 순수 함수만 검증한다. DB·거래소·주문 호출 없음.
 */

const plan = (over: Partial<TradingPlan>): TradingPlan => ({
  id: 'plan',
  userId: 'user',
  exchange: 'kiwoom',
  accountMode: 'live',
  stockBroker: 'kiwoom',
  stockExchange: null,
  strategyId: 'S',
  signalId: 'sig',
  symbol: '005930',
  market: 'KR_STOCK',
  side: 'buy',
  orderType: 'market',
  quantity: 10,
  quoteAmount: null,
  limitPrice: null,
  estimatedKrw: 700000,
  stopPrice: 68000,
  targetPrices: [75000, 80000],
  splitRatios: [100],
  leverage: null,
  marginMode: null,
  reduceOnly: false,
  invalidateAction: 'hold',
  signalReasons: [],
  executionMode: 'automatic',
  marketSnapshot: { currentPrice: 70000, plannedPrice: 70000 },
  ...over,
} as TradingPlan);

const order = (over: Partial<TradingOrder>): TradingOrder => ({
  id: 'order', userId: 'user', planId: 'plan', state: 'FILLED',
  filledQuantity: 10, averageFillPrice: 70000, ...over,
} as TradingOrder);

const MANUAL = plan({ id: 'plan-manual', symbol: '000660', executionMode: 'manual' });
const AUTO = plan({ id: 'plan-auto', symbol: '005930', executionMode: 'automatic' });

test('수동(manual) 진입 계획은 자동 청산 대상에서 제외된다', () => {
  assert.equal(isAutomaticEntryPlan(MANUAL), false);
  const positions = activeAutomaticPositions(
    [MANUAL, AUTO],
    [order({ id: 'o-manual', planId: 'plan-manual' }), order({ id: 'o-auto', planId: 'plan-auto' })],
  );
  assert.deepEqual(positions.map((p) => p.planId), ['plan-auto']);
  assert.equal(positions[0]!.symbol, '005930');
  assert.equal(positions[0]!.quantity, 10);
  assert.equal(positions[0]!.stopPrice, 68000);
  assert.deepEqual(positions[0]!.targetPrices, [75000, 80000]);
});

test('자동 청산(reduceOnly) 계획은 진입 포지션으로 세지 않고 잔량을 차감한다', () => {
  const exit = plan({ id: 'plan-exit', reduceOnly: true, signalReasons: ['AUTO_EXIT_ENTRY_PLAN:plan-auto'], side: 'sell' });
  const positions = activeAutomaticPositions(
    [AUTO, exit],
    [order({ id: 'o-auto', planId: 'plan-auto' }), order({ id: 'o-exit', planId: 'plan-exit', filledQuantity: 4 })],
  );
  assert.deepEqual(positions.map((p) => p.planId), ['plan-auto']);
  assert.equal(positions[0]!.quantity, 6);
});

test('체결 수량을 증명할 수 없는 계획은 목록에서 뺀다(추정 금지)', () => {
  const positions = activeAutomaticPositions([AUTO], [order({ planId: 'plan-auto', state: 'ACCEPTED', filledQuantity: 0 })]);
  assert.deepEqual(positions, []);
  // 미체결 order 는 청산 근거가 아니다.
  const noOrder = activeAutomaticPositions([AUTO], []);
  assert.deepEqual(noOrder, []);
});

test('일시정지 정책은 자동 신규진입만 멈추고 긴급정지 상태를 임의로 해제하지 않는다', () => {
  const base = { mode: 'automatic', automaticEnabled: true, emergencyStopped: false, newEntriesStopped: false } as TradingPolicy;
  const paused = pausePolicy(base);
  assert.equal(paused.mode, 'approval');
  assert.equal(paused.automaticEnabled, false);
  assert.equal(paused.emergencyStopped, false);

  const fromEmergency = pausePolicy({ ...base, emergencyStopped: true });
  assert.equal(fromEmergency.emergencyStopped, true);
});

test('긴급정지 정책은 신규진입·실거래 무장·시장/거래소를 전부 닫는다', () => {
  const base = {
    mode: 'automatic', automaticEnabled: true, emergencyStopped: false, newEntriesStopped: false,
    cryptoLiveArm: { armedAt: '2026-12-10T00:00:00.000Z' },
    marketEnabled: { domestic_stock: true, us_stock: true, crypto_spot: true, crypto_futures: true },
    exchangeEnabled: { bitget: true, upbit: true, kiwoom: true, toss: true },
  } as unknown as TradingPolicy;
  const stopped = emergencyStopPolicy(base);
  assert.equal(stopped.emergencyStopped, true);
  assert.equal(stopped.newEntriesStopped, true);
  assert.equal(stopped.automaticEnabled, false);
  assert.equal(stopped.cryptoLiveArm, null);
  assert.deepEqual(stopped.marketEnabled, { domestic_stock: false, us_stock: false, crypto_spot: false, crypto_futures: false });
  assert.deepEqual(stopped.exchangeEnabled, { bitget: false, upbit: false, kiwoom: false, toss: false });
});

test('자동 진입 보유 목록은 기본이 실계좌이고 모의 계획은 제외한다', () => {
  const paperAuto = plan({ id: 'plan-paper', symbol: 'BTC', market: 'KRW', exchange: 'upbit', accountMode: 'paper' });
  const rows = [AUTO, paperAuto];
  const fills = [order({ id: 'o-auto', planId: 'plan-auto', filledQuantity: 10 }),
    order({ id: 'o-paper', planId: 'plan-paper', filledQuantity: 0.05 })];
  // 화면의 '자동 진입 보유' 는 실계좌 기준이다(모의 체결이 섞이면 실제 보유로 오인된다).
  assert.deepEqual(activeAutomaticPositions(rows, fills).map((p) => p.planId), ['plan-auto']);
  assert.deepEqual(activeAutomaticPositions(rows, fills, 'paper').map((p) => p.planId), ['plan-paper']);
  assert.deepEqual(activeAutomaticPositions(rows, fills, 'all').map((p) => p.planId), ['plan-auto', 'plan-paper']);
});
