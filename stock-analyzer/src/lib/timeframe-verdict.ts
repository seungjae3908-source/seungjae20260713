/**
 * 다중 시간봉 종합판정.
 *
 * 규칙:
 * - 각 시간봉의 추세(상승/하락/중립)를 가중 평균한다. 긴 봉일수록 무게가 크다.
 * - 봉이 계산되지 않은(캔들 부족·공급자 실패) 항목은 점수에 넣지 않는다. 0으로 지어내지 않는다.
 * - 결과가 애매하면 '혼조'로 표시한다. 억지로 방향을 만들지 않는다.
 * - 이 값은 참고 지표이며 주문 지시가 아니다.
 */
import type { ChartBoardSummary } from './chart-summary';
import type { ChartDataStatus } from './chart-display';

export type TimeframeKey = '1m' | '5m' | '15m' | '30m' | '1H' | '4H' | '1D' | '1W' | '1M';

export const TIMEFRAME_WEIGHTS: Record<TimeframeKey, number> = {
  '1m': 1,
  '5m': 2,
  '15m': 3,
  '30m': 3.5,
  '1H': 4,
  '4H': 5,
  '1D': 6,
  '1W': 7,
  '1M': 8,
};

export type TimeframeRow = {
  key: TimeframeKey;
  label: string;
  summary: ChartBoardSummary | null;
  status: ChartDataStatus;
};

export type TimeframeVerdict = {
  /** 종합 판정 문구 */
  verdict: '상승 우위' | '하락 우위' | '혼조' | '판정 불가';
  /** -1 ~ +1 가중 점수 */
  score: number;
  /** 판정에 쓰인 봉 수 / 전체 봉 수 */
  used: number;
  total: number;
  bullish: number;
  bearish: number;
  neutral: number;
  /** 상승·하락 중 다수 방향의 비중(%) — 혼조일 때 0 */
  agreementPercent: number;
  tone: 'ok' | 'warn' | 'error' | 'idle';
  note: string;
  /** 차트 학습 캘리브레이션이 적용된 경우 그 근거 문구(적용 없으면 없음). */
  calibrationNote?: string | null;
};

/** 차트 학습 캘리브레이션(서버 /api/grid-auto-trade/learning 의 chartCalibration) — 표시·판정 가중 보정용. */
export type ChartCalibrationFactor = { value: string; weight: number; action?: string; reason?: string | null };
export type ChartCalibrationPayload = {
  dimensions?: Array<{ dimension: string; entries?: ChartCalibrationFactor[] }>;
} | null | undefined;

/**
 * 차트 학습 보정 — 1D 추세·RSI 구간이 학습에서 부진(PENALIZE, 가중<1) 또는 우수(BOOST, 가중>1)로
 * 판정된 요인과 일치하면 종합 판정 점수에 그 가중치를 곱한다. 적용한 보정은 note 에 남긴다.
 * 캘리브레이션이 없거나 일치하는 보정 요인이 없으면 원래 판정을 그대로 돌려준다.
 */
export function applyChartVerdictCalibration(
  rows: TimeframeRow[],
  verdict: TimeframeVerdict,
  calibration: ChartCalibrationPayload,
): TimeframeVerdict {
  if (!calibration?.dimensions?.length || verdict.used === 0) return verdict;
  const daily = rows.find((row) => row.key === '1D')?.summary ?? null;
  if (!daily) return verdict;
  const context: Record<string, string | null> = {
    trend: daily.trend === '상승' ? 'up' : daily.trend === '하락' ? 'down' : null,
    rsiZone: typeof daily.rsi14 === 'number' && Number.isFinite(daily.rsi14)
      ? (daily.rsi14 >= 70 ? 'overbought' : daily.rsi14 <= 30 ? 'oversold' : 'neutral')
      : null,
  };
  let weight = 1;
  const applied: string[] = [];
  for (const dimension of calibration.dimensions) {
    const value = context[dimension.dimension];
    if (!value) continue;
    const factor = dimension.entries?.find((entry) => entry.value === value);
    if (!factor || typeof factor.weight !== 'number' || !Number.isFinite(factor.weight) || factor.weight === 1) continue;
    weight *= factor.weight;
    applied.push(`${dimension.dimension} ${value} 가중 ${factor.weight}`);
  }
  if (!applied.length || weight === 1) return verdict;
  const score = Math.max(-1, Math.min(1, Math.round(verdict.score * weight * 10000) / 10000));
  const verdictLabel: TimeframeVerdict['verdict'] = score >= 0.25 ? '상승 우위' : score <= -0.25 ? '하락 우위' : '혼조';
  const tone: TimeframeVerdict['tone'] = verdictLabel === '상승 우위' ? 'ok' : verdictLabel === '하락 우위' ? 'error' : 'warn';
  const calibrationNote = `차트 학습 보정 ×${Math.round(weight * 100) / 100}(${applied.join(', ')})`;
  return {
    ...verdict,
    score,
    verdict: verdictLabel,
    tone,
    note: `${verdict.note} · ${calibrationNote}`,
    calibrationNote,
  };
}

