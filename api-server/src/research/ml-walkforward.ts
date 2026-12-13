/**
 * 워크포워드 검증 — 시간 순서를 절대 섞지 않는다.
 *
 * 규칙:
 *  - 학습 구간은 항상 테스트 구간보다 과거다(확장 윈도우).
 *  - 학습 끝과 테스트 시작 사이에 embargo(봉 개수)를 비운다. 레이블이 horizon 봉 앞을
 *    내다보므로, 이 간격이 없으면 미래 정보가 학습에 새어 들어간다(누출).
 *  - 폴드는 최소 3개. 3개 미만이면 "검증 불충분"이며 통과가 아니다.
 */
import { trainLogistic, predictBatch, modelHash, type LogisticModel, type TrainingRow } from './ml-model';
import { evaluatePredictions, type EvalMetrics } from './ml-evaluate';

export interface FoldSpec {
  index: number;
  trainStart: number;
  trainEnd: number;
  testStart: number;
  testEnd: number;
}

export interface WalkForwardOptions {
  folds?: number;
  minTrain?: number;
  /** 레이블 지평과 같거나 크게 둔다(누출 차단). */
  embargo?: number;
}

export function buildWalkForwardFolds(n: number, options: WalkForwardOptions = {}): FoldSpec[] {
  const folds = options.folds ?? 4;
  const minTrain = options.minTrain ?? 120;
  const embargo = options.embargo ?? 12;
  const usable = n - minTrain - embargo;
  if (folds < 1 || usable < folds) return [];
  const testSize = Math.floor(usable / folds);
  if (testSize < 5) return [];

  const specs: FoldSpec[] = [];
  for (let k = 0; k < folds; k += 1) {
    const testStart = minTrain + embargo + k * testSize;
    const testEnd = k === folds - 1 ? n : testStart + testSize;
    specs.push({ index: k, trainStart: 0, trainEnd: testStart - embargo, testStart, testEnd });
  }
  return specs;
}

export interface FoldResult {
  index: number;
  trainSamples: number;
  testSamples: number;
  metrics: EvalMetrics;
  modelHash: string;
}

export interface WalkForwardResult {
  folds: FoldResult[];
  aggregate: {
    folds: number;
    /** 폴드별 AUC 평균(계산 가능한 폴드만). */
    meanAuc: number | null;
    worstAuc: number | null;
    /** 모든 폴드의 테스트 예측을 합친 OOS AUC. */
    pooledAuc: number | null;
    pooledPrecisionTop10: number | null;
    pooledLiftTop10: number | null;
    pooledBaseRate: number | null;
    pooledSamples: number;
    positiveFolds: number;
  };
  /** 마지막 폴드 모델(전체 확장 윈도우로 재학습한 최종 후보). */
  finalModel: LogisticModel | null;
  lossHistory: number[];
}

export function runWalkForward(
  rows: readonly TrainingRow[],
  featureNames: readonly string[],
  options: WalkForwardOptions & { epochs?: number; learningRate?: number; l2?: number } = {},
): WalkForwardResult {
  const specs = buildWalkForwardFolds(rows.length, options);
  const folds: FoldResult[] = [];
  const pooledScores: number[] = [];
  const pooledLabels: number[] = [];
  let finalModel: LogisticModel | null = null;
  let lossHistory: number[] = [];

  for (const spec of specs) {
    const train = rows.slice(spec.trainStart, spec.trainEnd);
    const test = rows.slice(spec.testStart, spec.testEnd);
    if (train.length < 20 || test.length < 5) continue;
    const { model, lossHistory: history } = trainLogistic(train, {
      featureNames: [...featureNames],
      epochs: options.epochs,
      learningRate: options.learningRate,
      l2: options.l2,
    });
    const probabilities = predictBatch(model, test);
    const labels = test.map((row) => row.y);
    pooledScores.push(...probabilities);
    pooledLabels.push(...labels);
    folds.push({
      index: spec.index,
      trainSamples: train.length,
      testSamples: test.length,
      metrics: evaluatePredictions(probabilities, labels, 10),
      modelHash: modelHash(model),
    });
    finalModel = model;
    lossHistory = history;
  }

  const usableAuc = folds.map((fold) => fold.metrics.auc).filter((value): value is number => value != null);
  const pooled = evaluatePredictions(pooledScores, pooledLabels, 10);

  return {
    folds,
    aggregate: {
      folds: folds.length,
      meanAuc: usableAuc.length ? usableAuc.reduce((a, b) => a + b, 0) / usableAuc.length : null,
      worstAuc: usableAuc.length ? Math.min(...usableAuc) : null,
      pooledAuc: pooled.auc,
      pooledPrecisionTop10: pooled.precisionTop10,
      pooledLiftTop10: pooled.liftTop10,
      pooledBaseRate: pooled.baseRate,
      pooledSamples: pooled.samples,
      positiveFolds: usableAuc.filter((value) => value > 0.5).length,
    },
    finalModel,
    lossHistory,
  };
}
