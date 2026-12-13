/**
 * 평가 지표 — ML 지표는 "거래 성과"가 아니다.
 *
 * AUC/precision 은 "무엇을 골랐는지"만 말한다. 수익률·기대값은 비용표와
 * 실제 체결 증거가 있어야 하고, 이 파일의 숫자를 승격 근거로 쓰지 않는다.
 * null 은 "계산 불가"이며 0 과 다르다(모르는 값을 0으로 적지 않는다).
 */

export function baseRate(labels: readonly number[]): number | null {
  if (!labels.length) return null;
  const positives = labels.reduce((a, b) => a + (b === 1 ? 1 : 0), 0);
  return positives / labels.length;
}

/** 순위 기반 AUC(동점은 평균 순위). 계산 불가면 null. */
export function auc(scores: readonly number[], labels: readonly number[]): number | null {
  if (scores.length !== labels.length || !scores.length) return null;
  const positives = labels.filter((y) => y === 1).length;
  const negatives = labels.length - positives;
  if (!positives || !negatives) return null;

  const order = scores
    .map((score, index) => ({ score, label: labels[index] }))
    .sort((a, b) => a.score - b.score);
  const ranks = new Array(order.length).fill(0);
  let i = 0;
  while (i < order.length) {
    let j = i;
    while (j + 1 < order.length && order[j + 1].score === order[i].score) j += 1;
    const averageRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k += 1) ranks[k] = averageRank;
    i = j + 1;
  }
  let rankSum = 0;
  for (let k = 0; k < order.length; k += 1) if (order[k].label === 1) rankSum += ranks[k];
  return (rankSum - (positives * (positives + 1)) / 2) / (positives * negatives);
}

/** 상위 k개 중 실제 양성 비율. 후보를 k개만 볼 때의 적중률. */
export function precisionAtK(scores: readonly number[], labels: readonly number[], k: number): number | null {
  if (scores.length !== labels.length || !scores.length || k <= 0) return null;
  const top = scores
    .map((score, index) => ({ score, label: labels[index] }))
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.min(k, scores.length));
  if (!top.length) return null;
  return top.reduce((a, row) => a + (row.label === 1 ? 1 : 0), 0) / top.length;
}

/** 기준선(무작위 선택) 대비 몇 배 잘 골랐는가. 1 미만이면 무작위보다 못하다. */
export function liftVsBase(precision: number | null, base: number | null): number | null {
  if (precision == null || base == null || !(base > 0)) return null;
  return precision / base;
}

export function logLoss(probabilities: readonly number[], labels: readonly number[]): number | null {
  if (probabilities.length !== labels.length || !probabilities.length) return null;
  const eps = 1e-12;
  let sum = 0;
  for (let i = 0; i < probabilities.length; i += 1) {
    const p = Math.min(1 - eps, Math.max(eps, probabilities[i]));
    sum += -(labels[i] * Math.log(p) + (1 - labels[i]) * Math.log(1 - p));
  }
  return sum / probabilities.length;
}

export function brier(probabilities: readonly number[], labels: readonly number[]): number | null {
  if (probabilities.length !== labels.length || !probabilities.length) return null;
  let sum = 0;
  for (let i = 0; i < probabilities.length; i += 1) sum += (probabilities[i] - labels[i]) ** 2;
  return sum / probabilities.length;
}

/**
 * ECE(기대 캘리브레이션 오차) — "0.7이라고 말할 때 실제로 70% 맞는가".
 * 확률을 그대로 신뢰하지 않게 만드는 지표다. 표본이 적으면 null.
 */
export function expectedCalibrationError(
  probabilities: readonly number[],
  labels: readonly number[],
  bins = 10,
): number | null {
  if (probabilities.length !== labels.length || probabilities.length < bins * 2) return null;
  const buckets: Array<{ count: number; prob: number; pos: number }> = Array.from({ length: bins }, () => ({
    count: 0,
    prob: 0,
    pos: 0,
  }));
  for (let i = 0; i < probabilities.length; i += 1) {
    const p = Math.min(0.999999, Math.max(0, probabilities[i]));
    const index = Math.min(bins - 1, Math.floor(p * bins));
    buckets[index].count += 1;
    buckets[index].prob += p;
    buckets[index].pos += labels[i];
  }
  let ece = 0;
  for (const bucket of buckets) {
    if (!bucket.count) continue;
    const avgProb = bucket.prob / bucket.count;
    const avgPos = bucket.pos / bucket.count;
    ece += (bucket.count / probabilities.length) * Math.abs(avgProb - avgPos);
  }
  return ece;
}

export interface EvalMetrics {
  samples: number;
  positives: number;
  baseRate: number | null;
  auc: number | null;
  precisionTop10: number | null;
  liftTop10: number | null;
  logLoss: number | null;
  brier: number | null;
  ece: number | null;
}

/** 한 구간(검증/테스트) 평가를 한 번에 계산한다. 표본이 모자란 항목은 null 로 남는다. */
export function evaluatePredictions(
  probabilities: readonly number[],
  labels: readonly number[],
  topK = 10,
): EvalMetrics {
  const base = baseRate(labels);
  const precision = precisionAtK(probabilities, labels, topK);
  return {
    samples: labels.length,
    positives: labels.reduce((a, b) => a + (b === 1 ? 1 : 0), 0),
    baseRate: base,
    auc: auc(probabilities, labels),
    precisionTop10: precision,
    liftTop10: liftVsBase(precision, base),
    logLoss: logLoss(probabilities, labels),
    brier: brier(probabilities, labels),
    ece: expectedCalibrationError(probabilities, labels),
  };
}
