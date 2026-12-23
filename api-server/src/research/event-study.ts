/**
 * 이벤트 스터디 — "어떤 공시 유형이 실제로 돈이 되는가"를 모델 없이 직접 측정한다.
 *
 * 왜 모델보다 먼저인가:
 *  - 모델은 신호가 있어야 학습한다. 신호가 있는지 자체를 먼저 확인해야 한다.
 *  - 공시 유형별 표본은 수백 건이라 평균·승률·t값으로 판정할 수 있다.
 *
 * 규칙(정직성):
 *  - 진입은 공시일 **다음 봉 시가**(당일 종가 진입 금지 = look-ahead).
 *  - 청산은 horizon 봉 뒤 종가. 왕복 비용을 뺀 net 으로만 판정한다.
 *  - 표본이 30건 미만이면 평균을 말하지 않는다(INSUFFICIENT).
 *  - 결과는 관측값이다. 실주문 근거가 아니다.
 */
import type { Candle } from './ml-split';

export interface EventRecordInput {
  /** YYYY-MM-DD (공시 접수일). */
  date: string;
  type: string;
  /** 공시 원문 제목(사람이 읽는 근거). */
  report?: string;
  /** 공시 금액(원). 원문에서 추출한 값이며 없으면 null/undefined. */
  amountKrw?: number | null;
}

export interface EventStudyOptions {
  horizons?: number[];
  costRoundTripBps: number;
  minSamples?: number;
  /**
   * 겹치는 이벤트 제거. true 면 같은 종목·같은 horizon 에서 직전 이벤트로부터
   * horizon 봉이 지나기 전 이벤트는 건너뛴다(중첩 표본이 t값을 부풀리는 것을 막는다).
   */
  dedupe?: boolean;
  /**
   * 금액 규모 분할. true 면 금액이 있는 이벤트를 종목·유형별 중앙값 기준으로
   * '대형/소형'으로 나눠 버킷을 추가한다(`${type}:LARGE`, `${type}:SMALL`).
   * 같은 유상증자라도 규모에 따라 충격이 다를 수 있다는 가설을 직접 측정하기 위해서다.
   */
  magnitudeSplit?: boolean;
}

export interface EventStudyBucket {
  type: string;
  samples: number;
  horizons: Array<{
    horizon: number;
    samples: number;
    avgNetPct: number | null;
    medianNetPct: number | null;
    hitRate: number | null;
    tStat: number | null;
    /** 같은 종목을 아무 날이나 보유했을 때의 평균(대조군). */
    baselineNetPct: number | null;
    /** 이벤트 평균 - 대조군 = 진짜 초과분(알파). */
    excessNetPct: number | null;
    excessTStat: number | null;
    verdict: 'INSUFFICIENT' | 'NO_EDGE' | 'OBSERVATION_ONLY';
  }>;
}

export interface EventStudyResult {
  events: number;
  matched: number;
  unmatched: number;
  buckets: EventStudyBucket[];
  horizons: number[];
  costRoundTripBps: number;
  note: string;
}

const ROUND = (value: number, digits = 3): number => {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
};

