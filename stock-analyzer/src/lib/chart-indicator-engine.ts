import type { NormalizedChartCandle } from './chart-candle-normalizer.ts';

export type ChartIndicatorValue = number | null;

export type ChartBollingerValue = {
  upper: number;
  middle: number;
  lower: number;
} | null;

export type ChartIndicatorSnapshot = {
  time: number;
  sma5: ChartIndicatorValue;
  sma20: ChartIndicatorValue;
  sma60: ChartIndicatorValue;
  sma120: ChartIndicatorValue;
  ema12: ChartIndicatorValue;
  ema26: ChartIndicatorValue;
  rsi14: ChartIndicatorValue;
  macd: ChartIndicatorValue;
  macdSignal: ChartIndicatorValue;
  macdHistogram: ChartIndicatorValue;
  atr14: ChartIndicatorValue;
  bollinger20: ChartBollingerValue;
  vwap: ChartIndicatorValue;
  volumeRatio20: ChartIndicatorValue;
  /** 누적 거래량 추세(OBV). 첫 봉 0에서 시작해 종가 방향대로 거래량을 더하거나 뺀다. */
  obv: ChartIndicatorValue;
};

export type ChartIndicatorPoint = ChartIndicatorSnapshot;

export type ChartIndicatorResult = {
  points: ChartIndicatorPoint[];
  latest: ChartIndicatorSnapshot | null;
};

class RollingWindow {
  private readonly values: number[] = [];
  private sum = 0;
  private sumSquares = 0;

  private readonly period: number;

  constructor(period: number) {
    this.period = period;
  }

  push(value: number): void {
    this.values.push(value);
    this.sum += value;
    this.sumSquares += value * value;
    if (this.values.length > this.period) {
      const removed = this.values.shift()!;
      this.sum -= removed;
      this.sumSquares -= removed * removed;
    }
  }

  get length(): number {
    return this.values.length;
  }

  mean(requireFullPeriod = true): number | null {
    if (!this.values.length || (requireFullPeriod && this.values.length < this.period)) return null;
    return this.sum / this.values.length;
  }

  standardDeviation(): number | null {
    if (this.values.length < this.period) return null;
    const mean = this.sum / this.values.length;
    const variance = Math.max(0, this.sumSquares / this.values.length - mean * mean);
    return Math.sqrt(variance);
  }
}

class EmaAccumulator {
  private readonly seed: number[] = [];
  private current: number | null = null;
  private readonly period: number;
  private readonly multiplier: number;

  constructor(period: number) {
    this.period = period;
    this.multiplier = 2 / (period + 1);
  }

  push(value: number): number | null {
    if (this.current != null) {
      this.current = (value - this.current) * this.multiplier + this.current;
      return this.current;
    }
    this.seed.push(value);
    if (this.seed.length < this.period) return null;
    this.current = this.seed.reduce((sum, item) => sum + item, 0) / this.period;
    return this.current;
  }
}

class RsiAccumulator {
  private previousClose: number | null = null;
  private readonly period: number;
  private seededChanges = 0;
  private gainSum = 0;
  private lossSum = 0;
  private averageGain: number | null = null;
  private averageLoss: number | null = null;

  constructor(period: number) {
    this.period = period;
  }

  /**
   * Wilder RSI (same smoothing as RMA in TradingView): the first `period`
   * changes seed the average, then each new change is smoothed with
   * (previous * (period - 1) + current) / period. A plain SMA of gains/losses
   * drifts from the standard RSI and turns a price series that never moved
   * into RSI 100 (avgLoss === 0 while avgGain is also 0). Flat input is
   * neutral (50), not overbought.
   */
  push(close: number): number | null {
    if (this.previousClose == null) {
      this.previousClose = close;
      return null;
    }
    const change = close - this.previousClose;
    this.previousClose = close;
    const gain = Math.max(change, 0);
    const loss = Math.max(-change, 0);

    if (this.averageGain == null || this.averageLoss == null) {
      this.seededChanges += 1;
      this.gainSum += gain;
      this.lossSum += loss;
      if (this.seededChanges < this.period) return null;
      this.averageGain = this.gainSum / this.period;
      this.averageLoss = this.lossSum / this.period;
    } else {
      this.averageGain = (this.averageGain * (this.period - 1) + gain) / this.period;
      this.averageLoss = (this.averageLoss * (this.period - 1) + loss) / this.period;
    }

    if (this.averageGain === 0 && this.averageLoss === 0) return 50;
    if (this.averageLoss === 0) return 100;
    if (this.averageGain === 0) return 0;
    return 100 - 100 / (1 + this.averageGain / this.averageLoss);
  }
}

