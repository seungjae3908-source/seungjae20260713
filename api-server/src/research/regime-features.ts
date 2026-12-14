/**
 * 시장 레짐 피처 — 종목이 아니라 '시장 상태'를 피처로 넣는다.
 *
 * 왜: 같은 신호라도 상승장/하락장에서 성과가 다르다. 종목 피처만 있으면 모델이
 *     "지금이 어떤 장인지"를 모른 채 확률을 낸다.
 *
 * 규칙:
 *  - 미래를 보지 않는다. 신호 봉 D 의 레짐은 **D 이전(엄격히 과거) 지수 종가**로만 계산한다.
 *  - 지수 데이터가 없으면 0으로 채우지 않고 그 행을 제외한다.
 *  - 지수는 일봉 종가만 쓴다(Yahoo v8 일봉). 시간외/분봉 버킷 문제는 여기서 다루지 않는다.
 */

export const REGIME_FEATURE_NAMES = [
  'mktTrend5',
  'mktTrend20',
  'mktVol20',
  'mktDrawdown60',
  'mktAboveSma60',
  'relStrength20',
] as const;

export interface IndexBar {
  /** ISO 시각(일봉은 00:00 또는 장 시작) */
  ts: string;
  close: number;
}

export interface RegimeIndex {
  times: number[];
  closes: number[];
}

export function buildRegimeIndex(bars: readonly IndexBar[]): RegimeIndex {
  const parsed = bars
    .map((bar) => ({ time: Date.parse(bar.ts), close: Number(bar.close) }))
    .filter((bar) => Number.isFinite(bar.time) && Number.isFinite(bar.close) && bar.close > 0)
    .sort((a, b) => a.time - b.time);
  return { times: parsed.map((bar) => bar.time), closes: parsed.map((bar) => bar.close) };
}

/** 신호 시각보다 '엄격히 이전'인 마지막 지수 인덱스. */
export function regimeIndexBefore(index: RegimeIndex, tsMs: number): number {
  let low = 0;
  let high = index.times.length - 1;
  let answer = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (index.times[mid] < tsMs) {
      answer = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return answer;
}

function stdev(values: readonly number[]): number {
  if (values.length < 2) return Number.NaN;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  return Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1));
}

export interface RegimeFeatureInput {
  ts: string;
  /** 종목 종가(상대강도 계산용) */
  close: number | null;
  /** 20봉 전 종목 종가 */
  close20Ago: number | null;
}

/**
 * 레짐 피처 6개. 지수 이력이 60봉 미만이면 null(판정하지 않는다).
 */
export function regimeFeaturesAt(input: RegimeFeatureInput, index: RegimeIndex): number[] | null {
  const tsMs = Date.parse(input.ts);
  if (!Number.isFinite(tsMs)) return null;
  const at = regimeIndexBefore(index, tsMs);
  if (at < 60) return null;

  const closes = index.closes;
  const now = closes[at];
  const prev5 = closes[at - 5];
  const prev20 = closes[at - 20];
  if (!(now > 0) || !(prev5 > 0) || !(prev20 > 0)) return null;

  const mktTrend5 = (now / prev5 - 1) * 100;
  const mktTrend20 = (now / prev20 - 1) * 100;

  const rets: number[] = [];
  for (let k = at - 19; k <= at; k += 1) {
    const prev = closes[k - 1];
    if (prev > 0) rets.push((closes[k] / prev - 1) * 100);
  }
  const mktVol20 = stdev(rets);
  if (!Number.isFinite(mktVol20)) return null;

  const window60 = closes.slice(Math.max(0, at - 59), at + 1);
  const peak = Math.max(...window60);
  const mktDrawdown60 = peak > 0 ? ((peak - now) / peak) * 100 : 0;
  const sma60 = window60.reduce((a, b) => a + b, 0) / window60.length;
  const mktAboveSma60 = sma60 > 0 && now > sma60 ? 1 : 0;

  let relStrength20 = 0;
  if (input.close != null && input.close20Ago != null && input.close20Ago > 0) {
    const stockTrend20 = (input.close / input.close20Ago - 1) * 100;
    relStrength20 = Math.min(30, Math.max(-30, stockTrend20 - mktTrend20));
  }

  const features = [mktTrend5, mktTrend20, mktVol20, mktDrawdown60, mktAboveSma60, relStrength20];
  if (features.some((value) => !Number.isFinite(value))) return null;
  return features;
}

/** 기본 피처 행에 레짐 피처를 붙인다. 지수가 없으면 그 행은 제외(양쪽 모델 동일 표본). */
export function appendRegimeFeatures<T extends { ts: string; x: number[] }>(
  rows: readonly T[],
  closeByTs: ReadonlyMap<string, number>,
  index: RegimeIndex,
): Array<T & { x: number[] }> {
  const out: Array<T & { x: number[] }> = [];
  rows.forEach((row, i) => {
    const close = closeByTs.get(row.ts) ?? null;
    const prevTs = rows[i - 20]?.ts;
    const close20Ago = prevTs ? closeByTs.get(prevTs) ?? null : null;
    const extra = regimeFeaturesAt({ ts: row.ts, close, close20Ago }, index);
    if (!extra) return;
    out.push({ ...row, x: [...row.x, ...extra] } as T & { x: number[] });
  });
  return out;
}
