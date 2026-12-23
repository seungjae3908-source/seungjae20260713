import test from 'node:test';
import assert from 'node:assert/strict';
import type { NormalizedCandle } from './futures-market-data.service';
import { KR_STOCK_SELL_TAX_RATE, runBacktest, type BacktestRequest } from './backtest-engine.service';
import { backtestCostPolicy, buildBacktestPaperHandoffs } from './backtest-paper-handoff.service';
import { adverseFillPrice } from './paper-trading-core.service';
import {
  applyPaperTradingAction,
  createPaperTradingState,
  type PaperContractRules,
  type PaperMarketData,
  type PaperTradingState,
} from './paper-trading-engine.service';

const STEP = 15 * 60_000;
const START = Date.UTC(2026, 0, 1);
const SLIPPAGE = 0.0005;
const FUNDING_RATE = 0.0001;
const FUNDING_INTERVAL_HOURS = 8;
const ENTRY_OPEN = 104;

const near = (actual: number, expected: number, tolerance = 1e-9) => Math.abs(actual - expected) <= tolerance;

function candle(index: number, close: number, overrides: Partial<NormalizedCandle> = {}): NormalizedCandle {
  const open = overrides.open ?? close;
  return {
    timestamp: START + index * STEP,
    open,
    high: overrides.high ?? Math.max(open, close) + 1,
    low: overrides.low ?? Math.min(open, close) - 1,
    close,
    volume: overrides.volume ?? 100,
    quoteVolume: close * (overrides.volume ?? 100),
    timeframe: '15m',
    symbol: 'BTCUSDT',
    market: 'crypto-futures',
    source: 'parity-fixture',
    isClosed: true,
    isDelayed: false,
    updatedAt: new Date(START + index * STEP).toISOString(),
    ...overrides,
  };
}

/** Long breakout at index 60, entry at 61, then flat bars until end_of_data at the last bar. */
function heldLongCandles(holdBars: number): NormalizedCandle[] {
  const rows: NormalizedCandle[] = [];
  for (let index = 0; index < 60; index += 1) rows.push(candle(index, 100));
  rows.push(candle(60, 104, { open: 100, high: 105, low: 99, volume: 1_000 }));
  const lastIndex = 61 + holdBars;
  for (let index = 61; index <= lastIndex; index += 1) {
    rows.push(candle(index, ENTRY_OPEN, {
      open: ENTRY_OPEN,
      high: ENTRY_OPEN * 1.01,
      low: ENTRY_OPEN * 0.99,
      volume: 100,
    }));
  }
  return rows;
}

function request(overrides: Partial<BacktestRequest> = {}): BacktestRequest {
  return {
    market: 'crypto-futures',
    symbol: 'BTCUSDT',
    timeframe: '15m',
    startTime: START,
    endTime: START + 200 * STEP,
    initialCapital: 10_000,
    strategy: 'breakout',
    side: 'long',
    parameters: { lookback: 20, volumePeriod: 20, volumeMultiplier: 1.2 },
    riskPercent: 0.5,
    leverage: 2,
    entryFeeRate: 0.0006,
    exitFeeRate: 0.0006,
    slippageRate: SLIPPAGE,
    fundingRatePerInterval: FUNDING_RATE,
    fundingIntervalHours: FUNDING_INTERVAL_HOURS,
    stopLossMode: 'percent',
    stopLossValue: 20,
    takeProfitMode: 'risk_multiple',
    takeProfitValue: 20,
    trailingStop: { enabled: false },
    maximumConcurrentPositions: 1,
    maximumTradesPerDay: 10,
    intrabarPriority: 'stop_first',
    quantityStep: 0.001,
    quantityPrecision: 3,
    minimumQuantity: 0.001,
    minimumNotional: 5,
    maximumLeverage: 7,
    contractRulesStatus: 'live',
    ...overrides,
  };
}

function expectedFundingPeriods(holdHours: number) {
  return holdHours / FUNDING_INTERVAL_HOURS;
}

function runHeldLong(holdHours: number) {
  const holdBars = (holdHours * 60) / 15;
  const rows = heldLongCandles(holdBars);
  const result = runBacktest(request({ endTime: rows.at(-1)!.timestamp }), rows);
  assert.equal(result.trades.length, 1, 'fixture must produce exactly one trade');
  const trade = result.trades[0];
  assert.equal(trade.exitReason, 'end_of_data');
  return { result, trade };
}

const paperMarket = (price: number, at: Date): PaperMarketData => ({
  symbol: 'BTCUSDT',
  price,
  lastPrice: price,
  markPrice: price,
  bidPrice: price,
  askPrice: price,
  fundingRate: FUNDING_RATE,
  status: 'live',
  updatedAt: at.toISOString(),
  warnings: [],
});

