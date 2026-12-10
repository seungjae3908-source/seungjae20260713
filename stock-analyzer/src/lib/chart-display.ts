/**
 * 차트 표시용 공통 서식 — 가격·등락·데이터 상태.
 *
 * 트레이딩 탭(픽셀 화면)과 AI차트가 같은 규칙으로 숫자를 읽도록 만든다.
 * 모르는 값은 0 으로 바꾸지 않고 '-' 또는 '확인 불가'로 남긴다.
 */
import type { AnalysisMarket } from './analysis-selection.tsx';
import { chartTimeframeSeconds } from './chart-candle-normalizer.ts';
import type { UnifiedChartData } from './unified-chart-data.ts';

export type ChartDataStatus = 'ok' | 'delayed' | 'stale' | 'insufficient' | 'unavailable';

export function formatChartPrice(value: number | null | undefined, market: AnalysisMarket): string {
  if (value == null || !Number.isFinite(value)) return '-';
  if (market === 'US') {
    return `$${value.toLocaleString('ko-KR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  if (market === 'BITGET') {
    return `${value.toLocaleString('ko-KR', { maximumFractionDigits: value >= 1000 ? 2 : 8 })} USDT`;
  }
  return `${value.toLocaleString('ko-KR', { maximumFractionDigits: value >= 1000 ? 0 : 8 })}원`;
}

export function formatChartPercent(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '-';
  return `${value > 0 ? '+' : ''}${value.toFixed(2)}%`;
}

export function latestCandleSourceTimeMs(data: UnifiedChartData | undefined): number | null {
  const latest = data?.normalization.candles.at(-1);
  if (!latest || !Number.isSafeInteger(latest.time) || latest.time <= 0) return null;
  return latest.time * 1_000;
}

export function chartDataStatus(
  data: UnifiedChartData | undefined,
  failed: boolean,
  now = Date.now(),
): ChartDataStatus {
  if (failed) return 'unavailable';
  if (!data || data.normalization.candles.length < 2) return 'insufficient';
  const sourceTimeMs = latestCandleSourceTimeMs(data);
  if (sourceTimeMs == null || !Number.isFinite(now) || sourceTimeMs > now) return 'delayed';
  const interval = chartTimeframeSeconds(data.timeframe) * 1_000;
  const delayedAfter = data.timeframe === '1D'
    ? interval * 2
    : Math.max(interval * 2, 10 * 60_000);
  const staleAfter = data.timeframe === '1D'
    ? interval * 5
    : Math.max(interval * 3, 30 * 60_000);
  const age = now - sourceTimeMs;
  if (age > staleAfter) return 'stale';
  if (age > delayedAfter) return 'delayed';
  return 'ok';
}

export function chartDataStatusLabel(status: ChartDataStatus): string {
  return {
    ok: '정상',
    delayed: '지연',
    stale: '오래된 데이터',
    insufficient: '데이터 부족',
    unavailable: '연결 오류',
  }[status];
}
