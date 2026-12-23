import assert from 'node:assert/strict';
import test from 'node:test';
import { tradeAutomationJournalPayloadsFromSnapshot } from './trade-automation-unified-journal-adapter';
import { buildUnifiedTradeJournal } from './unified-trade-journal.service';
import type { TradingOrder, TradingPlan } from './trade-automation.types';

const USER = '11111111-1111-1111-1111-111111111111';
const AT = '2026-10-24T01:02:58.790Z';

function plan(overrides: Partial<TradingPlan> = {}): TradingPlan {
  return {
    id: 'plan-1', userId: USER, exchange: 'bitget', accountMode: 'paper', market: 'USDT-FUTURES',
    symbol: 'BTCUSDT', side: 'buy', orderType: 'market', strategyId: 'adapter_test',
    executionMode: 'automatic', reduceOnly: false, signalState: 'entry_ready',
    createdAt: AT, updatedAt: AT, ...overrides,
  } as unknown as TradingPlan;
}

function order(overrides: Partial<TradingOrder> = {}): TradingOrder {
  return {
    id: 'order-1', userId: USER, planId: 'plan-1', exchange: 'bitget', accountMode: 'paper',
    symbol: 'BTCUSDT', state: 'FILLED', requestedQuantity: 0.002222,
    filledQuantity: 0.002222, remainingQuantity: 0.002222, averageFillPrice: 100000,
    feeAmount: 0.1, feeCurrency: 'USDT', taxAmount: null, taxCurrency: null,
    fills: [{ id: 'fill-1', filledAt: AT, quantity: 0.002222, price: 100000, feeAmount: 0.1 }],
    createdAt: AT, updatedAt: AT, ...overrides,
  } as unknown as TradingOrder;
}

test('stale stored remainingQuantity does not fail journal integrity for a fully filled paper order', () => {
  // 실제 원장 값: 요청 0.002222 / 체결 0.002222 / 잔여 0.002222 (전량 체결인데 미갱신)
  const payloads = tradeAutomationJournalPayloadsFromSnapshot(USER, [order()], [plan()]);
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0]!.quantity, 0.002222);
  assert.equal(payloads[0]!.filledQuantity, 0.002222);
  assert.equal(payloads[0]!.remainingQuantity, 0);
  const journal = buildUnifiedTradeJournal(payloads, {}, new Date('2026-10-25T00:00:00.000Z'));
  assert.equal(journal.integrityIssues.filter((issue) => issue.code === 'TRADE_QUANTITY_MISMATCH').length, 0);
});

test('consistent remainingQuantity is preserved as stored (partial fill is not rewritten)', () => {
  const payloads = tradeAutomationJournalPayloadsFromSnapshot(USER, [order({
    requestedQuantity: 1, filledQuantity: 0.4, remainingQuantity: 0.6,
    fills: [{ id: 'fill-1', filledAt: AT, quantity: 0.4, price: 100000, feeAmount: 0.1 }],
  } as Partial<TradingOrder>)], [plan()]);
  assert.equal(payloads[0]!.quantity, 1);
  assert.equal(payloads[0]!.filledQuantity, 0.4);
  assert.equal(payloads[0]!.remainingQuantity, 0.6);
});
