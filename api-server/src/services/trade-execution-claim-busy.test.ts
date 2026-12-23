import test from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryTradingRepository } from './trade-automation.repository';
import { TradeExecutionService } from './trade-execution.service';
import type { TradingOrder, TradingPlan } from './trade-automation.types';

const USER_ID = '22222222-2222-2222-2222-222222222222';
const NOW = new Date('2026-12-09T08:00:00.000Z');

function plan(): TradingPlan {
  return { id: 'p1', userId: USER_ID, exchange: 'upbit', accountMode: 'paper', executionMode: 'manual',
    strategyId: 's', signalId: 'sig', symbol: 'BTC', market: 'KRW', side: 'buy', orderType: 'market',
    quantity: null, quoteAmount: 6000, limitPrice: null, estimatedKrw: 6000, stopPrice: null,
    targetPrices: [], splitRatios: [100], signalReasons: [], estimatedSlippagePercent: 0.1,
    averageSpreadPercent: 0.1, economics: null, state: 'SUBMITTED', version: 0, idempotencyKey: 'k',
    approvedAt: NOW.toISOString(), approvalExpiresAt: null,
    createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() } as unknown as TradingPlan;
}

test('an in-flight execution claim surfaces a retryable busy error instead of a silent SUBMITTED return', async () => {
  const repository = new InMemoryTradingRepository();
  const service = new TradeExecutionService(repository);
  Object.assign(service, {
    async assertCurrentAutomaticMemberAccess() {},
    async orderExecutionSafety() { return { allowed: true, blockCodes: [], warnings: [] }; },
  });
  const order = { id: 'o1', userId: USER_ID, planId: 'p1', exchange: 'upbit', state: 'SUBMITTED',
    version: 0, submissionStartedAt: null, requestedQuantity: null, filledQuantity: 0, fills: [],
    createdAt: NOW.toISOString(), updatedAt: NOW.toISOString() } as unknown as TradingOrder;
  await repository.saveOrder(order);
  const held = await repository.claimOrderExecution(order, 0, 'other-claim-id');
  assert.ok(held, 'the competing attempt holds the claim');
  await assert.rejects(service.execute(USER_ID, plan(), held!), /TRADE_ORDER_EXECUTION_CLAIM_BUSY:30/u);
  const stored = await repository.getOrder(USER_ID, 'o1');
  assert.equal(stored?.state, 'SUBMITTED');
  assert.equal(stored?.submissionStartedAt ?? null, null);
  assert.equal(stored?.exchangeOrderId ?? null, null);
});
