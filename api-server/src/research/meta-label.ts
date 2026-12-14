/**
 * 메타 레이블링 — 1차 모델의 "방향" 위에 "지금 걸 것인가"를 판단하는 2차 모델.
 *
 * 왜 필요한가:
 *  - 1차 모델은 확률을 주지만, 그 확률이 실제로 돈이 되는지는 별개 문제다.
 *  - 비용을 넘는 신호만 골라내면 거래 수는 줄고 건당 기대값은 올라간다.
 *
 * 규칙(정직성):
 *  - 1차 확률은 워크포워드 OOS 예측만 쓴다.
 *  - 레이블은 '비용 차감 후 순손익 > 0' 이다. 상승률 자체가 아니다.
 *  - 2차 모델은 학습 구간에서만 적합하고, 평가는 뒤 구간 holdout 에서만 한다.
 *  - 표본이 모자라면 개선/악화를 판정하지 않는다(INSUFFICIENT).
 */
import type { Candle } from './ml-split';
import { trainLogistic, predictProbability, type LogisticModel } from './ml-model';

export interface MetaSignal {
  ts: string;
  /** 1차 모델 OOS 확률. */
  probability: number;
  /** 2차 모델 입력(0~1 정규화). */
  features: number[];
  /** 이 신호를 그대로 따랐을 때의 순손익(비용 차감). */
  netPct: number;
  label: 0 | 1;
}

export interface EventRecord {
  date: string; // YYYY-MM-DD
  type: string; // EARNINGS | CAPITAL_RAISE | MATERIAL | OWNERSHIP | LEGAL | OTHER
}

export interface MetaInput {
  symbol: string;
  /** 공시 이벤트 이력(오름차순). 없으면 이벤트 피처는 0 으로 둔다. */
  events?: readonly EventRecord[];
  candles: readonly Candle[];
  timestamps: readonly string[];
  probabilities: readonly number[];
  /** 1차 신호로 인정할 확률 하한(모델별 OOS 90분위 권장). */
  threshold: number;
  horizon: number;
  costRoundTripBps: number;
}

const clamp01 = (value: number): number => Math.max(0, Math.min(1, value));

function smaAt(candles: readonly Candle[], index: number, window: number): number | null {
  if (index < window - 1) return null;
  let sum = 0;
  for (let cursor = index - window + 1; cursor <= index; cursor += 1) sum += candles[cursor].close;
  return sum / window;
}

function atrPctAt(candles: readonly Candle[], index: number, window: number): number | null {
  if (index < window) return null;
  let sum = 0;
  for (let cursor = index - window + 1; cursor <= index; cursor += 1) {
    const bar = candles[cursor];
    const previous = candles[cursor - 1];
    if (!previous || !(bar.close > 0)) return null;
    const trueRange = Math.max(bar.high - bar.low, Math.abs(bar.high - previous.close), Math.abs(bar.low - previous.close));
    sum += (trueRange / bar.close) * 100;
  }
  return sum / window;
}

function volZAt(candles: readonly Candle[], index: number, window: number): number | null {
  if (index < window) return null;
  const volumes = candles.slice(index - window + 1, index + 1).map((bar) => bar.volume);
  const mean = volumes.reduce((a, b) => a + b, 0) / volumes.length;
  const variance = volumes.reduce((sum, value) => sum + (value - mean) ** 2, 0) / volumes.length;
  const std = Math.sqrt(variance);
  if (!(std > 0)) return 0;
  return (volumes.at(-1) as number - mean) / std;
}

/**
 * 1차 OOS 예측을 메타 신호로 변환한다. 신호가 없으면 빈 배열.
 */
