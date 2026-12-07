import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateMarketLedgerReconciliation,
  MARKET_LEDGER_RECONCILIATION_VERSION,
} from './market-ledger-reconciliation.service';
import {
  DEFAULT_TRADING_POLICY,
  type TradingOrder,
  type TradingPlan,
  type TradingPolicy,
} from './trade-automation.types';
import type {
  CanonicalAccountSnapshot,
  CanonicalPosition,
} from '../features/account-readonly/account-readonly.contract';

const USER = '11111111-1111-1111-1111-111111111111';
const NOW = Date.parse('2026-12-07T02:00:00.000Z');
const ISO = new Date(NOW).toISOString();

function policy(overrides: Partial<TradingPolicy> = {}): TradingPolicy {
  return {
    ...structuredClone(DEFAULT_TRADING_POLICY),
    mode: 'automatic',
    automaticEnabled: true,
    enabledStrategies: ['formula-test'],
    totalCapitalKrw: 400_000,
    maxOrderKrw: 100_000,
    maxInstrumentKrw: 100_000,
    maxAssetPercent: 100,
    maxOpenPositions: 8,
    totalDailyLossLimitPercent: 2,
    marketEnabled: { domestic_stock: true, us_stock: true, crypto_spot: true, crypto_futures: true },
    exchangeEnabled: { toss: true, kiwoom: true, upbit: true, bitget: true },
    maxAssetClassKrw: { domestic_stock: 100_000, us_stock: 100_000, crypto_spot: 100_000, crypto_futures: 100_000 },
    ...overrides,
  } as TradingPolicy;
}

function plan(id: string, overrides: Partial<TradingPlan> = {}): TradingPlan {
  return {
    id,
    userId: USER,
    version: 0,
    state: 'SUBMITTED',
    idempotencyKey: id,
    executionMode: 'automatic',
    accountMode: 'live',
    exchange: 'upbit',
    market: 'KRW',
    symbol: id,
    strategyId: 'formula-test',
    signalId: `signal-${id}`,
    signalReasons: [],
    side: 'buy',
    reduceOnly: false,
    orderType: 'limit',
    quantity: 1,
    estimatedKrw: 70_000,
    stopPrice: 99,
    limitPrice: 100,
    targetPrices: [105],
    splitRatios: [100],
    approvedAt: null,
    approvalExpiresAt: null,
    createdAt: ISO,
    updatedAt: ISO,
    marketSnapshot: { currentPrice: 100, openPositionCount: 0 } as TradingPlan['marketSnapshot'],
    ...overrides,
  };
}

function order(parent: TradingPlan, overrides: Partial<TradingOrder> = {}): TradingOrder {
  return {
    id: `order-${parent.id}`,
    planId: parent.id,
    userId: parent.userId,
    exchange: parent.exchange,
    state: 'SUBMITTED',
    version: 0,
    clientOrderId: `client-${parent.id}`,
    exchangeOrderId: null,
    requestedQuantity: 1,
    remainingQuantity: 1,
    filledQuantity: 0,
    averageFillPrice: null,
    retryCount: 0,
    lastErrorCode: null,
    feeAmount: 0,
    feeCurrency: 'KRW',
    taxAmount: 0,
    taxCurrency: 'KRW',
    createdAt: ISO,
    updatedAt: ISO,
    ...overrides,
  };
}

function filled(parent: TradingPlan, quantity: number, price: number, overrides: Partial<TradingOrder> = {}): TradingOrder {
  return order(parent, {
    state: 'FILLED',
    filledQuantity: quantity,
    remainingQuantity: 0,
    averageFillPrice: price,
    exchangeUpdatedAt: ISO,
    ...overrides,
  });
}

