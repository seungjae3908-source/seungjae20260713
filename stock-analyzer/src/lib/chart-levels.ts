/**
 * 차트 가격 참고선 — 지지/저항/참고 목표.
 *
 * AI차트 전체 화면과 사무실 탭 요약이 같은 규칙을 쓰도록 한 곳에 둔다.
 * 완료봉만 사용하고, 계산할 이력이 없으면 최근 종가와 ATR 기반 참고값으로 대체한다.
 */
import type { NormalizedChartCandle } from './chart-candle-normalizer.ts';
import type { ChartIndicatorResult } from './chart-indicator-engine.ts';

export type PriceLevels = {
  support: number;
  support2: number;
  resistance: number;
  resistance2: number;
  targetReference: number;
  invalidationReference: number;
};

export function computePriceLevels(
  candles: NormalizedChartCandle[],
  indicators: ChartIndicatorResult,
): PriceLevels | null {
  const latest = candles.at(-1);
  if (!latest) return null;
  const history = candles.filter((row) => row.isClosed).slice(-100, -1);
  const fallback = Math.max(indicators.latest?.atr14 ?? 0, latest.close * 0.008);
  const lows = history.map((row) => row.low).filter((price) => price < latest.close).sort((a, b) => b - a);
  const highs = history.map((row) => row.high).filter((price) => price > latest.close).sort((a, b) => a - b);
  const support = lows[0] ?? latest.close - fallback;
  const support2 = lows.find((price) => price < support * 0.995) ?? support - fallback;
  const resistance = highs[0] ?? latest.close + fallback;
  const resistance2 = highs.find((price) => price > resistance * 1.005) ?? resistance + fallback;
  const risk = Math.max(latest.close - support, fallback);
  return {
    support,
    support2,
    resistance,
    resistance2,
    // The second resistance level is the target reference. It used to be
    // forced to max(resistance2, close + risk*1.8), which made every stock's
    // displayed risk/reward exactly 1.80:1 regardless of its actual chart.
    targetReference: resistance2,
    invalidationReference: Math.max(Number.EPSILON, Math.min(support, latest.close - risk)),
  };
}
