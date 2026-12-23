/**
 * 국면별 분리 진단.
 * 같은 신호가 추세장·횡보장·고변동성에서 성적이 다른지 따로 측정한다.
 * 표본이 적은 국면은 판단하지 않는다(값을 만들지 않음).
 * 진단은 관측용이며, 차단은 표본 30건 이상에서 평균 순손익 < 0 이고 PF < 1 로
 * 유의하게 음수인 국면에만 적용한다(기준 강화 방향, 완화 없음).
 */
export type RegimeBucket = 'TREND' | 'RANGE' | 'HIGH_VOL';

export interface RegimeDiagnosticRow {
  x: number[];
  netPct: number;
}

export interface RegimeDiagnostic {
  regime: RegimeBucket;
  trades: number;
  winRate: number | null;
  avgNetPct: number | null;
  profitFactor: number | null;
}

const TREND_SCORE_INDEX = 0; // NOISE_FEATURE_NAMES[0]
const ATR_PCT_INDEX = 2; // NOISE_FEATURE_NAMES[2]
export const HIGH_VOL_ATR_PCT = 2.5;
export const TREND_ABS_SCORE = 0.5;
export const MIN_REGIME_SAMPLE = 30;

export function regimeOf(x: readonly number[]): RegimeBucket {
  const atrPct = Number(x[ATR_PCT_INDEX]);
  const trendScore = Number(x[TREND_SCORE_INDEX]);
  if (Number.isFinite(atrPct) && atrPct >= HIGH_VOL_ATR_PCT) return 'HIGH_VOL';
  if (Number.isFinite(trendScore) && Math.abs(trendScore) >= TREND_ABS_SCORE) return 'TREND';
  return 'RANGE';
}

function summarize(regime: RegimeBucket, returns: number[]): RegimeDiagnostic {
  const trades = returns.length;
  if (trades === 0) return { regime, trades: 0, winRate: null, avgNetPct: null, profitFactor: null };
  const wins = returns.filter((value) => value > 0).length;
  const gains = returns.filter((value) => value > 0).reduce((a, b) => a + b, 0);
  const losses = Math.abs(returns.filter((value) => value <= 0).reduce((a, b) => a + b, 0));
  const avg = returns.reduce((a, b) => a + b, 0) / trades;
  return {
    regime,
    trades,
    winRate: Math.round((wins / trades) * 1000) / 1000,
    avgNetPct: Math.round(avg * 1000) / 1000,
    profitFactor: losses > 0 ? Math.round((gains / losses) * 100) / 100 : gains > 0 ? 99 : 0,
  };
}

export function computeRegimeDiagnostics(rows: readonly RegimeDiagnosticRow[]): RegimeDiagnostic[] {
  const buckets: Record<RegimeBucket, number[]> = { TREND: [], RANGE: [], HIGH_VOL: [] };
  for (const row of rows) {
    if (!Number.isFinite(row.netPct)) continue;
    buckets[regimeOf(row.x)].push(row.netPct);
  }
  return (['TREND', 'RANGE', 'HIGH_VOL'] as RegimeBucket[]).map((regime) => summarize(regime, buckets[regime]));
}

export function negativeRegimes(diagnostics: readonly RegimeDiagnostic[]): RegimeDiagnostic[] {
  return diagnostics.filter((diag) => diag.trades >= MIN_REGIME_SAMPLE
    && diag.avgNetPct != null && diag.avgNetPct < 0
    && diag.profitFactor != null && diag.profitFactor < 1);
}