export function buildMetaSignals(input: MetaInput): MetaSignal[] {
  const indexByTs = new Map<string, number>();
  input.candles.forEach((candle, index) => indexByTs.set(candle.ts, index));
  const costPct = input.costRoundTripBps / 100;
  const out: MetaSignal[] = [];
  const events = [...(input.events ?? [])].sort((a, b) => (a.date < b.date ? -1 : 1));
  const eventTimes = events.map((event) => ({ ms: Date.parse(`${event.date}T00:00:00Z`), type: event.type }));

  /** 신호 시점 이전(<= 당일) 가장 최근 공시와의 경과일. */
  const daysSinceLastEvent = (signalMs: number, type?: string): number | null => {
    let best: number | null = null;
    for (const event of eventTimes) {
      if (event.ms > signalMs) break;
      if (type && event.type !== type) continue;
      const days = (signalMs - event.ms) / 86_400_000;
      if (best == null || days < best) best = days;
    }
    return best;
  };

  input.timestamps.forEach((ts, order) => {
    const probability = input.probabilities[order];
    if (!Number.isFinite(probability) || probability < input.threshold) return;
    const index = indexByTs.get(ts);
    if (index == null) return;
    const entry = input.candles[index + 1]?.open;
    const exit = input.candles[index + input.horizon]?.close;
    if (!(entry > 0) || !(exit > 0)) return;
    const grossPct = ((exit - entry) / entry) * 100;
    const netPct = grossPct - costPct;
    const atr = atrPctAt(input.candles, index, 14) ?? 2;
    const sma50 = smaAt(input.candles, index, 50);
    const close = input.candles[index].close;
    const distSma50 = sma50 && close > 0 ? ((close - sma50) / sma50) * 100 : 0;
    const volZ = volZAt(input.candles, index, 20) ?? 0;
    const signalMs = Date.parse(ts);
    const lastAny = eventTimes.length ? daysSinceLastEvent(signalMs) : null;
    const lastEarnings = eventTimes.length ? daysSinceLastEvent(signalMs, 'EARNINGS') : null;
    const lastCapital = eventTimes.length ? daysSinceLastEvent(signalMs, 'CAPITAL_RAISE') : null;
    const lastMaterial = eventTimes.length ? daysSinceLastEvent(signalMs, 'MATERIAL') : null;
    out.push({
      ts,
      probability,
      // 2차 피처: 1차 확률 · 변동성 · 추세 이격 · 거래량 서프라이즈
      features: [
        clamp01(probability),
        clamp01(atr / 10),
        clamp01((distSma50 + 20) / 40),
        clamp01((volZ + 3) / 6),
        // 이벤트 피처: 실적·자금조달·중요공시 이후 경과일(짧을수록 1)
        lastEarnings == null ? 0 : clamp01(1 - lastEarnings / 60),
        lastCapital == null ? 0 : clamp01(1 - lastCapital / 90),
        lastMaterial == null ? 0 : clamp01(1 - lastMaterial / 30),
        lastAny == null ? 0 : clamp01(1 - lastAny / 30),
      ],
      netPct,
      label: netPct > 0 ? 1 : 0,
    });
  });
  return out;
}

export interface MetaFilterResult {
  signals: number;
  basePrecision: number | null;
  metaPrecision: number | null;
  baseTrades: number;
  metaTrades: number;
  precisionLift: number | null;
  holdoutAuc: number | null;
  verdict: 'INSUFFICIENT' | 'NO_GAIN' | 'METAFILTER_ADDS';
  reasons: string[];
  note: string;
}