function snapshot(overrides: Partial<CanonicalAccountSnapshot> = {}): CanonicalAccountSnapshot {
  return {
    provider: 'upbit',
    readOnly: true,
    connected: true,
    status: 'CONNECTED',
    accounts: null,
    balances: [{ currency: 'KRW', available: 100_000, locked: 0, total: 100_000, estimatedKrwValue: 100_000 }],
    positions: [],
    openOrders: [],
    checkedAt: ISO,
    lastGoodAt: ISO,
    stale: false,
    errorCode: null,
    orderRequests: 0,
    cancelRequests: 0,
    amendRequests: 0,
    transferRequests: 0,
    withdrawalRequests: 0,
    credentialsReturned: false,
    liveTradingEnabled: false,
    autoTradingEnabled: false,
    ...overrides,
  };
}

function position(overrides: Partial<CanonicalPosition> = {}): CanonicalPosition {
  return {
    market: 'KRW',
    symbol: 'BTC',
    quantity: 1,
    availableQuantity: 1,
    averageEntryPrice: 100,
    currentPrice: 100,
    marketValue: 100,
    unrealizedPnl: 0,
    unrealizedPnlPercent: 0,
    leverage: null,
    liquidationPrice: null,
    marginMode: null,
    side: null,
    ...overrides,
  };
}

function evaluate(input: {
  plan?: TradingPlan;
  plans?: TradingPlan[];
  orders?: TradingOrder[];
  snapshot?: CanonicalAccountSnapshot;
  policy?: TradingPolicy;
  capitalMovementsKrw?: number | null;
}) {
  const target = input.plan ?? plan('BTC');
  return evaluateMarketLedgerReconciliation({
    plan: target,
    policy: input.policy ?? policy(),
    snapshot: input.snapshot ?? snapshot(),
    plans: input.plans ?? [target],
    orders: input.orders ?? [],
    capitalMovementsKrw: input.capitalMovementsKrw === undefined ? 0 : input.capitalMovementsKrw,
    nowMs: NOW,
  });
}

test('적용 범위: Paper 계좌와 수동 계획은 원장 대조 대상이 아니다', () => {
  const paper = evaluate({ plan: plan('BTC', { accountMode: 'paper' }) });
  assert.equal(paper.version, MARKET_LEDGER_RECONCILIATION_VERSION);
  assert.equal(paper.status, 'NOT_APPLICABLE');
  assert.equal(paper.blocksNewEntries, false);
  assert.deepEqual(paper.blockCodes, ['MARKET_LEDGER_PAPER_ACCOUNT']);

  const manual = evaluate({ plan: plan('BTC', { executionMode: 'manual' }) });
  assert.equal(manual.status, 'NOT_APPLICABLE');
  assert.deepEqual(manual.blockCodes, ['MARKET_LEDGER_MANUAL_PLAN']);
});

test('확정: 현금·실현손익·비용·예약·증거금이 모두 확인되면 drift 0 으로 확정한다', () => {
  const result = evaluate({ capitalMovementsKrw: 0 });

  assert.equal(result.status, 'WITHIN_TOLERANCE');
  assert.equal(result.blocksNewEntries, false);
  assert.equal(result.projection?.allocatedKrw, 100_000);
  assert.equal(result.projection?.exchangeAvailableKrw, 100_000);
  assert.equal(result.projection?.driftKrw, 0);
  assert.equal(result.evidence.realizedPnlKrw, 0, '거래가 없을 때의 0은 확인된 0이다');
  assert.equal(result.evidence.costsKrw, 0);
  assert.deepEqual(result.blockCodes, []);
});

test('드리프트: 거래소 현금이 원장보다 1,000원 넘게 부족하면 신규 진입을 막는다', () => {
  const result = evaluate({
    snapshot: snapshot({
      balances: [{ currency: 'KRW', available: 90_000, locked: 0, total: 90_000, estimatedKrwValue: 90_000 }],
    }),
    capitalMovementsKrw: 0,
  });

  assert.equal(result.status, 'DRIFT_UNRESOLVED');
  assert.equal(result.blocksNewEntries, true);
  assert.equal(result.projection?.driftKrw, -10_000);
  assert.ok(result.blockCodes.includes('MARKET_LEDGER_EXCHANGE_DRIFT_UNRESOLVED'));
});

