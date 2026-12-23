/**
 * 차트 가격 참고선 — 지지/저항/참고 목표.
 *
 * AI차트 전체 화면과 사무실 탭 요약이 같은 규칙을 쓰도록 한 곳에 둔다.
 * 완료봉만 사용하고, 계산할 이력이 없으면 최근 종가와 ATR 기반 참고값으로 대체한다.
 */
import type { NormalizedChartCandle } from './chart-candle-normalizer.ts';
import type { ChartIndicatorResult } from './chart-indicator-engine.ts';
import { computeSupportResistance } from './chart-support-resistance.ts';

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
  if (!latest || !(latest.close > 0)) return null;
  const history = candles.filter((row) => row.isClosed).slice(-100, -1);
  const fallback = Math.max(indicators.latest?.atr14 ?? 0, latest.close * 0.008);
  const lows = history.map((row) => row.low).filter((price) => price < latest.close).sort((a, b) => b - a);
  const highs = history.map((row) => row.high).filter((price) => price > latest.close).sort((a, b) => a - b);
  // 차트에 그려지는 지지/저항선과 같은 확정 스윙 피벗 기준 레벨을 우선 사용한다.
  // 이전에는 직전 봉의 꼬리 저점/고점 하나(예: 0.02% 거리)를 그대로 지지·저항으로 써서
  // 손익비·목표 여지·위치(%)가 노이즈에 흔들렸다. 피벗이 부족할 때만 아래 보조 계산을 쓴다.
  const closed = candles.filter((row) => row.isClosed);
  const pivotLevels = closed.length >= 10
    ? computeSupportResistance(closed, { maxLevels: 3 })
    : { supports: [], resistances: [], tolerance: null };
  const pivotSupports = pivotLevels.supports
    .map((level) => level.price)
    .filter((price) => Number.isFinite(price) && price > 0 && price < latest.close)
    .sort((a, b) => b - a);
  const pivotResistances = pivotLevels.resistances
    .map((level) => level.price)
    .filter((price) => Number.isFinite(price) && price > latest.close)
    .sort((a, b) => a - b);
  const rawSupport = lows[0] ?? latest.close - fallback;
  const rawResistance = highs[0] ?? latest.close + fallback;
  const support = pivotSupports[0] ?? rawSupport;
  const support2 = pivotSupports[1]
    ?? lows.find((price) => price < support * 0.995)
    ?? support - fallback;
  const resistance = pivotResistances[0] ?? rawResistance;
  const resistance2 = pivotResistances[1]
    ?? highs.find((price) => price > resistance * 1.005)
    ?? resistance + fallback;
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
