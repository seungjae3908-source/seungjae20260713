/**
 * ML 학습 파이프라인 — 봉 데이터 → 피처 → 워크포워드 → 게이트 → 레지스트리 기록.
 *
 * 이 파이프라인의 산출물은 "후보 순위 모델"이다. 실주문 경로와 분리돼 있고,
 * 기록에는 항상 DISCLAIMER 와 함께 어떤 데이터 구간·피처·가중치 해시였는지 남는다.
 */
import type { Candle } from './ml-split';
import { buildFeatureMatrix, labeledRows, FEATURE_NAMES, type FeatureOptions } from './ml-features';
import { runWalkForward } from './ml-walkforward';
import { featureImportance, modelHash, type LogisticModel } from './ml-model';
import { buildRecord, type MlModelRecord } from './ml-registry';

export interface TrainModelInput {
  market: string;
  timeframe: string;
  symbol: string;
  candles: readonly Candle[];
  featureOptions?: Partial<FeatureOptions>;
  epochs?: number;
  learningRate?: number;
  l2?: number;
}

export interface TrainModelResult {
  record: MlModelRecord;
  /** 마지막 폴드 모델(추론 후보). 게이트를 통과하지 못해도 값은 남긴다(투명성). */
  model: LogisticModel | null;
  /** 모델이 크게 보는 피처 상위 5개 — 사람이 읽는 설명. */
  topFeatures: Array<{ feature: string; weight: number }>;
  folds: Array<{
    index: number;
    trainSamples: number;
    testSamples: number;
    auc: number | null;
    precisionTop10: number | null;
    liftTop10: number | null;
  }>;
  /** 학습에 실제로 쓴 행 수(피처 계산 가능 + 레이블 확정). */
  usableRows: number;
}

export function trainModel(input: TrainModelInput): TrainModelResult {
  const rows = buildFeatureMatrix(input.candles, input.featureOptions);
  const supervised = labeledRows(rows).map((row) => ({ x: row.x, y: row.y }));

  if (!supervised.length) {
    // 데이터가 모자라면 "학습했음"이라고 말하지 않는다.
    const empty = buildRecord({
      market: input.market,
      timeframe: input.timeframe,
      symbol: input.symbol,
      dataStart: input.candles[0]?.ts ?? null,
      dataEnd: input.candles.at(-1)?.ts ?? null,
      featureNames: [...FEATURE_NAMES],
      modelHash: '',
      samples: 0,
      folds: 0,
      pooledAuc: null,
      worstFoldAuc: null,
      pooledLiftTop10: null,
      baseRate: null,
      positiveFolds: 0,
    });
    return { record: empty, model: null, topFeatures: [], folds: [], usableRows: 0 };
  }

  const walk = runWalkForward(supervised, FEATURE_NAMES, {
    folds: 4,
    minTrain: Math.max(80, Math.floor(supervised.length * 0.4)),
    embargo: (input.featureOptions?.horizon ?? 12),
    epochs: input.epochs,
    learningRate: input.learningRate,
    l2: input.l2,
  });

  const model = walk.finalModel;
  const record = buildRecord({
    market: input.market,
    timeframe: input.timeframe,
    symbol: input.symbol,
    dataStart: input.candles[0]?.ts ?? null,
    dataEnd: input.candles.at(-1)?.ts ?? null,
    featureNames: [...FEATURE_NAMES],
    modelHash: model ? modelHash(model) : '',
    samples: walk.aggregate.pooledSamples,
    folds: walk.aggregate.folds,
    pooledAuc: walk.aggregate.pooledAuc,
    worstFoldAuc: walk.aggregate.worstAuc,
    pooledLiftTop10: walk.aggregate.pooledLiftTop10,
    baseRate: walk.aggregate.pooledBaseRate,
    positiveFolds: walk.aggregate.positiveFolds,
  });

  return {
    record,
    model,
    topFeatures: model ? featureImportance(model).slice(0, 5) : [],
    folds: walk.folds.map((fold) => ({
      index: fold.index,
      trainSamples: fold.trainSamples,
      testSamples: fold.testSamples,
      auc: fold.metrics.auc,
      precisionTop10: fold.metrics.precisionTop10,
      liftTop10: fold.metrics.liftTop10,
    })),
    usableRows: supervised.length,
  };
}