const paperRules = (at: Date): PaperContractRules => ({
  symbol: 'BTCUSDT',
  quantityStep: 0.001,
  quantityPrecision: 3,
  minimumQuantity: 0.001,
  minimumNotional: 5,
  maximumLeverage: 10,
  maintenanceMarginRate: 0.005,
  status: 'live',
  updatedAt: at.toISOString(),
  warnings: [],
});

function placePaperLong(at: Date): PaperTradingState {
  const result = applyPaperTradingAction(createPaperTradingState(10_000, at), {
    type: 'place_order',
    eventId: 'parity-place-1',
    request: {
      symbol: 'BTCUSDT',
      side: 'long',
      orderType: 'market',
      leverage: 2,
      stopLossPrice: ENTRY_OPEN * 0.98,
      takeProfitPrice1: ENTRY_OPEN * 1.05,
      takeProfitPrice2: ENTRY_OPEN * 1.08,
      targetClosePercent1: 50,
      targetClosePercent2: 50,
      strategyName: 'parity',
      marketRegime: 'trend',
    },
    market: paperMarket(ENTRY_OPEN, at),
    contractRules: paperRules(at),
    riskInput: {
      market: 'crypto-futures',
      symbol: 'BTCUSDT',
      side: 'long',
      accountBalance: 10_000,
      entryPrice: ENTRY_OPEN,
      stopLossPrice: ENTRY_OPEN * 0.98,
      targetPrice1: ENTRY_OPEN * 1.05,
      targetPrice2: ENTRY_OPEN * 1.08,
      leverage: 2,
      riskPercent: 0.5,
      entryFeeRate: 0.0006,
      exitFeeRate: 0.0006,
      slippageRate: SLIPPAGE,
      estimatedFundingRate: FUNDING_RATE,
      dataStatus: 'live',
      contractRulesStatus: 'live',
    },
  }, at);
  assert.equal(result.order?.status, 'filled');
  assert.ok(result.position);
  return result.state;
}

function closePaperLong(state: PaperTradingState, at: Date) {
  const position = state.positions.find((item) => item.status === 'open');
  assert.ok(position);
  const result = applyPaperTradingAction(state, {
    type: 'close_position',
    eventId: 'parity-close-1',
    positionId: position.id,
    percentage: 100,
    market: paperMarket(ENTRY_OPEN, at),
    at: at.toISOString(),
  }, at);
  const fill = result.fills.at(-1);
  assert.ok(fill);
  return { result, fill, position };
}

test('E2E-BACKTEST-COST-PARITY: funding accrues pro-rata over holding time, not floored to whole intervals', () => {
  // Old behaviour: 4h (half an interval) was floored to 0 funding while Paper charged half an interval.
  const { trade } = runHeldLong(4);
  const expected = ENTRY_OPEN * trade.quantity * FUNDING_RATE * expectedFundingPeriods(4);
  assert.ok(trade.fundingCost > 0, 'sub-interval holding must not be free funding');
  assert.ok(near(trade.fundingCost, expected, 1e-12), `4h funding ${trade.fundingCost} != ${expected}`);

  // 20h used to floor to 2 intervals (0.2001); Paper charges 2.5 intervals.
  const { trade: trade20 } = runHeldLong(20);
  assert.ok(near(trade20.fundingCost, ENTRY_OPEN * trade20.quantity * FUNDING_RATE * 2.5, 1e-12));
});

test('E2E-BACKTEST-COST-PARITY: funding is based on the reference (pre-slippage) entry notional', () => {
  const { trade } = runHeldLong(8);
  const referenceNotional = ENTRY_OPEN * trade.quantity;
  const slippedNotional = trade.entryPrice * trade.quantity;
  assert.ok(near(trade.fundingCost, referenceNotional * FUNDING_RATE, 1e-12));
  assert.ok(!near(trade.fundingCost, slippedNotional * FUNDING_RATE, 1e-12), 'slipped notional would overtax funding');
});

test('E2E-BACKTEST-COST-PARITY: backtest funding equals Paper settlement funding for the same hold', () => {
  const entryAt = new Date(START + 61 * STEP);
  const exitAt = new Date(entryAt.getTime() + 4 * 3_600_000);
  const state = placePaperLong(entryAt);
  const { fill, position } = closePaperLong(state, exitAt);
  const paperFunding = position.entryReferencePrice * position.quantity * FUNDING_RATE * expectedFundingPeriods(4);
  assert.ok(near(fill.fundingCost, paperFunding, 1e-12), `paper funding ${fill.fundingCost} != ${paperFunding}`);

  const { trade } = runHeldLong(4);
  const backtestPerUnit = trade.fundingCost / (trade.quantity * ENTRY_OPEN);
  const paperPerUnit = fill.fundingCost / (position.quantity * position.entryReferencePrice);
  assert.ok(near(backtestPerUnit, paperPerUnit, 1e-12), `per-unit funding ${backtestPerUnit} != ${paperPerUnit}`);
});

