import test from 'node:test';
import assert from 'node:assert/strict';
import type { NormalizedChartCandle } from './chart-candle-normalizer.ts';
import {
  bollingerSeries,
  computeChartIndicators,
  computeVwapSeries,
  indicatorSeries,
} from './chart-indicator-engine.ts';

function candles(count = 140): NormalizedChartCandle[] {
  return Array.from({ length: count }, (_, index) => {
    const base = 100 + index * 0.35 + Math.sin(index / 4) * 3;
    const open = base - Math.cos(index / 3) * 0.7;
    const close = base + Math.sin(index / 5) * 0.8;
    return {
      time: 1_700_000_000 + index * 300,
      sourceTime: String(1_700_000_000 + index * 300),
      open,
      high: Math.max(open, close) + 1.2,
      low: Math.min(open, close) - 1.1,
      close,
      volume: 1_000 + index * 7 + (index % 5) * 100,
      isClosed: true,
      closeStateSource: 'provider' as const,
    };
  });
}

function average(values: number[]): number | null {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function sma(values: number[], period: number): number | null {
  return values.length >= period ? average(values.slice(-period)) : null;
}

function ema(values: number[], period: number): number | null {
  if (values.length < period) return null;
  let value = values.slice(0, period).reduce((sum, item) => sum + item, 0) / period;
  const multiplier = 2 / (period + 1);
  for (let index = period; index < values.length; index += 1) {
    value = (values[index] - value) * multiplier + value;
  }
  return value;
}

/** Wilder RSI reference (same smoothing rule as the engine). */
function rsi(values: number[], period = 14): number | null {
  if (values.length <= period) return null;
  const changes = values.slice(1).map((value, index) => value - values[index]);
  let averageGain = 0;
  let averageLoss = 0;
  for (let index = 0; index < period; index += 1) {
    averageGain += Math.max(changes[index], 0);
    averageLoss += Math.max(-changes[index], 0);
  }
  averageGain /= period;
  averageLoss /= period;
  for (let index = period; index < changes.length; index += 1) {
    averageGain = (averageGain * (period - 1) + Math.max(changes[index], 0)) / period;
    averageLoss = (averageLoss * (period - 1) + Math.max(-changes[index], 0)) / period;
  }
  if (averageGain === 0 && averageLoss === 0) return 50;
  if (averageLoss === 0) return 100;
  if (averageGain === 0) return 0;
  return 100 - 100 / (1 + averageGain / averageLoss);
}

/** Wilder ATR reference. */
function atr(rows: NormalizedChartCandle[], period = 14): number | null {
  if (rows.length <= period) return null;
  const ranges = rows.slice(1).map((row, index) => {
    const previous = rows[index];
    return Math.max(
      row.high - row.low,
      Math.abs(row.high - previous.close),
      Math.abs(row.low - previous.close),
    );
  });
  let value = ranges.slice(0, period).reduce((sum, item) => sum + item, 0) / period;
  for (let index = period; index < ranges.length; index += 1) {
    value = (value * (period - 1) + ranges[index]) / period;
  }
  return value;
}

function closeEnough(actual: number | null, expected: number | null, tolerance = 1e-9) {
  if (actual == null || expected == null) {
    assert.equal(actual, expected);
    return;
  }
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} != ${expected}`);
}

test('single-pass latest values match legacy-compatible reference calculations', () => {
  const rows = candles();
  const closes = rows.map((row) => row.close);
  const volumes = rows.map((row) => row.volume);
  const result = computeChartIndicators(rows);
  const latest = result.latest!;

  closeEnough(latest.sma5, sma(closes, 5));
  closeEnough(latest.sma20, sma(closes, 20));
  closeEnough(latest.sma60, sma(closes, 60));
  closeEnough(latest.sma120, sma(closes, 120));
  closeEnough(latest.ema12, ema(closes, 12));
  closeEnough(latest.ema26, ema(closes, 26));
  closeEnough(latest.rsi14, rsi(closes));
  closeEnough(latest.atr14, atr(rows));
  closeEnough(latest.volumeRatio20, rows.at(-1)!.volume / (average(volumes.slice(-21, -1)) ?? 1));
});

test('MACD signal and histogram use only MACD values available up to each candle', () => {
  const rows = candles();
  const closes = rows.map((row) => row.close);
  const macdValues: number[] = [];
  for (let length = 26; length <= closes.length; length += 1) {
    const fast = ema(closes.slice(0, length), 12);
    const slow = ema(closes.slice(0, length), 26);
    if (fast != null && slow != null) macdValues.push(fast - slow);
  }
  const expectedMacd = macdValues.at(-1)!;
  const expectedSignal = ema(macdValues, 9)!;
  const latest = computeChartIndicators(rows).latest!;
  closeEnough(latest.macd, expectedMacd);
  closeEnough(latest.macdSignal, expectedSignal);
  closeEnough(latest.macdHistogram, expectedMacd - expectedSignal);
});

test('Bollinger and VWAP series contain no NaN or Infinity', () => {
  const rows = candles();
  const result = computeChartIndicators(rows);
  const band = bollingerSeries(result);
  assert.equal(band.middle.length, rows.length - 19);
  for (const point of [...band.upper, ...band.middle, ...band.lower, ...indicatorSeries(result, 'vwap')]) {
    assert.ok(Number.isFinite(point.time));
    assert.ok(Number.isFinite(point.value));
  }
});

test('volume ratio compares the current candle only with previous candles', () => {
  const rows = candles(22);
  rows[21] = { ...rows[21], volume: 100_000 };
  const result = computeChartIndicators(rows);
  const expectedAverage = average(rows.slice(1, 21).map((row) => row.volume))!;
  closeEnough(result.latest!.volumeRatio20, 100_000 / expectedAverage);
});

test('insufficient history stays unavailable instead of inventing indicator values', () => {
  const result = computeChartIndicators(candles(4));
  assert.equal(result.latest!.sma5, null);
  assert.equal(result.latest!.sma20, null);
  assert.equal(result.latest!.ema12, null);
  assert.equal(result.latest!.rsi14, null);
  assert.equal(result.latest!.macd, null);
  assert.equal(result.latest!.bollinger20, null);
  assert.equal(result.latest!.atr14, null, 'ATR14 needs 14 true ranges, not a partial average');
  assert.ok(computeChartIndicators(candles(15)).latest!.atr14 != null);
});

test('RSI uses Wilder smoothing instead of a plain moving average', () => {
  // Real 600-bar series where SMA-RSI and Wilder-RSI diverged in the live audit.
  const rows = candles(140).map((row, index) => ({ ...row, close: 100 + index * 0.37 + Math.sin(index / 2.7) * 4 }));
  const closes = rows.map((row) => row.close);
  const latest = computeChartIndicators(rows).latest!;
  closeEnough(latest.rsi14, rsi(closes), 1e-9);
  assert.ok(latest.rsi14 != null && latest.rsi14 > 0 && latest.rsi14 < 100);
});

test('RSI of a flat price series is neutral 50, not overbought 100', () => {
  const rows = candles(40).map((row) => ({ ...row, open: 100, high: 100, low: 100, close: 100 }));
  const latest = computeChartIndicators(rows).latest!;
  assert.equal(latest.rsi14, 50);
});

test('intraday VWAP resets at the UTC day and daily VWAP uses a rolling 20-bar window', () => {
  const intraday = Array.from({ length: 6 }, (_, index) => ({
    time: Date.UTC(2026, 11, 14, 0, index * 60) / 1_000,
    open: 100 + index,
    high: 100 + index,
    low: 100 + index,
    close: 100 + index,
    volume: 10,
  })).map((row) => ({ ...row, sourceTime: String(row.time), isClosed: true, closeStateSource: 'provider' as const }));
  const nextDay = { ...intraday[0], time: Date.UTC(2026, 11, 15, 0, 0) / 1_000, close: 500, high: 500, low: 500 };
  const series = computeVwapSeries([...intraday, nextDay]);
  assert.ok(series[5] != null && series[5] < 110);
  assert.equal(series[6], 500, 'new UTC day starts a fresh VWAP');

  const daily = Array.from({ length: 25 }, (_, index) => ({
    time: Date.UTC(2026, 9, 1 + index) / 1_000,
    open: 100 + index,
    high: 100 + index,
    low: 100 + index,
    close: 100 + index,
    volume: 1,
    sourceTime: String(index),
    isClosed: true,
    closeStateSource: 'provider' as const,
  }));
  const dailySeries = computeVwapSeries(daily);
  assert.equal(dailySeries[18], null, 'rolling 20-bar VWAP needs 20 bars');
  assert.ok(Math.abs((dailySeries[24] ?? 0) - (100 + (5 + 24) / 2)) < 1e-9);
});

test('OBV accumulates volume by close direction starting from 0', () => {
  const rows = candles(30);
  const result = computeChartIndicators(rows);
  let expected = 0;
  const reference = [0];
  for (let index = 1; index < rows.length; index += 1) {
    if (rows[index].close > rows[index - 1].close) expected += rows[index].volume;
    else if (rows[index].close < rows[index - 1].close) expected -= rows[index].volume;
    reference.push(expected);
  }
  assert.equal(result.points.length, rows.length);
  result.points.forEach((point, index) => assert.equal(point.obv, reference[index]));
});