test('미확정: 입출금 원장이 없으면 잔고가 맞아도 확정하지 않고 차단도 하지 않는다', () => {
  const result = evaluate({ capitalMovementsKrw: null });

  assert.equal(result.status, 'UNVERIFIED');
  assert.equal(result.blocksNewEntries, false, '확인 불가는 차단이 아니다');
  assert.ok(result.blockCodes.includes('CAPITAL_MOVEMENT_LEDGER_UNAVAILABLE'));
  assert.equal(result.projection?.availableKrw, 100_000, '구성요소 자체는 계산해 남긴다');
  assert.equal(result.projection?.exchangeAvailableKrw, null, '입출금 원장이 없으면 잔고 비교도 미확인이다');
});

test('미확정: 수동 보유 포지션이 섞인 계좌는 자동 원장과 대조하지 않는다', () => {
  const result = evaluate({
    snapshot: snapshot({ positions: [position({ symbol: 'MANUAL', quantity: 5, averageEntryPrice: 100, marketValue: 500 })] }),
  });

  assert.equal(result.status, 'UNVERIFIED');
  assert.ok(result.blockCodes.includes('MANUAL_POSITION_SCOPE_UNVERIFIED'));
  assert.equal(result.blocksNewEntries, false);
  assert.equal(result.evidence.manualPositionCount, 1);
  assert.equal(result.evidence.manualPositionCostKrw, null, '수동 원가는 0이 아니라 미확인이다');
});

test('증거금: 자동 보유 포지션 원가는 가용액에서 차감되어 잔고와 일치한다', () => {
  const entry = plan('BTC');
  const entryOrder = filled(entry, 10, 100);
  const result = evaluate({
    plan: entry,
    plans: [entry],
    orders: [entryOrder],
    snapshot: snapshot({
      balances: [{ currency: 'KRW', available: 99_000, locked: 0, total: 99_000, estimatedKrwValue: 99_000 }],
      positions: [position({ symbol: 'BTC', quantity: 10, averageEntryPrice: 100, marketValue: 1_000 })],
    }),
    capitalMovementsKrw: 0,
  });

  assert.equal(result.evidence.openPositionCount, 1);
  assert.equal(result.evidence.autoPositionCostKrw, 1_000);
  assert.equal(result.projection?.positionMarginKrw, 1_000);
  assert.equal(result.projection?.availableKrw, 99_000);
  assert.equal(result.status, 'WITHIN_TOLERANCE');
});

test('실현손익: 청산 수익이 원장 가용액에 반영되어 잔고와 일치한다', () => {
  const entry = plan('BTC');
  const exit = plan('BTC-exit', {
    symbol: 'BTC',
    reduceOnly: true,
    side: 'sell',
    signalReasons: ['AUTO_EXIT_ENTRY_PLAN:BTC'],
    estimatedKrw: 0,
  });
  const result = evaluate({
    plan: entry,
    plans: [entry, exit],
    orders: [filled(entry, 10, 100), filled(exit, 10, 110)],
    snapshot: snapshot({
      balances: [{ currency: 'KRW', available: 100_100, locked: 0, total: 100_100, estimatedKrwValue: 100_100 }],
    }),
    capitalMovementsKrw: 0,
  });

  assert.equal(result.evidence.realizedPnlKrw, 100);
  assert.equal(result.evidence.closedTradeCount, 1);
  assert.equal(result.projection?.availableKrw, 100_100);
  assert.equal(result.status, 'WITHIN_TOLERANCE');
});

test('예약: 미체결 진입 주문 금액은 가용액에서 차감된다', () => {
  const entry = plan('BTC');
  const pending = plan('ETH', { symbol: 'ETH', estimatedKrw: 30_000 });
  const result = evaluate({
    plan: entry,
    plans: [entry, pending],
    orders: [order(pending)],
    snapshot: snapshot({
      balances: [{ currency: 'KRW', available: 70_000, locked: 0, total: 70_000, estimatedKrwValue: 70_000 }],
    }),
    capitalMovementsKrw: 0,
  });

  assert.equal(result.evidence.openOrderReservedKrw, 30_000);
  assert.equal(result.projection?.availableKrw, 70_000);
  assert.equal(result.status, 'WITHIN_TOLERANCE');
});