/** 앞 60% 적합 → 뒤 40% 평가(holdout). 2차 임계값은 0.5. */
export function evaluateMetaFilter(
  signals: readonly MetaSignal[],
  options: { fitRatio?: number; minSignals?: number; minTrades?: number; epochs?: number } = {},
): MetaFilterResult {
  const fitRatio = options.fitRatio ?? 0.6;
  const minSignals = options.minSignals ?? 60;
  const minTrades = options.minTrades ?? 20;
  const epochs = options.epochs ?? 220;

  if (signals.length < minSignals) {
    return {
      signals: signals.length,
      basePrecision: null, metaPrecision: null,
      baseTrades: signals.length, metaTrades: 0,
      precisionLift: null, holdoutAuc: null,
      verdict: 'INSUFFICIENT',
      reasons: [`신호 ${signals.length}/${minSignals}건 — 표본 부족`],
      note: '표본이 모자라 메타 필터의 개선 여부를 판정하지 않습니다.',
    };
  }

  const splitIndex = Math.max(1, Math.floor(signals.length * fitRatio));
  const fit = signals.slice(0, splitIndex);
  const holdout = signals.slice(splitIndex);
  if (!fit.length || !holdout.length) {
    return {
      signals: signals.length,
      basePrecision: null, metaPrecision: null,
      baseTrades: signals.length, metaTrades: 0,
      precisionLift: null, holdoutAuc: null,
      verdict: 'INSUFFICIENT',
      reasons: ['학습/평가 구간이 비었습니다'],
      note: '구간이 비어 판정하지 않습니다.',
    };
  }

  const META_FEATURES = ['prob1', 'atrPct', 'distSma50', 'volZ', 'earningsRecency', 'capitalRecency', 'materialRecency', 'anyEventRecency'] as const;
  const trained = trainLogistic(
    fit.map((signal) => ({ x: signal.features, y: signal.label })),
    { featureNames: [...META_FEATURES], epochs, learningRate: 0.3, l2: 0.001 },
  );
  const model: LogisticModel = trained.model;

  const scored = holdout.map((signal) => ({
    signal,
    metaProbability: predictProbability(model, signal.features),
  }));
  const accepted = scored.filter((row) => row.metaProbability >= 0.5);

  const basePrecision = holdout.filter((signal) => signal.label === 1).length / holdout.length;
  const metaPrecision = accepted.length
    ? accepted.filter((row) => row.signal.label === 1).length / accepted.length
    : null;
  // holdout AUC (간단 계산)
  const positives = scored.filter((row) => row.signal.label === 1).length;
  const negatives = scored.length - positives;
  let auc: number | null = null;
  if (positives > 0 && negatives > 0) {
    const sorted = [...scored].sort((a, b) => b.metaProbability - a.metaProbability);
    let rankSum = 0;
    sorted.forEach((row, index) => {
      if (row.signal.label === 1) rankSum += sorted.length - index;
    });
    auc = (rankSum - (positives * (positives + 1)) / 2) / (positives * negatives);
  }

  const precisionLift = metaPrecision == null ? null : metaPrecision - basePrecision;
  const reasons: string[] = [];
  let verdict: MetaFilterResult['verdict'];
  if (accepted.length < minTrades) {
    verdict = 'INSUFFICIENT';
    reasons.push(`통과 신호 ${accepted.length}/${minTrades}건 — 표본 부족`);
  } else if (metaPrecision == null || (precisionLift ?? 0) < 0.05) {
    verdict = 'NO_GAIN';
    reasons.push(`정밀도 ${(basePrecision * 100).toFixed(1)}% → ${((metaPrecision ?? 0) * 100).toFixed(1)}% — 개선 부족`);
  } else {
    verdict = 'METAFILTER_ADDS';
    reasons.push(`정밀도 ${(basePrecision * 100).toFixed(1)}% → ${((metaPrecision ?? 0) * 100).toFixed(1)}% (거래 ${holdout.length}→${accepted.length}건)`);
  }

  return {
    signals: signals.length,
    basePrecision: Math.round(basePrecision * 1000) / 1000,
    metaPrecision: metaPrecision == null ? null : Math.round(metaPrecision * 1000) / 1000,
    baseTrades: holdout.length,
    metaTrades: accepted.length,
    precisionLift: precisionLift == null ? null : Math.round(precisionLift * 1000) / 1000,
    holdoutAuc: auc == null ? null : Math.round(auc * 1000) / 1000,
    verdict,
    reasons,
    note: '메타 필터는 표본을 줄여 정밀도를 올리는 도구입니다. 통과해도 실주문 근거가 아닙니다.',
  };
}
