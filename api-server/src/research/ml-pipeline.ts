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
import { calibrationHoldout, describeCalibration, type CalibrationSplit } from './ml-calibration';

export interface TrainModelInput {
  market: string;
  /** 롱/숏 모델 구분. 기록에 남겨 화면·백테스트가 같은 방향을 쓴다. */
  direction?: 'long' | 'short';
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
  /** 폴드 테스트(진짜 OOS) 예측 — 비용 백테스트 입력. */
  oos: { timestamps: string[]; probabilities: number[]; labels: number[] };
  /** 확률 캘리브레이션(앞 구간 적합 → 뒤 구간 평가). 표본 부족이면 null. */
  calibration: CalibrationSplit | null;
  /** 사람이 읽는 캘리브레이션 한 줄. */
  calibrationNote: string;
}

/**
 * 피처 블록 — 성격이 다른 세 축을 따로 학습해 평균한다.
 * 한 축(예: 거래량 급증)이 특정 구간에서 무의미해져도 다른 축이 버틴다.
 */
export const FEATURE_BLOCKS = [
  { name: 'trend', indices: pickIndices(['ret1', 'ret3', 'ret5', 'roc20', 'rsi14', 'rsiSlope', 'macdHist', 'distSma20', 'distSma60', 'sma20Slope', 'upStreak']) },
  { name: 'flow', indices: pickIndices(['vol10', 'volZ20', 'volTrend', 'vwapDist20', 'bodyPct', 'gapPct']) },
  { name: 'risk', indices: pickIndices(['atrPct', 'rangeExp', 'rangePos', 'drawdown60', 'distHigh60', 'downVol']) },
] as const;

function pickIndices(names: readonly string[]): number[] {
  return names
    .map((name) => (FEATURE_NAMES as readonly string[]).indexOf(name))
    .filter((index) => index >= 0);
}

export function trainModel(input: TrainModelInput): TrainModelResult {
  const direction = input.direction ?? 'long';
  const labelMode = input.featureOptions?.labelMode ?? 'surge';
  const rows = buildFeatureMatrix(input.candles, { ...input.featureOptions, direction });
  const supervised = labeledRows(rows).map((row) => ({ x: row.x, y: row.y, ts: row.ts }));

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
    return {
      record: empty,
      model: null,
      topFeatures: [],
      folds: [],
      usableRows: 0,
      oos: { timestamps: [], probabilities: [], labels: [] },
      calibration: null,
      calibrationNote: describeCalibration(null),
    };
  }

  const walk = runWalkForward(supervised, FEATURE_NAMES, {
    folds: 4,
    minTrain: Math.max(80, Math.floor(supervised.length * 0.4)),
    embargo: (input.featureOptions?.horizon ?? 12),
    epochs: input.epochs,
    learningRate: input.learningRate,
    l2: input.l2,
    blocks: FEATURE_BLOCKS,
  });

  const calibration: CalibrationSplit | null = calibrationHoldout(
    walk.aggregate.pooledProbabilities,
    walk.aggregate.pooledLabels,
  );

  const model = walk.finalModel;
  const record = buildRecord({
    market: input.market,
    direction,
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
    ensemble: {
      blocks: walk.aggregate.blockCount,
      pooledAuc: walk.aggregate.pooledAuc,
      singleModelAuc: walk.aggregate.singleModelAuc,
    },
    calibration,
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
    oos: {
      timestamps: walk.aggregate.pooledTimestamps,
      probabilities: walk.aggregate.pooledProbabilities,
      labels: walk.aggregate.pooledLabels,
    },
    calibration,
    calibrationNote: describeCalibration(calibration),
  };
}