/** Single-series Wilder RSI for lightweight callers that only have closes. */
export function wilderRsi(closes: ReadonlyArray<number>, period = 14): number | null {
  const accumulator = new RsiAccumulator(period);
  let value: number | null = null;
  for (const close of closes) {
    const next = accumulator.push(close);
    if (next != null) value = next;
  }
  return value;
}

export type ChartVwapMode = 'session' | 'rolling20';

type VwapInput = Pick<NormalizedChartCandle, 'time' | 'high' | 'low' | 'close' | 'volume'>;

/**
 * VWAP anchor rule. Daily+ bars cannot reset every UTC day (that would equal a
 * single typical price), so they use a rolling 20-bar VWAP. Intraday bars reset
 * at the UTC calendar day, which is the same boundary as the 09:00 KST Korean
 * open (00:00Z) and keeps a US regular session (09:30-16:00 ET) inside one day.
 * Previously VWAP accumulated over the entire loaded history (10 years of daily
 * bars), so it stopped describing traded value and just tracked long-run drift.
 */
export function chartVwapMode(candles: ReadonlyArray<{ time: number }>): ChartVwapMode {
  if (candles.length < 2) return 'session';
  const gaps: number[] = [];
  for (let index = 1; index < candles.length; index += 1) {
    const gap = candles[index].time - candles[index - 1].time;
    if (gap > 0) gaps.push(gap);
  }
  if (!gaps.length) return 'session';
  gaps.sort((left, right) => left - right);
  const medianGap = gaps[Math.floor(gaps.length / 2)];
  return medianGap >= 20 * 60 * 60 ? 'rolling20' : 'session';
}

class VwapAccumulator {
  private readonly mode: ChartVwapMode;
  private sessionDay: number | null = null;
  private sessionTypicalVolume = 0;
  private sessionVolume = 0;
  private readonly recentTypicalVolumes: number[] = [];
  private readonly recentVolumes: number[] = [];

  constructor(mode: ChartVwapMode) {
    this.mode = mode;
  }

  push(candle: VwapInput): number | null {
    const typical = (candle.high + candle.low + candle.close) / 3;
    const volume = Number.isFinite(candle.volume) && candle.volume > 0 ? candle.volume : 0;
    if (this.mode === 'session') {
      const day = Math.floor(candle.time / 86_400);
      if (this.sessionDay !== day) {
        this.sessionDay = day;
        this.sessionTypicalVolume = 0;
        this.sessionVolume = 0;
      }
      this.sessionTypicalVolume += typical * volume;
      this.sessionVolume += volume;
      if (this.sessionVolume <= 0) return null;
      return this.sessionTypicalVolume / this.sessionVolume;
    }

    this.recentTypicalVolumes.push(typical * volume);
    this.recentVolumes.push(volume);
    if (this.recentTypicalVolumes.length > 20) {
      this.recentTypicalVolumes.shift();
      this.recentVolumes.shift();
    }
    if (this.recentTypicalVolumes.length < 20) return null;
    const totalVolume = this.recentVolumes.reduce((sum, item) => sum + item, 0);
    if (totalVolume <= 0) return null;
    return this.recentTypicalVolumes.reduce((sum, item) => sum + item, 0) / totalVolume;
  }
}

export function computeVwapSeries(candles: ReadonlyArray<VwapInput>): ChartIndicatorValue[] {
  const accumulator = new VwapAccumulator(chartVwapMode(candles));
  return candles.map((candle) => accumulator.push(candle));
}

class AtrAccumulator {
  private previousClose: number | null = null;
  private readonly period: number;
  private seededRanges = 0;
  private rangeSum = 0;
  private current: number | null = null;

  constructor(period: number) {
    this.period = period;
  }

  /**
   * Wilder ATR: 14 true ranges are required before a value exists, then the
   * average is smoothed with (previous * (period - 1) + current) / period.
   * A partial average over 1-13 ranges was previously returned as "ATR14".
   */
  push(candle: NormalizedChartCandle): number | null {
    if (this.previousClose == null) {
      this.previousClose = candle.close;
      return null;
    }
    const trueRange = Math.max(
      candle.high - candle.low,
      Math.abs(candle.high - this.previousClose),
      Math.abs(candle.low - this.previousClose),
    );
    this.previousClose = candle.close;
    if (this.current == null) {
      this.seededRanges += 1;
      this.rangeSum += trueRange;
      if (this.seededRanges < this.period) return null;
      this.current = this.rangeSum / this.period;
      return this.current;
    }
    this.current = (this.current * (this.period - 1) + trueRange) / this.period;
    return this.current;
  }
}

