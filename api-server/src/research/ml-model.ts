/**
 * 재현 가능한 로지스틱 회귀 — 외부 ML 라이브러리 없이 결정적으로 학습한다.
 *
 * 왜 직접 구현하는가:
 *  - 학습 결과를 감사하려면 "같은 데이터 → 같은 가중치"가 보장돼야 한다.
 *    (무작위 초기화·셔플 없음, 전량 배치 경사하강, 표준화 파라미터는 학습 구간에서만 계산)
 *  - 모델은 JSON 하나로 저장/해시되어 승격 기록에 그대로 남는다.
 *
 * 이 모델은 확률(0~1)만 낸다. 주문 수량·방향 결정은 승격 게이트를 통과한 전략만 한다.
 */
import { createHash } from 'node:crypto';

export interface TrainingRow {
  x: number[];
  y: number;
  /** 봉 시각(백테스트에서 진입 시점을 맞추는 데 쓴다). */
  ts?: string;
}

export interface LogisticModel {
  version: 1;
  featureNames: string[];
  /** 학습 구간에서만 계산한 표준화 파라미터(검증 구간 누출 방지). */
  mean: number[];
  std: number[];
  weights: number[];
  bias: number;
  trainedAt: string;
  samples: number;
  epochs: number;
  learningRate: number;
  l2: number;
}

export interface TrainOptions {
  featureNames: string[];
  epochs?: number;
  learningRate?: number;
  l2?: number;
  trainedAt?: string;
}

export interface TrainResult {
  model: LogisticModel;
  /** 에폭별 학습 손실(감사·조기 종료 판단용). */
  lossHistory: number[];
}

function assertShape(rows: readonly TrainingRow[], dim: number): void {
  if (!rows.length) throw new Error('ML_TRAIN_NO_ROWS');
  for (const row of rows) {
    if (row.x.length !== dim) throw new Error(`ML_TRAIN_DIM_MISMATCH:${row.x.length}!=${dim}`);
    if (!Number.isFinite(row.y)) throw new Error('ML_TRAIN_LABEL_NOT_FINITE');
  }
}

const sigmoid = (z: number): number => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, z))));

export function trainLogistic(rows: readonly TrainingRow[], options: TrainOptions): TrainResult {
  const dim = options.featureNames.length;
  assertShape(rows, dim);
  const epochs = options.epochs ?? 400;
  const learningRate = options.learningRate ?? 0.15;
  const l2 = options.l2 ?? 0.001;

  const mean = new Array(dim).fill(0);
  const std = new Array(dim).fill(0);
  for (const row of rows) for (let j = 0; j < dim; j += 1) mean[j] += row.x[j];
  for (let j = 0; j < dim; j += 1) mean[j] /= rows.length;
  for (const row of rows) for (let j = 0; j < dim; j += 1) std[j] += (row.x[j] - mean[j]) ** 2;
  for (let j = 0; j < dim; j += 1) {
    std[j] = Math.sqrt(std[j] / rows.length);
    if (!(std[j] > 1e-9)) std[j] = 1; // 상수 피처는 표준화하지 않는다(0 나눗셈 금지)
  }

  const scaled = rows.map((row) => row.x.map((value, j) => (value - mean[j]) / std[j]));
  const weights = new Array(dim).fill(0);
  let bias = 0;
  const lossHistory: number[] = [];

  for (let epoch = 0; epoch < epochs; epoch += 1) {
    const gradW = new Array(dim).fill(0);
    let gradB = 0;
    let loss = 0;
    for (let i = 0; i < scaled.length; i += 1) {
      const x = scaled[i];
      let z = bias;
      for (let j = 0; j < dim; j += 1) z += weights[j] * x[j];
      const p = sigmoid(z);
      const err = p - rows[i].y;
      for (let j = 0; j < dim; j += 1) gradW[j] += err * x[j];
      gradB += err;
      const eps = 1e-12;
      loss += -(rows[i].y * Math.log(p + eps) + (1 - rows[i].y) * Math.log(1 - p + eps));
    }
    const n = scaled.length;
    for (let j = 0; j < dim; j += 1) {
      weights[j] -= learningRate * (gradW[j] / n + l2 * weights[j]);
    }
    bias -= learningRate * (gradB / n);
    if (epoch % 20 === 0 || epoch === epochs - 1) lossHistory.push(loss / n);
  }

  return {
    model: {
      version: 1,
      featureNames: [...options.featureNames],
      mean,
      std,
      weights,
      bias,
      trainedAt: options.trainedAt ?? new Date().toISOString(),
      samples: rows.length,
      epochs,
      learningRate,
      l2,
    },
    lossHistory,
  };
}

export function predictProbability(model: LogisticModel, x: readonly number[]): number {
  if (x.length !== model.weights.length) throw new Error('ML_PREDICT_DIM_MISMATCH');
  let z = model.bias;
  for (let j = 0; j < x.length; j += 1) {
    z += model.weights[j] * ((x[j] - model.mean[j]) / model.std[j]);
  }
  return sigmoid(z);
}

export function predictBatch(model: LogisticModel, rows: readonly { x: number[] }[]): number[] {
  return rows.map((row) => predictProbability(model, row.x));
}

/** 모델 지문 — 승격 기록에 남겨 "어떤 가중치였는지" 되짚을 수 있게 한다. */
export function modelHash(model: LogisticModel): string {
  const canonical = JSON.stringify({
    version: model.version,
    featureNames: model.featureNames,
    mean: model.mean,
    std: model.std,
    weights: model.weights,
    bias: model.bias,
    samples: model.samples,
    epochs: model.epochs,
    learningRate: model.learningRate,
    l2: model.l2,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

/** 가중치 절댓값 순위 — "모델이 무엇을 보고 있는지" 사람이 읽는 용도. */
export function featureImportance(model: LogisticModel): Array<{ feature: string; weight: number }> {
  return model.featureNames
    .map((feature, index) => ({ feature, weight: model.weights[index] }))
    .sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight));
}
