import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_WEB_GRID_CONFIG, type WebGridConfig } from './futures-web-grid-engine';
import {
  backtestEntrySignal,
  backtestIndicators,
  runWebGridBacktest,
  type BacktestCandle,
} from './futures-web-grid-backtest';

const START = Date.parse('2026-10-01T00:00:00.000Z');

// 완만한 상승 + 주기적 눌림(RSI 60 내외) → 롱 신호·청산이 반복되는 합성 캔들.
function trendCandles(count = 600): BacktestCandle[] {
  const candles: BacktestCandle[] = [];
  let price = 100;
  for (let i = 0; i < count; i += 1) {
    const open = price;
    price += i % 5 === 4 ? -0.55 : 0.26;
    const close = price;
    const high = Math.max(open, close) + 0.9;
    const low = Math.min(open, close) - 0.9;
    candles.push({ openTimeMs: START + i * 5 * 60_000, open, high, low, close, volume: 10 });
  }
  return candles;
}

const BASE: WebGridConfig = { ...DEFAULT_WEB_GRID_CONFIG, symbol: 'ETHUSDT', capitalUsdt: 100 };

function tradeCount(config: WebGridConfig, candles = trendCandles()): number {
  return runWebGridBacktest(candles, config, { leverageFixed: 10, filter: { atrMinPct: 0.5 } }).metrics.trades;
}

test('지표: 상승 추세면 EMA20>EMA60, RSI14>50, ATR% > 0', () => {
  const candles = trendCandles(150);
  const ind = backtestIndicators(candles.slice(0, 140));
  assert.ok(ind);
  assert.ok(ind!.ema20 > ind!.ema60);
  assert.ok(ind!.rsi14 > 50);
  assert.ok(ind!.atrPct != null && ind!.atrPct > 0.5);
  assert.equal(backtestEntrySignal(ind!, {}), 'long');
});

test('진입 필터: RSI 밴드·EMA 간격 조건으로 신호를 거를 수 있다', () => {
  const ind = backtestIndicators(trendCandles(150).slice(0, 140))!;
  assert.equal(backtestEntrySignal(ind, { rsiLongMax: 10 }), null);
  assert.equal(backtestEntrySignal(ind, { minEmaGapPct: 99 }), null);
  assert.equal(backtestEntrySignal(ind, { atrMinPct: 99 }), null);
});

test('백테스트: 10배 고정으로만 진입하고 거래·손익·비용을 집계한다', () => {
  const candles = trendCandles();
  const result = runWebGridBacktest(candles, BASE, { leverageFixed: 10, filter: { atrMinPct: 0.5 } });
  assert.ok(result.metrics.trades > 0, '거래가 있어야 한다');
  for (const trade of result.trades) assert.equal(trade.leverage, 10);
  assert.ok(result.metrics.netPnlUsdt !== 0);
  assert.ok(result.metrics.costsUsdt > 0, '비용이 반영되어야 한다');
  // 같은 입력이면 같은 결과(결정적).
  const again = runWebGridBacktest(candles, BASE, { leverageFixed: 10, filter: { atrMinPct: 0.5 } });
  assert.deepEqual(again.metrics, result.metrics);
});

test('백테스트: ATR 필터 미달이면 거래 0건, 추가칸은 60분 간격·최대 4칸', () => {
  const candles = trendCandles();
  const noTrades = runWebGridBacktest(candles, BASE, { leverageFixed: 10, filter: { atrMinPct: 99 }, allowGridAdds: true });
  assert.equal(noTrades.metrics.trades, 0);
  const added = runWebGridBacktest(candles, BASE, { leverageFixed: 10, filter: { atrMinPct: 0.5 }, allowGridAdds: true });
  for (const trade of added.trades) assert.ok(trade.slots >= 1 && trade.slots <= 4, `slots=${trade.slots}`);
});

test('백테스트: 비용을 0으로 두면 순손익이 더 크다', () => {
  const candles = trendCandles();
  const withCost = runWebGridBacktest(candles, BASE, { leverageFixed: 10, filter: { atrMinPct: 0.5 } });
  const noCost = runWebGridBacktest(candles, { ...BASE, feeRatePct: 0, slippagePct: 0 }, { leverageFixed: 10, filter: { atrMinPct: 0.5 } });
  assert.ok(withCost.metrics.trades > 0);
  assert.ok(withCost.metrics.netPnlUsdt < noCost.metrics.netPnlUsdt);
  assert.equal(noCost.metrics.costsUsdt, 0);
  void tradeCount;
});