function safeDivide(numerator: number, denominator: number | null): number | null {
  if (denominator == null || !Number.isFinite(denominator) || denominator <= 0) return null;
  const value = numerator / denominator;
  return Number.isFinite(value) ? value : null;
}

export function computeChartIndicators(candles: NormalizedChartCandle[]): ChartIndicatorResult {
  const sma5 = new RollingWindow(5);
  const sma20 = new RollingWindow(20);
  const sma60 = new RollingWindow(60);
  const sma120 = new RollingWindow(120);
  const bollinger20 = new RollingWindow(20);
  const previousVolumes20 = new RollingWindow(20);
  const ema12 = new EmaAccumulator(12);
  const ema26 = new EmaAccumulator(26);
  const macdSignal = new EmaAccumulator(9);
  const rsi14 = new RsiAccumulator(14);
  const atr14 = new AtrAccumulator(14);
  const vwapAccumulator = new VwapAccumulator(chartVwapMode(candles));
  const points: ChartIndicatorPoint[] = [];
  // OBV(On-Balance Volume): 전일 종가 대비 오르면 +거래량, 내리면 -거래량.
  let obvValue = 0;
  let previousClose: number | null = null;

  for (const candle of candles) {
    const averagePreviousVolume = previousVolumes20.mean(false);
    const volumeRatio20 = safeDivide(candle.volume, averagePreviousVolume);

    sma5.push(candle.close);
    sma20.push(candle.close);
    sma60.push(candle.close);
    sma120.push(candle.close);
    bollinger20.push(candle.close);

    const ema12Value = ema12.push(candle.close);
    const ema26Value = ema26.push(candle.close);
    const macd = ema12Value != null && ema26Value != null ? ema12Value - ema26Value : null;
    const signal = macd == null ? null : macdSignal.push(macd);
    const histogram = macd != null && signal != null ? macd - signal : null;

    const vwap = vwapAccumulator.push(candle);

    if (previousClose != null) {
      if (candle.close > previousClose) obvValue += candle.volume;
      else if (candle.close < previousClose) obvValue -= candle.volume;
    }
    previousClose = candle.close;

    const middle = bollinger20.mean();
    const deviation = bollinger20.standardDeviation();
    const band = middle != null && deviation != null
      ? { upper: middle + deviation * 2, middle, lower: middle - deviation * 2 }
      : null;

    points.push({
      time: candle.time,
      sma5: sma5.mean(),
      sma20: sma20.mean(),
      sma60: sma60.mean(),
      sma120: sma120.mean(),
      ema12: ema12Value,
      ema26: ema26Value,
      rsi14: rsi14.push(candle.close),
      macd,
      macdSignal: signal,
      macdHistogram: histogram,
      atr14: atr14.push(candle),
      bollinger20: band,
      vwap,
      volumeRatio20,
      obv: obvValue,
    });

    previousVolumes20.push(candle.volume);
  }

  return { points, latest: points.at(-1) ?? null };
}

export function indicatorSeries(
  result: ChartIndicatorResult,
  key: Exclude<keyof ChartIndicatorSnapshot, 'time' | 'bollinger20'>,
): Array<{ time: number; value: number }> {
  return result.points.flatMap((point) => {
    const value = point[key];
    return typeof value === 'number' && Number.isFinite(value) ? [{ time: point.time, value }] : [];
  });
}

export function bollingerSeries(result: ChartIndicatorResult): {
  upper: Array<{ time: number; value: number }>;
  middle: Array<{ time: number; value: number }>;
  lower: Array<{ time: number; value: number }>;
} {
  const upper: Array<{ time: number; value: number }> = [];
  const middle: Array<{ time: number; value: number }> = [];
  const lower: Array<{ time: number; value: number }> = [];
  for (const point of result.points) {
    if (!point.bollinger20) continue;
    upper.push({ time: point.time, value: point.bollinger20.upper });
    middle.push({ time: point.time, value: point.bollinger20.middle });
    lower.push({ time: point.time, value: point.bollinger20.lower });
  }
  return { upper, middle, lower };
}
