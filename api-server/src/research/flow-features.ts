/**
 * 수급(투자자별 매매동향) 피처 — 키움 ka10045 로 모은 일별 기관·외국인 순매매를 ML 피처로 바꾼다.
 *
 * 왜: 지금 피처 23개는 전부 가격·거래량이다. '누가 사고 있는지'는 들어 있지 않다.
 *
 * 규칙(중요):
 *  - 미래를 보지 않는다. 신호 봉 D 의 피처에는 **D 이전 날짜의 수급만** 쓴다(당일 수급은 장 마감 뒤 확정).
 *  - 수급이 없는 구간은 0으로 채우지 않는다. 그 행은 피처 계산 불가(null)로 두고 학습에서 뺀다.
 *  - 단위가 확인되지 않은 원값을 비율로 바꾸지 않는다. z점수는 '같은 종목의 과거 분포' 안에서만 낸다.
 */

export const FLOW_FEATURE_NAMES = [
  'instNetZ20',
  'forNetZ20',
  'instStreak',
  'forStreak',
  'forNet5Ratio',
  'flowDiverge5',
] as const;

export interface FlowRow {
  /** YYYYMMDD */
  dt: string;
  instNetDaily: number | null;
  foreignNetDaily: number | null;
}

export interface FlowIndex {
  /** 날짜 오름차순 */
  dates: string[];
  inst: number[];
  foreign: number[];
}

/** yyyy-mm-ddT... 또는 YYYYMMDD 를 YYYYMMDD 로 통일. */
export function flowDateKey(value: string): string | null {
  const digits = String(value ?? '').replace(/\D/gu, '');
  if (digits.length < 8) return null;
  return digits.slice(0, 8);
}

export function buildFlowIndex(rows: readonly FlowRow[]): FlowIndex {
  const usable = rows
    .map((row) => ({
      dt: flowDateKey(row.dt),
      inst: row.instNetDaily,
      foreign: row.foreignNetDaily,
    }))
    .filter((row): row is { dt: string; inst: number | null; foreign: number | null } => row.dt != null)
    .sort((a, b) => (a.dt < b.dt ? -1 : 1));
  return {
    dates: usable.map((row) => row.dt),
    inst: usable.map((row) => (typeof row.inst === 'number' && Number.isFinite(row.inst) ? row.inst : Number.NaN)),
    foreign: usable.map((row) => (typeof row.foreign === 'number' && Number.isFinite(row.foreign) ? row.foreign : Number.NaN)),
  };
}

function mean(values: readonly number[]): number {
  const valid = values.filter((value) => Number.isFinite(value));
  if (!valid.length) return Number.NaN;
  return valid.reduce((a, b) => a + b, 0) / valid.length;
}

function stdev(values: readonly number[]): number {
  const valid = values.filter((value) => Number.isFinite(value));
  if (valid.length < 2) return Number.NaN;
  const m = valid.reduce((a, b) => a + b, 0) / valid.length;
  return Math.sqrt(valid.reduce((sum, value) => sum + (value - m) ** 2, 0) / (valid.length - 1));
}

/** 신호 봉 날짜보다 '엄격히 이전'인 마지막 수급 인덱스. */
export function flowIndexBefore(index: FlowIndex, candleDateKey: string): number {
  let low = 0;
  let high = index.dates.length - 1;
  let answer = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (index.dates[mid] < candleDateKey) {
      answer = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return answer;
}

export interface FlowFeatureInput {
  ts: string;
  close: number | null;
  close5Ago: number | null;
}

/** 신호 봉 하나의 수급 피처 6개. 수급 이력이 5영업일 미만이면 null(추정하지 않는다). */
export function flowFeaturesAt(input: FlowFeatureInput, index: FlowIndex): number[] | null {
  const dateKey = flowDateKey(input.ts);
  if (!dateKey) return null;
  const end = flowIndexBefore(index, dateKey);
  if (end < 5) return null;

  const instWindow = index.inst.slice(Math.max(0, end - 19), end + 1);
  const forWindow = index.foreign.slice(Math.max(0, end - 19), end + 1);
  const instMean = mean(instWindow);
  const forMean = mean(forWindow);
  const instSd = stdev(instWindow);
  const forSd = stdev(forWindow);
  if (!Number.isFinite(instSd) || !Number.isFinite(forSd) || instSd === 0 || forSd === 0) return null;

  const instLast = index.inst[end];
  const forLast = index.foreign[end];
  if (!Number.isFinite(instLast) || !Number.isFinite(forLast)) return null;

  const clamp = (value: number, limit = 3) => Math.min(limit, Math.max(-limit, value));
  const instZ = clamp((instLast - instMean) / instSd);
  const forZ = clamp((forLast - forMean) / forSd);

  const streak = (series: readonly number[], position: number): number => {
    const sign = Math.sign(series[position]);
    if (sign === 0) return 0;
    let count = 0;
    for (let k = position; k >= 0 && Math.sign(series[k]) === sign; k -= 1) {
      count += 1;
      if (count >= 10) break;
    }
    return sign * count;
  };
  const instStreak = streak(index.inst, end);
  const forStreak = streak(index.foreign, end);

  // 5일 누적 외국인 순매수 — 단위를 해석하지 않고 '20일 평균 절대값 대비 배수'로만 표현한다.
  const forLast5 = index.foreign.slice(Math.max(0, end - 4), end + 1);
  const forSum5 = forLast5.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
  const forNet5Ratio = clamp(forSum5 / (Math.abs(forMean) * 5 + 1), 3);

  // 수급-가격 다이버전스: 가격 5봉 방향과 외국인 5일 수급 방향이 같으면 +1, 반대면 -1.
  let flowDiverge5 = 0;
  if (input.close != null && input.close5Ago != null && input.close5Ago > 0) {
    const priceSign = Math.sign(input.close - input.close5Ago);
    const flowSign = Math.sign(forSum5);
    flowDiverge5 = priceSign === 0 || flowSign === 0 ? 0 : priceSign * flowSign;
  }

  const features = [instZ, forZ, instStreak, forStreak, forNet5Ratio, flowDiverge5];
  if (features.some((value) => !Number.isFinite(value))) return null;
  return features;
}

/**
 * 기본 피처 행에 수급 피처를 덧붙인다. 수급이 없는 행은 **양쪽 모델 모두에서** 버린다
 * (같은 표본으로 비교해야 피처 효과를 말할 수 있다).
 */
export function appendFlowFeatures<T extends { ts: string; x: number[] }>(
  rows: readonly T[],
  closeByTs: ReadonlyMap<string, number>,
  index: FlowIndex,
): Array<T & { x: number[] }> {
  const out: Array<T & { x: number[] }> = [];
  rows.forEach((row, i) => {
    const close = closeByTs.get(row.ts) ?? null;
    const prevTs = rows[i - 5]?.ts;
    const close5Ago = prevTs ? closeByTs.get(prevTs) ?? null : null;
    const extra = flowFeaturesAt({ ts: row.ts, close, close5Ago }, index);
    if (!extra) return;
    out.push({ ...row, x: [...row.x, ...extra] } as T & { x: number[] });
  });
  return out;
}