export function aggregateTimeframeVerdict(rows: TimeframeRow[]): TimeframeVerdict {
  // 종합 판정 범위는 1분~일봉이다. 월봉(1M)은 장기 참고 지표로 화면에만 보여주고 판정 가중에는 넣지 않는다.
  const base = rows.filter((row) => row.key !== '1M');
  const usable = base.filter((row) => row.summary != null);
  const total = base.length;
  if (usable.length === 0) {
    return {
      verdict: '판정 불가',
      score: 0,
      used: 0,
      total,
      bullish: 0,
      bearish: 0,
      neutral: 0,
      agreementPercent: 0,
      tone: 'idle',
      note: '계산된 봉이 없습니다. 공급자 응답을 기다리는 중입니다.',
    };
  }

  let weighted = 0;
  let weightSum = 0;
  let bullish = 0;
  let bearish = 0;
  let neutral = 0;
  for (const row of usable) {
    const weight = TIMEFRAME_WEIGHTS[row.key] ?? 1;
    const trend = row.summary!.trend;
    const value = trend === '상승' ? 1 : trend === '하락' ? -1 : 0;
    if (value > 0) bullish += 1;
    else if (value < 0) bearish += 1;
    else neutral += 1;
    weighted += value * weight;
    weightSum += weight;
  }
  const score = weightSum > 0 ? weighted / weightSum : 0;
  const directional = bullish + bearish;
  // 합의도는 방향이 있는 봉(상승+하락)만 분모로 쓴다. 중립 봉을 분모에 넣으면
  // 3개 상승·1개 하락·3개 중립(방향 합의 75%)이 43%로 과소 평가됐다.
  const agreementPercent = directional > 0
    ? Math.round((Math.max(bullish, bearish) / directional) * 100)
    : 0;

  let verdict: TimeframeVerdict['verdict'];
  let tone: TimeframeVerdict['tone'];
  if (score >= 0.25) { verdict = '상승 우위'; tone = 'ok'; }
  else if (score <= -0.25) { verdict = '하락 우위'; tone = 'error'; }
  else { verdict = '혼조'; tone = 'warn'; }

  const note = verdict === '혼조'
    ? '긴 봉과 짧은 봉의 방향이 엇갈립니다. 관망이 안전합니다.'
    : `${bullish}개 상승 · ${bearish}개 하락 · ${neutral}개 중립 (긴 봉 가중)`;

  return {
    verdict,
    score,
    used: usable.length,
    total,
    bullish,
    bearish,
    neutral,
    agreementPercent,
    tone,
    note,
  };
}

/** 봉 라벨 → 시간봉 키 (감사·디버그용) */
/**
 * 방향 판정은 1시간·4시간·일봉이 정한다(분봉 투표 제외).
 * 분봉은 진입 시점만 정하며, 상위 추세가 없으면 방향을 지어내지 않는다.
 */
export const DIRECTION_TIMEFRAMES: readonly TimeframeKey[] = ['1H', '4H', '1D'];

export function higherTimeframeVerdict(rows: TimeframeRow[]): TimeframeVerdict {
  const directional = rows.filter((row) => DIRECTION_TIMEFRAMES.includes(row.key));
  const usable = directional.filter((row) => row.summary != null);
  if (!usable.length) {
    return {
      verdict: '판정 불가',
      score: 0,
      used: 0,
      total: directional.length,
      bullish: 0,
      bearish: 0,
      neutral: 0,
      agreementPercent: 0,
      tone: 'idle',
      note: '1시간·4시간·일봉 추세가 없어 방향 판정을 보류합니다(분봉 투표 제외).',
    };
  }
  const result = aggregateTimeframeVerdict(directional);
  return {
    ...result,
    note: `${result.note} · 방향은 1H·4H·1D만 사용(분봉 투표 제외)`,
  };
}

export const TIMEFRAME_VERDICT_LABELS: Record<TimeframeKey, string> = {
  '1m': '1분봉',
  '5m': '5분봉',
  '15m': '15분봉',
  '30m': '30분봉',
  '1H': '1시간봉',
  '4H': '4시간봉',
  '1D': '일봉',
  '1W': '주봉',
  '1M': '월봉',
};