test('E2E-BACKTEST-COST-PARITY: short funding is receivable, matching Paper sign', () => {
  // Short breakout at index 60; entry at 61 and a 4h hold to end_of_data.
  const rows: NormalizedCandle[] = [];
  for (let index = 0; index < 60; index += 1) rows.push(candle(index, 96));
  rows.push(candle(60, 92, { open: 96, high: 96, low: 90, volume: 1_000 }));
  for (let index = 61; index <= 77; index += 1) {
    rows.push(candle(index, 92, { open: 92, high: 92.92, low: 91.08, volume: 100 }));
  }
  const result = runBacktest(request({ side: 'short', stopLossValue: 5, takeProfitValue: 3, endTime: rows.at(-1)!.timestamp }), rows);
  assert.equal(result.trades.length, 1);
  const trade = result.trades[0];
  assert.equal(trade.side, 'short');
  assert.ok(trade.fundingCost < 0, 'a short receives positive funding');
  assert.ok(near(trade.fundingCost, -92 * trade.quantity * FUNDING_RATE * 0.5, 1e-12));
});

test('E2E-BACKTEST-COST-PARITY: backtest slippage equals Paper adverse-fill slippage', () => {
  for (const holdHours of [4, 20]) {
    const { trade } = runHeldLong(holdHours);
    const rawEntry = trade.entryPrice / (1 + SLIPPAGE);
    const rawExit = trade.exitPrice / (1 - SLIPPAGE);
    const paperEntryFill = adverseFillPrice(rawEntry, 'long', SLIPPAGE, 'entry');
    const paperExitFill = adverseFillPrice(rawExit, 'long', SLIPPAGE, 'exit');
    assert.ok(near(paperEntryFill, trade.entryPrice, 1e-12));
    assert.ok(near(paperExitFill, trade.exitPrice, 1e-12));
    const paperSlippage = Math.abs(paperEntryFill - rawEntry) * trade.quantity
      + Math.abs(paperExitFill - rawExit) * trade.quantity;
    assert.ok(near(paperSlippage, trade.slippageCost, 1e-9), `slippage ${trade.slippageCost} != ${paperSlippage}`);
  }
});

test('E2E-BACKTEST-COST-PARITY: reported totals are the sum of per-trade costs', () => {
  const { result } = runHeldLong(20);
  assert.ok(near(result.totalFunding, result.trades.reduce((sum, trade) => sum + trade.fundingCost, 0)));
  assert.ok(near(result.totalSlippage, result.trades.reduce((sum, trade) => sum + trade.slippageCost, 0)));
  assert.ok(near(result.totalFees, result.trades.reduce((sum, trade) => sum + trade.entryFee + trade.exitFee, 0)));
});

test('E2E-BACKTEST-COST-PARITY: cost policy reference isolates tax assumptions', () => {
  const krCandles: NormalizedCandle[] = [{
    symbol: '005930', market: 'kr-stock', timeframe: '15m', timestamp: START,
    open: 70_000, high: 70_500, low: 69_500, close: 70_000, volume: 1_000, quoteVolume: 70_000_000,
    source: 'parity-fixture', isClosed: true, isDelayed: false, updatedAt: new Date(START).toISOString(),
  }];
  const krRequest = request({
    market: 'kr-stock', symbol: '005930', side: 'long', leverage: 1,
    fundingRatePerInterval: 0, fundingIntervalHours: 8,
    startTime: START, endTime: START + 60_000,
  });
  const sha = 'a'.repeat(40);
  const byDefault = buildBacktestPaperHandoffs(krRequest, krCandles, sha)[0];
  const zeroTax = buildBacktestPaperHandoffs({ ...krRequest, taxRate: 0 }, krCandles, sha)[0];
  const higherTax = buildBacktestPaperHandoffs({ ...krRequest, taxRate: 0.003 }, krCandles, sha)[0];
  assert.equal(backtestCostPolicy(krRequest).taxRate, KR_STOCK_SELL_TAX_RATE);
  assert.notEqual(byDefault.costPolicyRef, zeroTax.costPolicyRef, 'same ref for different tax is a false parity claim');
  assert.notEqual(zeroTax.costPolicyRef, higherTax.costPolicyRef);
  assert.equal(byDefault.costPolicyRef, buildBacktestPaperHandoffs({ ...krRequest, taxRate: KR_STOCK_SELL_TAX_RATE }, krCandles, sha)[0].costPolicyRef);
});

test('E2E-BACKTEST-COST-PARITY: cost policy declares only the modeled components', () => {
  const policy = backtestCostPolicy(request());
  assert.deepEqual([...policy.modeledCostComponents], ['commission', 'tax', 'slippage', 'funding']);
  // Paper canonical demands eight components; the backtest model must not claim the four it cannot reproduce.
  for (const unmodeled of ['spread', 'latency', 'liquidityImpact', 'partialFillImpact']) {
    assert.equal((policy.modeledCostComponents as readonly string[]).includes(unmodeled), false);
  }
});
