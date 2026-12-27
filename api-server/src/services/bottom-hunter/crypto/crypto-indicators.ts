/**
 * Bottom Hunter CRYPTO ULTIMATE — 지표(순수 계산).
 *
 * - 모든 지표는 확정봉 배열에만 적용한다(호출자가 closedCandles 로 자른 봉을 넘긴다).
 * - VWAP 은 실제 거래대금/거래량 비율(ΣquoteVolume / Σvolume)로 계산한다.
 * - CVD 는 실제 taker 체결 방향 데이터(flow bars)에서만 계산한다. 없으면 null(UNKNOWN)이며 0 이 아니다.
 * - 3값 논리(T/F/U): 데이터가 없으면 반드시 U.
 */
import type { Tri } from './crypto-config';
import type { CryptoCandle, CryptoFlowBar, CryptoOrderbookSnapshot } from './crypto-data';

export function triAnd(...values: Tri[]): Tri {
  if (values.some((v) => v === 'F')) return 'F';
  if (values.some((v) => v === 'U')) return 'U';
  return 'T';
}

export function sma(values: readonly number[], period: number): (number | null)[] {
  const out: (number | null)[] = [];
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    out.push(i >= period - 1 ? sum / period : null);
  }
  return out;
}

export function ema(values: readonly number[], period: number): (number | null)[] {
  const out: (number | null)[] = [];
  const k = 2 / (period + 1);
  let prev: number | null = null;
  for (let i = 0; i < values.length; i += 1) {
    if (i < period - 1) {
      out.push(null);
      continue;
    }
    if (prev === null) {
      let seed = 0;
      for (let j = i - period + 1; j <= i; j += 1) seed += values[j];
      prev = seed / period;
    } else {
      prev = values[i] * k + prev * (1 - k);
    }
    out.push(prev);
  }
  return out;
}

export function atrValues(rows: readonly CryptoCandle[], period: number): (number | null)[] {
  const trs: number[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (i === 0) {
      trs.push(row.high - row.low);
    } else {
      const prevClose = rows[i - 1].close;
      trs.push(Math.max(row.high - row.low, Math.abs(row.high - prevClose), Math.abs(row.low - prevClose)));
    }
  }
  return sma(trs, period);
}

/** Wilder RSI(period). 데이터가 부족한 구간은 null 을 반환한다(0 대체 금지). */
export function rsiValues(closes: readonly number[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(closes.length).fill(null);
  if (closes.length <= period || period <= 0) return out;
  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i += 1) {
    const delta = closes[i] - closes[i - 1];
    if (delta >= 0) gainSum += delta; else lossSum -= delta;
  }
  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;
  const value = () => (avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss));
  out[period] = value();
  for (let i = period + 1; i < closes.length; i += 1) {
    const delta = closes[i] - closes[i - 1];
    const gain = delta >= 0 ? delta : 0;
    const loss = delta < 0 ? -delta : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    out[i] = value();
  }
  return out;
}