test('비용 미확인: 국내주식 매도세가 없으면 0으로 채우지 않고 UNVERIFIED 로 남긴다', () => {
  const entry = plan('005930', { exchange: 'kiwoom', market: 'KR', symbol: '005930', side: 'buy' });
  const exit = plan('005930-exit', {
    exchange: 'kiwoom',
    market: 'KR',
    symbol: '005930',
    side: 'sell',
    reduceOnly: true,
    signalReasons: ['AUTO_EXIT_ENTRY_PLAN:005930'],
  });
  const result = evaluate({
    plan: entry,
    plans: [entry, exit],
    orders: [
      filled(entry, 10, 100),
      filled(exit, 10, 110, { taxAmount: null, taxCurrency: null }),
    ],
    snapshot: snapshot({
      provider: 'kiwoom',
      balances: [{ currency: 'KRW', available: 100_000, locked: 0, total: 100_000, estimatedKrwValue: 100_000 }],
    }),
    capitalMovementsKrw: 0,
  });

  assert.equal(result.status, 'UNVERIFIED');
  assert.equal(result.evidence.costsKrw, null);
  assert.equal(result.evidence.realizedPnlKrw, null);
  assert.ok(result.blockCodes.includes('SELL_TAX_UNVERIFIED'));
});

test('스냅샷 신선도: 오래됐거나 끊긴 잔고로 드리프트를 확정하지 않는다', () => {
  const stale = evaluate({
    snapshot: snapshot({ checkedAt: new Date(NOW - 10 * 60_000).toISOString() }),
  });
  assert.equal(stale.status, 'UNVERIFIED');
  assert.ok(stale.blockCodes.includes('EXCHANGE_SNAPSHOT_STALE'));

  const disconnected = evaluate({ snapshot: snapshot({ connected: false, status: 'UNAVAILABLE' }) });
  assert.equal(disconnected.status, 'UNVERIFIED');
  assert.ok(disconnected.blockCodes.includes('EXCHANGE_SNAPSHOT_NOT_CONNECTED'));
});

test('환산: KRW 가 아닌 잔고는 확인된 환율이 없으면 추정하지 않는다', () => {
  const us = plan('AAPL', { exchange: 'toss', market: 'US', symbol: 'AAPL', estimatedKrw: 100_000 });
  const unknownFx = evaluateMarketLedgerReconciliation({
    plan: us,
    policy: policy(),
    snapshot: snapshot({
      provider: 'toss',
      balances: [{ currency: 'USD', available: 100, locked: 0, total: null, estimatedKrwValue: null }],
      positions: [],
    }),
    plans: [us],
    orders: [],
    capitalMovementsKrw: 0,
    nowMs: NOW,
  });
  assert.ok(unknownFx.blockCodes.some((code) => code.startsWith('FX_UNVERIFIED')));
  assert.equal(unknownFx.evidence.cashAvailableKrw, null, '환율을 모르면 0이 아니라 null 이다');

  const derived = evaluateMarketLedgerReconciliation({
    plan: us,
    policy: policy(),
    snapshot: snapshot({
      provider: 'toss',
      balances: [{ currency: 'USD', available: 100, locked: 0, total: 100, estimatedKrwValue: 135_000 }],
      positions: [],
    }),
    plans: [us],
    orders: [],
    capitalMovementsKrw: 0,
    nowMs: NOW,
  });
  assert.equal(derived.evidence.fxToKrw, 1_350);
  assert.equal(derived.evidence.fxSource, 'BROKER_BALANCE_VALUATION');
  assert.equal(derived.evidence.cashAvailableKrw, 135_000);
});
