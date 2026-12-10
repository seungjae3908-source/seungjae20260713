import test from 'node:test';
import assert from 'node:assert/strict';
import { upbitContractViolationSnapshot } from './trade-order-recovery.service';
import type { TradingOrder, TradingPlan } from './trade-automation.types';

// The real 2026-12-09 incident order (uuid 38e60c1d-...): a plan approved for
// 6,000 KRW that the exchange filled for 169,453 KRW.
const plan = {
  id: 'plan-incident',
  symbol: 'KRW-BTC',
  market: 'KRW',
  side: 'buy',
  orderType: 'market',
  quoteAmount: 6_000,
  estimatedKrw: 6_000,
} as unknown as TradingPlan;

const order = {
  id: '3883a14a-0000-0000-0000-000000000000',
  clientOrderId: 'sj-buy-incident',
  exchangeOrderId: '38e60c1d-8652-4c2a-9fbe-bd4a3ab75a8d',
  feeAmount: null,
  manualReviewRequired: true,
  retryCount: 1,
  lastErrorCode: 'UPBIT_QUOTE_ORDER_CONTRACT_MISMATCH',
} as unknown as TradingOrder;

function payload(overrides: Record<string, unknown> = {}) {
  return {
    uuid: '38e60c1d-8652-4c2a-9fbe-bd4a3ab75a8d',
    identifier: 'sj-buy-incident',
    market: 'KRW-BTC',
    side: 'bid',
    ord_type: 'price',
    price: '169453',
    state: 'cancel',
    executed_volume: '0.00260704',
    remaining_volume: '0',
    paid_fee: '84.72619296',
    created_at: '2026-12-09T08:45:11+09:00',
    trades: [{ uuid: 't1', price: '64998000', volume: '0.00260704', funds: '169452.38592' }],
    ...overrides,
  };
}

test('terminal quote-sized over-approval is recorded exactly as executed and stays flagged', () => {
  const decision = upbitContractViolationSnapshot(payload(), plan, order);
  assert.notEqual(decision.state, null);
  if (decision.state === null) return;
  assert.equal(decision.state, 'CANCELED');
  assert.equal(decision.patch.filledQuantity, 0.00260704);
  assert.equal(decision.patch.exchangeOrderId, '38e60c1d-8652-4c2a-9fbe-bd4a3ab75a8d');
  assert.equal(decision.patch.feeAmount, 84.72619296);
  assert.equal(decision.patch.feeCurrency, 'KRW');
  assert.equal(decision.patch.cancelable, false);
  assert.equal(decision.patch.manualReviewRequired, true);
  assert.equal(decision.patch.lastErrorCode, 'UPBIT_QUOTE_ORDER_CONTRACT_MISMATCH');
  assert.equal(decision.patch.fills?.length, 1);
  assert.ok(Math.abs((decision.patch.averageFillPrice ?? 0) - 64998000) < 1, `avg=${decision.patch.averageFillPrice}`);
  assert.equal(decision.metadata.approvedQuoteAmount, 6_000);
  assert.equal(decision.metadata.providerQuoteAmount, 169_453);
  assert.equal(decision.metadata.contractViolationAdjudicated, true);
  assert.equal(decision.metadata.manualReviewRequired, true);
});

test('a still-live contract-violating order is never auto-closed', () => {
  const decision = upbitContractViolationSnapshot(payload({ state: 'wait', executed_volume: '0' }), plan, order);
  assert.equal(decision.state, null);
  if (decision.state !== null) return;
  assert.equal(decision.errorCode, 'UPBIT_QUOTE_ORDER_CONTRACT_MISMATCH');
});

test('a limit order in the quote-sized path is not adjudicated', () => {
  const decision = upbitContractViolationSnapshot(payload({ ord_type: 'limit' }), plan, order);
  assert.equal(decision.state, null);
  if (decision.state !== null) return;
  assert.equal(decision.errorCode, 'UPBIT_QUOTE_ORDER_CONTRACT_MISMATCH');
});

test('a market identity mismatch is refused before anything is recorded', () => {
  const decision = upbitContractViolationSnapshot(payload({ market: 'KRW-ETH' }), plan, order);
  assert.equal(decision.state, null);
  if (decision.state !== null) return;
  assert.equal(decision.errorCode, 'UPBIT_ORDER_IDENTITY_MISMATCH');
});

test('an unknown provider status is refused', () => {
  const decision = upbitContractViolationSnapshot(payload({ state: 'weird' }), plan, order);
  assert.equal(decision.state, null);
  if (decision.state !== null) return;
  assert.equal(decision.errorCode, 'UPBIT_ORDER_STATUS_UNKNOWN');
});