export function lastFinite(values: readonly (number | null)[]): number | null {
  for (let i = values.length - 1; i >= 0; i -= 1) {
    const v = values[i];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return null;
}

export function lastNumber(values: readonly (number | null)[], offsetFromEnd = 0): number | null {
  const index = values.length - 1 - offsetFromEnd;
  if (index < 0) return null;
  const v = values[index];
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** 실제 체결대금 기반 VWAP(rolling window): ΣquoteVolume / Σvolume. */
export function rollingVwap(rows: readonly CryptoCandle[], window: number): (number | null)[] {
  const out: (number | null)[] = [];
  for (let i = 0; i < rows.length; i += 1) {
    if (i < window - 1) {
      out.push(null);
      continue;
    }
    let quote = 0;
    let volume = 0;
    for (let j = i - window + 1; j <= i; j += 1) {
      quote += rows[j].quoteVolume;
      volume += rows[j].volume;
    }
    out.push(volume > 0 ? quote / volume : null);
  }
  return out;
}

export interface CvdSeries {
  barTimes: number[];
  cvd: number[];
  delta: number[];
  bars: CryptoFlowBar[];
}

/**
 * 실제 taker buy/sell 체결량에서 CVD 를 계산한다.
 * 완전 커버리지(FULL) 봉만 사용하며, 연속되지 않은 구간이 있으면 그 이전 구간을 잘라낸다.
 */
export function computeCvdSeries(fullBars: readonly CryptoFlowBar[]): CvdSeries | null {
  if (fullBars.length < 2) return null;
  const bucketMs = fullBars.length > 1 ? fullBars[1].barTime - fullBars[0].barTime : 0;
  let start = 0;
  for (let i = fullBars.length - 1; i > 0; i -= 1) {
    if (bucketMs > 0 && fullBars[i].barTime - fullBars[i - 1].barTime !== bucketMs) {
      start = i;
      break;
    }
  }
  const contiguous = fullBars.slice(start);
  if (contiguous.length < 2) return null;
  const barTimes: number[] = [];
  const delta: number[] = [];
  const cvd: number[] = [];
  let running = 0;
  for (const bar of contiguous) {
    const d = bar.buyVolume - bar.sellVolume;
    running += d;
    barTimes.push(bar.barTime);
    delta.push(d);
    cvd.push(running);
  }
  return { barTimes, cvd, delta, bars: contiguous };
}

/**
 * CVD 상승 전환: 직전 구간 하락/보합 이후 마지막 봉에서 상승 전환.
 * 조건: delta[-1] > 0, cvd[-1] > cvd[-2], cvd[-2] <= cvd[-4].
 */
export function cvdTurnedUp(series: CvdSeries | null): Tri {
  if (!series || series.cvd.length < 5) return 'U';
  const n = series.cvd.length;
  const turned = series.delta[n - 1] > 0
    && series.cvd[n - 1] > series.cvd[n - 2]
    && series.cvd[n - 2] <= series.cvd[n - 4];
  return turned ? 'T' : 'F';
}

/** 현재가가 VWAP 위/아래인지(값 없으면 U). */
export function vwapPosition(close: number, vwap: number | null): Tri {
  if (vwap === null || !Number.isFinite(vwap)) return 'U';
  if (close > vwap) return 'T';
  if (close < vwap) return 'F';
  return 'U';
}

/** 스윙(피벗) 고점/저점 인덱스: 좌우 left/right 봉보다 엄격히 높거나 낮은 지점. */
export function swingPoints(rows: readonly CryptoCandle[], left: number, right: number): { highs: number[]; lows: number[] } {
  const highs: number[] = [];
  const lows: number[] = [];
  for (let i = left; i < rows.length - right; i += 1) {
    let isHigh = true;
    let isLow = true;
    for (let j = i - left; j <= i + right; j += 1) {
      if (j === i) continue;
      if (rows[j].high >= rows[i].high) isHigh = false;
      if (rows[j].low <= rows[i].low) isLow = false;
    }
    if (isHigh) highs.push(i);
    if (isLow) lows.push(i);
  }
  return { highs, lows };
}

export interface StructureState {
  higherHigh: boolean | null;
  higherLow: boolean | null;
  lastSwingHigh: number | null;
  prevSwingHigh: number | null;
  lastSwingLow: number | null;
  prevSwingLow: number | null;
}

/** 마지막 두 스윙 고점/저점 비교로 구조(고점 상승·저점 상승) 판정. 스윙이 부족하면 null(U). */
export function structureState(rows: readonly CryptoCandle[], left = 2, right = 2): StructureState {
  const { highs, lows } = swingPoints(rows, left, right);
  const lastHighIdx = highs.length >= 1 ? highs[highs.length - 1] : null;
  const prevHighIdx = highs.length >= 2 ? highs[highs.length - 2] : null;
  const lastLowIdx = lows.length >= 1 ? lows[lows.length - 1] : null;
  const prevLowIdx = lows.length >= 2 ? lows[lows.length - 2] : null;
  const lastSwingHigh = lastHighIdx === null ? null : rows[lastHighIdx].high;
  const prevSwingHigh = prevHighIdx === null ? null : rows[prevHighIdx].high;
  const lastSwingLow = lastLowIdx === null ? null : rows[lastLowIdx].low;
  const prevSwingLow = prevLowIdx === null ? null : rows[prevLowIdx].low;
  return {
    higherHigh: lastSwingHigh !== null && prevSwingHigh !== null ? lastSwingHigh > prevSwingHigh : null,
    higherLow: lastSwingLow !== null && prevSwingLow !== null ? lastSwingLow > prevSwingLow : null,
    lastSwingHigh, prevSwingHigh, lastSwingLow, prevSwingLow,
  };
}

export interface SlippageEstimate {
  spreadBps: number | null;
  estBuySlippageBps: number | null;
  estSellSlippageBps: number | null;
  estBuyFillRatio: number | null;
  estSellFillRatio: number | null;
  bidDepthQuote: number;
  askDepthQuote: number;
}

export interface OrderbookLevel { price: number; size: number }

/** 호가 레벨을 순회하며 기준 주문 크기(quote)의 평균 체결가·체결 비율·슬리피지(bps)를 추정한다. */
export function estimateOrderbook(
  bids: readonly OrderbookLevel[], asks: readonly OrderbookLevel[], orderSizeQuote: number,
): SlippageEstimate {
  const bestBid = bids[0]?.price ?? null;
  const bestAsk = asks[0]?.price ?? null;
  const mid = bestBid !== null && bestAsk !== null ? (bestBid + bestAsk) / 2 : null;
  const spreadBps = bestBid !== null && bestAsk !== null && bestBid > 0
    ? ((bestAsk - bestBid) / bestBid) * 10_000 : null;
  const walk = (levels: readonly OrderbookLevel[], reference: number | null, side: 'buy' | 'sell') => {
    if (reference === null || !(orderSizeQuote > 0)) return { slippageBps: null, fillRatio: null };
    let remaining = orderSizeQuote;
    let filledQuote = 0;
    let filledBase = 0;
    for (const level of levels) {
      if (remaining <= 0 || !(level.price > 0) || !(level.size > 0)) break;
      const levelQuote = level.price * level.size;
      const takeQuote = Math.min(remaining, levelQuote);
      filledQuote += takeQuote;
      filledBase += takeQuote / level.price;
      remaining -= takeQuote;
    }
    if (filledBase <= 0) return { slippageBps: null, fillRatio: 0 };
    const avgPrice = filledQuote / filledBase;
    const slippageBps = side === 'buy'
      ? ((avgPrice - reference) / reference) * 10_000
      : ((reference - avgPrice) / reference) * 10_000;
    return { slippageBps: Math.max(0, slippageBps), fillRatio: Math.min(1, filledQuote / orderSizeQuote) };
  };
  const buy = walk(asks, bestAsk, 'buy');
  const sell = walk(bids, bestBid, 'sell');
  return {
    spreadBps,
    estBuySlippageBps: buy.slippageBps,
    estSellSlippageBps: sell.slippageBps,
    estBuyFillRatio: buy.fillRatio,
    estSellFillRatio: sell.fillRatio,
    bidDepthQuote: bids.reduce((sum, l) => sum + l.price * l.size, 0),
    askDepthQuote: asks.reduce((sum, l) => sum + l.price * l.size, 0),
  };
}

export function snapshotAgeSec(snapshot: CryptoOrderbookSnapshot | null | undefined, nowMs: number): number | null {
  if (!snapshot || !Number.isFinite(snapshot.at)) return null;
  return Math.max(0, Math.floor((nowMs - snapshot.at) / 1000));
}

/** 일별 거래대금(quote)에서 안정성 지표(평균·변동계수·0 거래일)를 계산한다. */
export function turnoverStability(dailyQuoteVolumes: readonly number[]): { avg: number | null; cv: number | null; zeroDays: number } {
  if (!dailyQuoteVolumes.length) return { avg: null, cv: null, zeroDays: 0 };
  const zeroDays = dailyQuoteVolumes.filter((v) => !(v > 0)).length;
  const avg = dailyQuoteVolumes.reduce((s, v) => s + v, 0) / dailyQuoteVolumes.length;
  if (!(avg > 0)) return { avg, cv: null, zeroDays };
  const variance = dailyQuoteVolumes.reduce((s, v) => s + (v - avg) ** 2, 0) / dailyQuoteVolumes.length;
  return { avg, cv: Math.sqrt(variance) / avg, zeroDays };
}

/** 지정 구간 거래대금 합계 / 평균 */
export function averageQuoteVolume(rows: readonly CryptoCandle[], fromIndex: number, toIndexExclusive: number): number | null {
  const start = Math.max(0, fromIndex);
  const end = Math.min(rows.length, toIndexExclusive);
  if (end - start <= 0) return null;
  let sum = 0;
  for (let i = start; i < end; i += 1) sum += rows[i].quoteVolume;
  return sum / (end - start);
}
