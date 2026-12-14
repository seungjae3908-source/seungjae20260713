/**
 * 차트 요약 — 사무실 탭에서 종목을 고르면 차트 아래에 바로 보여주는 분석.
 *
 * 전체 AI차트와 같은 엔진(지표·구조·파동·가격 참고선)을 쓰되, 화면에는
 * 방향·추세·지지/저항·신호만 짧게 줄인다. 데이터가 모자라면 만들지 않는다.
 */
import type { NormalizedChartCandle } from './chart-candle-normalizer.ts';
import { computeChartIndicators } from './chart-indicator-engine.ts';
import { computePriceLevels } from './chart-levels.ts';
import { analyzeChartStructure } from './chart-structure-engine.ts';
import { buildChartWaveTrendOverlay } from './chart-wave-trend.ts';

export type ChartBoardTrend = '상승' | '하락' | '중립';
export type ChartBoardSignal = 'WATCH' | 'HOLD' | 'EXIT';
export type ChartBoardBias = 'bullish' | 'bearish' | 'neutral';

export type ChartBoardSummary = {
  trend: ChartBoardTrend;
  bias: ChartBoardBias;
  signal: ChartBoardSignal;
  latestClose: number;
  changePercent: number | null;
  support: number;
  resistance: number;
  targetReference: number;
  invalidationReference: number;
  rsi14: number | null;
  macdHistogram: number | null;
  volumeRatio20: number | null;
  pattern: {
    label: string;
    status: 'candidate' | 'confirmed' | 'invalidated';
    bias: 'bullish' | 'bearish';
  } | null;
  closedCandles: number;
};

/** RSI14(15봉)·MACD(26봉)·SMA20(20봉)을 계산할 수 있는 최소 완료 봉 수. */
export const MIN_BOARD_CANDLES = 30;

export function summarizeChartForBoard(candles: NormalizedChartCandle[]): ChartBoardSummary | null {
  // 봉이 모자라면 지표를 0이나 중립으로 지어내지 않고 판정을 만들지 않는다.
  if (candles.length < MIN_BOARD_CANDLES) return null;
  const latest = candles[candles.length - 1];
  const previous = candles[candles.length - 2];
  if (!latest || !previous || !(previous.close > 0)) return null;

  const indicators = computeChartIndicators(candles);
  const levels = computePriceLevels(candles, indicators);
  if (!levels) return null;
  const structure = analyzeChartStructure(candles);
  const waveTrend = buildChartWaveTrendOverlay(candles, structure.marketStructure.pivots);
  const current = indicators.latest;

  const trend: ChartBoardTrend = waveTrend.wave.trend === 'bullish'
    ? '상승'
    : waveTrend.wave.trend === 'bearish'
      ? '하락'
      : current?.sma5 != null && current.sma20 != null
        ? current.sma5 > current.sma20 ? '상승' : current.sma5 < current.sma20 ? '하락' : '중립'
        : '중립';
  const bias: ChartBoardBias = trend === '상승' ? 'bullish' : trend === '하락' ? 'bearish' : 'neutral';
  const pattern = structure.patterns
    .filter((item) => item.status !== 'expired')
    .sort((left, right) => right.updatedAtTime - left.updatedAtTime)[0] ?? null;
  const bullishMomentum = trend === '상승' && (current?.macdHistogram == null || current.macdHistogram >= 0);
  const bearishMomentum = trend === '하락' && (current?.macdHistogram == null || current.macdHistogram <= 0);
  const signal: ChartBoardSignal = pattern?.status === 'candidate'
    ? 'WATCH'
    : pattern?.bias === 'bullish'
      ? 'HOLD'
      : pattern?.bias === 'bearish'
        ? 'EXIT'
        : bullishMomentum
          ? 'HOLD'
          : bearishMomentum
            ? 'EXIT'
            : 'WATCH';

  return {
    trend,
    bias,
    signal,
    latestClose: latest.close,
    changePercent: ((latest.close - previous.close) / previous.close) * 100,
    support: levels.support,
    resistance: levels.resistance,
    targetReference: levels.targetReference,
    invalidationReference: levels.invalidationReference,
    rsi14: current?.rsi14 ?? null,
    macdHistogram: current?.macdHistogram ?? null,
    volumeRatio20: current?.volumeRatio20 ?? null,
    pattern: pattern
      ? {
          label: pattern.label,
          status: pattern.status === 'confirmed' ? 'confirmed' : pattern.status === 'invalidated' ? 'invalidated' : 'candidate',
          bias: pattern.bias,
        }
      : null,
    closedCandles: candles.filter((candle) => candle.isClosed).length,
  };
}
