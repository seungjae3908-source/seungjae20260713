/**
 * 지지선·저항선 자동 계산 — 실제 캔들의 스윙 고점/저점(피벗)만 사용한다.
 *
 * 원칙:
 * - 계산되지 않은 가상의 가격선을 만들지 않는다. 피벗이 없으면 빈 배열이다.
 * - 여러 번 겹친 가격대는 하나의 레벨로 묶고, 묶인 개수(touches)를 함께 돌려준다.
 * - 현재가 위쪽 레벨은 저항, 아래쪽 레벨은 지지로 나눈다.
 * - 캔들이 갱신될 때마다 다시 계산하면 선도 자동으로 갱신된다(수동 고정값 없음).
 */
import type { NormalizedChartCandle } from './chart-candle-normalizer.ts';

export type SupportResistanceKind = 'support' | 'resistance';

export type SupportResistanceLevel = {
  price: number;
  /** 이 가격대를 만든 스윙 피벗 개수(터치 횟수). */
  touches: number;
  kind: SupportResistanceKind;
};

export type SupportResistanceResult = {
  supports: SupportResistanceLevel[];
  resistances: SupportResistanceLevel[];
  tolerance: number | null;
};

export type SupportResistanceOptions = {
  /** 피벗 판정 시 좌우로 볼 캔들 수. 미지정이면 캔들 수에 따라 2~4. */
  pivotWidth?: number;
  /** 지지/저항 각각 최대 개수(기본 3). */
  maxLevels?: number;
};

function trueRangeSum(candles: readonly NormalizedChartCandle[], window = 14): number | null {
  if (candles.length < 2) return null;
  const start = Math.max(1, candles.length - window);
  let sum = 0;
  for (let i = start; i < candles.length; i += 1) {
    const current = candles[i];
    const previous = candles[i - 1];
    sum += Math.max(
      current.high - current.low,
      Math.abs(current.high - previous.close),
      Math.abs(current.low - previous.close),
    );
  }
  return start < candles.length ? sum / (candles.length - start) : null;
}

function defaultPivotWidth(count: number): number {
  if (count >= 300) return 4;
  if (count >= 80) return 3;
  return 2;
}

type Pivot = { price: number };

function collectPivots(candles: readonly NormalizedChartCandle[], width: number): Pivot[] {
  const pivots: Pivot[] = [];
  for (let i = width; i < candles.length - width; i += 1) {
    const high = candles[i].high;
    const low = candles[i].low;
    let isHigh = true;
    let isLow = true;
    for (let j = i - width; j <= i + width; j += 1) {
      if (j === i) continue;
      if (candles[j].high > high) isHigh = false;
      if (candles[j].low < low) isLow = false;
      if (!isHigh && !isLow) break;
    }
    if (isHigh) pivots.push({ price: high });
    if (isLow) pivots.push({ price: low });
  }
  return pivots;
}

function clusterPivots(pivots: Pivot[], tolerance: number): Array<{ price: number; touches: number }> {
  const sorted = pivots.map((pivot) => pivot.price).sort((a, b) => a - b);
  const clusters: Array<{ sum: number; count: number }> = [];
  for (const price of sorted) {
    const last = clusters.at(-1);
    if (last && Math.abs(price - last.sum / last.count) <= tolerance) {
      last.sum += price;
      last.count += 1;
    } else {
      clusters.push({ sum: price, count: 1 });
    }
  }
  return clusters.map((cluster) => ({
    price: cluster.sum / cluster.count,
    touches: cluster.count,
  }));
}

export function computeSupportResistance(
  candles: readonly NormalizedChartCandle[],
  options: SupportResistanceOptions = {},
): SupportResistanceResult {
  const empty: SupportResistanceResult = { supports: [], resistances: [], tolerance: null };
  if (!Array.isArray(candles) || candles.length < 10) return empty;

  const width = Math.max(1, options.pivotWidth ?? defaultPivotWidth(candles.length));
  const maxLevels = Math.max(1, options.maxLevels ?? 3);
  const candlesWithFinite = candles.filter((candle) => (
    Number.isFinite(candle.high) && Number.isFinite(candle.low) && Number.isFinite(candle.close)
  ));
  const last = candlesWithFinite.at(-1);
  if (!last || !Number.isFinite(last.close) || last.close <= 0) return empty;
  const currentPrice = last.close;

  const atr = trueRangeSum(candlesWithFinite);
  // 가격대 묶음 허용폭: 가격의 0.2% 와 ATR의 35% 중 큰 값(변동성이 큰 코인도 뭉쳐지지 않게).
  const tolerance = Math.max(currentPrice * 0.002, (atr ?? 0) * 0.35);
  if (!Number.isFinite(tolerance) || tolerance <= 0) return empty;

  const pivots = collectPivots(candlesWithFinite, width);
  if (pivots.length === 0) return { ...empty, tolerance };

  const clustered = clusterPivots(pivots, tolerance);
  const above = clustered.filter((level) => level.price > currentPrice).sort((a, b) => a.price - b.price);
  const below = clustered.filter((level) => level.price < currentPrice).sort((a, b) => b.price - a.price);

  const pick = (levels: Array<{ price: number; touches: number }>): Array<{ price: number; touches: number }> => {
    // 여러 번 터치된 레벨을 우선하되, 가까운 순으로 최대 maxLevels 개를 채운다.
    const multiTouch = levels.filter((level) => level.touches >= 2);
    const chosen = multiTouch.slice(0, maxLevels);
    for (const level of levels) {
      if (chosen.length >= maxLevels) break;
      if (!chosen.includes(level)) chosen.push(level);
    }
    return chosen.sort((a, b) => Math.abs(a.price - currentPrice) - Math.abs(b.price - currentPrice));
  };

  return {
    supports: pick(below).map((level) => ({ ...level, kind: 'support' as const })),
    resistances: pick(above).map((level) => ({ ...level, kind: 'resistance' as const })),
    tolerance,
  };
}