function median(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** 이벤트 하나의 순수익(%) — 이벤트일 당일 봉 인덱스를 찾아 다음 봉 시가 진입. */
export function eventReturn(
  candles: readonly Candle[],
  eventDate: string,
  horizon: number,
  costRoundTripBps: number,
): number | null {
  if (!candles.length) return null;
  const target = Date.parse(`${eventDate}T00:00:00Z`);
  if (!Number.isFinite(target)) return null;
  // 공시일 당일 또는 그 이후 첫 봉을 찾는다(휴장일 대비).
  let index = -1;
  for (let cursor = 0; cursor < candles.length; cursor += 1) {
    if (Date.parse(candles[cursor].ts) >= target) {
      index = cursor;
      break;
    }
  }
  if (index < 0) return null;
  // 당일 봉이 이미 공시 이후라면 그 다음 봉부터 진입(보수적). 보유는 진입 후 horizon 봉.
  const entryBar = candles[index + 1];
  const exitBar = candles[index + 1 + horizon];
  if (!entryBar || !exitBar) return null;
  if (!(entryBar.open > 0) || !(exitBar.close > 0)) return null;
  const grossPct = ((exitBar.close - entryBar.open) / entryBar.open) * 100;
  return grossPct - costRoundTripBps / 100;
}

export interface EventSeries {
  symbol: string;
  candles: readonly Candle[];
  events: readonly EventRecordInput[];
}

export function runEventStudy(
  series: readonly EventSeries[],
  options: EventStudyOptions,
): EventStudyResult {
  const horizons = options.horizons ?? [1, 3, 5, 20];
  const minSamples = options.minSamples ?? 30;
  const cost = options.costRoundTripBps;

  // 종목별 '아무 날이나 보유' 대조군 — 시장 상승분(베타)을 빼기 위한 기준.
  const baseline = new Map<string, Map<number, number>>();
  for (const item of series) {
    const byHorizon = new Map<number, number>();
    for (const horizon of horizons) {
      let sum = 0;
      let count = 0;
      for (let index = 0; index + 1 + horizon < item.candles.length; index += 1) {
        const entry = item.candles[index + 1].open;
        const exit = item.candles[index + 1 + horizon].close;
        if (!(entry > 0) || !(exit > 0)) continue;
        sum += ((exit - entry) / entry) * 100;
        count += 1;
      }
      byHorizon.set(horizon, count ? sum / count : 0);
    }
    baseline.set(item.symbol, byHorizon);
  }

  // 유니버스 대조군(종목별 무조건 보유 평균의 평균) — 표시용.
  const universeBaseline = new Map<number, number>();
  for (const horizon of horizons) {
    const values = [...baseline.values()].map((byHorizon) => byHorizon.get(horizon) ?? 0);
    universeBaseline.set(horizon, values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);
  }

  // 금액 규모 분할용 — 종목·유형별 중앙값. 표본이 3건 미만이면 나누지 않는다(중앙값이 의미 없음).
  const amountMedian = new Map<string, number>();
  if (options.magnitudeSplit) {
    const byKey = new Map<string, number[]>();
    for (const item of series) {
      for (const event of item.events) {
        if (event.amountKrw == null || !(event.amountKrw > 0)) continue;
        const key = `${item.symbol}#${event.type}`;
        const list = byKey.get(key) ?? [];
        list.push(event.amountKrw);
        byKey.set(key, list);
      }
    }
    for (const [key, values] of byKey.entries()) {
      if (values.length < 3) continue;
      const sorted = [...values].sort((a, b) => a - b);
      const middle = Math.floor(sorted.length / 2);
      amountMedian.set(key, sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2);
    }
  }

  const perType = new Map<string, Map<number, number[]>>();
  const perTypeExcess = new Map<string, Map<number, number[]>>();
  let events = 0;
  let matched = 0;
  let unmatched = 0;

  for (const item of series) {
    const lastUsed = new Map<string, number>();
    // 중첩 제거(dedupe)는 '과거 → 미래' 순서를 전제로 한다.
    //  공시 파일은 최신순으로 저장될 수 있으므로(실측 2026-12-14: DART 최신우선 적재),
    //  여기서 반드시 시간 오름차순으로 정렬한 뒤 판정한다. 정렬을 빼면
    //  eventMs - previous 가 음수가 되어 모든 이벤트가 중첩으로 걸러진다.
    const orderedEvents = [...item.events].sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
    for (const event of orderedEvents) {
      events += 1;
      if (!item.candles.length) {
        unmatched += 1;
        continue;
      }
      const eventMs = Date.parse(`${event.date}T00:00:00Z`);
      let used = false;
      for (const horizon of horizons) {
        if (options.dedupe) {
          const key = `${event.type}#${horizon}`;
          const previous = lastUsed.get(key);
          const barMs = item.candles.length > 1
            ? Date.parse(item.candles[1].ts) - Date.parse(item.candles[0].ts)
            : 86_400_000;
          if (previous != null && eventMs - previous < horizon * barMs) continue;
        }
        const net = eventReturn(item.candles, event.date, horizon, cost);
        if (net == null) continue;
        if (options.dedupe) lastUsed.set(`${event.type}#${horizon}`, eventMs);
        used = true;
        const base = baseline.get(item.symbol)?.get(horizon) ?? 0;
        const record = (typeKey: string) => {
          const byHorizon = perType.get(typeKey) ?? new Map<number, number[]>();
          const list = byHorizon.get(horizon) ?? [];
          list.push(net);
          byHorizon.set(horizon, list);
          perType.set(typeKey, byHorizon);
          const excessByHorizon = perTypeExcess.get(typeKey) ?? new Map<number, number[]>();
          const excessList = excessByHorizon.get(horizon) ?? [];
          excessList.push(net - base);
          excessByHorizon.set(horizon, excessList);
          perTypeExcess.set(typeKey, excessByHorizon);
        };
        record(event.type);
        const median = amountMedian.get(`${item.symbol}#${event.type}`);
        if (median != null && event.amountKrw != null && event.amountKrw > 0) {
          record(`${event.type}:${event.amountKrw >= median ? 'LARGE' : 'SMALL'}`);
        }
      }
      if (used) matched += 1;
      else unmatched += 1;
    }
  }

  const buckets: EventStudyBucket[] = [...perType.entries()]
    .map(([type, byHorizon]) => ({
      type,
      samples: Math.max(...[...byHorizon.values()].map((list) => list.length), 0),
      horizons: horizons.map((horizon) => {
        const values = byHorizon.get(horizon) ?? [];
        if (!values.length) {
          return {
            horizon, samples: 0, avgNetPct: null, medianNetPct: null, hitRate: null, tStat: null,
            baselineNetPct: null, excessNetPct: null, excessTStat: null, verdict: 'INSUFFICIENT' as const,
          };
        }
        const mean = values.reduce((a, b) => a + b, 0) / values.length;
        const variance = values.length > 1
          ? values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1)
          : 0;
        const std = Math.sqrt(variance);
        const tStat = std > 0 && values.length > 1 ? mean / (std / Math.sqrt(values.length)) : null;
        const hitRate = values.filter((value) => value > 0).length / values.length;
        const excessValues = perTypeExcess.get(type)?.get(horizon) ?? [];
        const excessMean = excessValues.length ? excessValues.reduce((a, b) => a + b, 0) / excessValues.length : null;
        const excessStd = excessValues.length > 1
          ? Math.sqrt(excessValues.reduce((sum, value) => sum + (value - (excessMean as number)) ** 2, 0) / (excessValues.length - 1))
          : 0;
        const excessT = excessMean != null && excessStd > 0 && excessValues.length > 1
          ? excessMean / (excessStd / Math.sqrt(excessValues.length))
          : null;
        // 판정은 '초과분'으로 한다 — 시장 상승만으로는 통과시키지 않는다.
        const verdict: 'INSUFFICIENT' | 'NO_EDGE' | 'OBSERVATION_ONLY' = values.length < minSamples
          ? 'INSUFFICIENT'
          : (excessMean ?? 0) <= 0
            ? 'NO_EDGE'
            : 'OBSERVATION_ONLY';
        // 표본이 부족하면 평균을 노출하지 않는다(작은 표본 평균은 오해를 만든다).
        if (verdict === 'INSUFFICIENT') {
          return {
            horizon, samples: values.length, avgNetPct: null, medianNetPct: null, hitRate: null, tStat: null,
            baselineNetPct: null, excessNetPct: null, excessTStat: null, verdict,
          };
        }
        return {
          horizon,
          samples: values.length,
          avgNetPct: ROUND(mean),
          medianNetPct: ROUND(median(values) ?? 0),
          hitRate: ROUND(hitRate),
          tStat: tStat == null ? null : ROUND(tStat, 2),
          baselineNetPct: ROUND(universeBaseline.get(horizon) ?? 0),
          excessNetPct: excessMean == null ? null : ROUND(excessMean),
          excessTStat: excessT == null ? null : ROUND(excessT, 2),
          verdict,
        };
      }),
    }))
    .sort((a, b) => b.samples - a.samples);

  return {
    events,
    matched,
    unmatched,
    buckets,
    horizons,
    costRoundTripBps: cost,
    note: '관측값입니다. 실주문 근거가 아니며, 표본 30건 미만은 평균을 해석하지 않습니다.',
  };
}
