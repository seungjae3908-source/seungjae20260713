/**
 * ML 모델 레지스트리 + 승격 게이트.
 *
 * 이 게이트가 막는 것:
 *  - 표본 부족(합성/짧은 기간) 모델이 "검증됨"으로 승격되는 것
 *  - 폴드 1~2개, OOS AUC 0.5 근처, 무작위보다 못 고르는 모델
 *  - ML 점수를 곧바로 실주문 근거로 쓰는 것
 *
 * verdict 는 SHADOW_READY(관찰용) 이상으로 올라가지 않는다. 실주문은 별도 전략 승격
 * (evaluatePromotion: 모의 100건·14일·OOS·MDD)을 통과해야 하며, ML 만으로는 불가능하다.
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';

export type MlVerdict = 'SHADOW_READY' | 'REJECTED' | 'INSUFFICIENT';

export interface MlGateConfig {
  minSamples: number;
  minFolds: number;
  minPooledAuc: number;
  minWorstFoldAuc: number;
  minLift: number;
}

export const DEFAULT_ML_GATE: MlGateConfig = {
  minSamples: 500,
  minFolds: 3,
  minPooledAuc: 0.55,
  minWorstFoldAuc: 0.5,
  minLift: 1.2,
};

export interface MlModelRecord {
  id: string;
  createdAt: string;
  market: string;
  /** long = 상승 후보 모델, short = 하락 후보 모델. */
  direction?: 'long' | 'short';
  /** 레이블 방식(surge=전방 이동, triple=3중 장벽). */
  labelMode?: 'surge' | 'triple';
  timeframe: string;
  symbol: string;
  dataStart: string | null;
  dataEnd: string | null;
  featureNames: string[];
  modelHash: string;
  samples: number;
  folds: number;
  pooledAuc: number | null;
  worstFoldAuc: number | null;
  pooledLiftTop10: number | null;
  baseRate: number | null;
  positiveFolds: number;
  verdict: MlVerdict;
  reasons: string[];
  /** 화면·보고에 반드시 함께 나가는 문장. */
  disclaimer: string;
  /** 앙상블(피처 블록별 모델 평균) 사용 여부와 성능 비교. */
  ensemble?: { blocks: number; pooledAuc: number | null; singleModelAuc: number | null };
  /** OOS 확률 캘리브레이션(온도 스케일링) — 앞 구간 적합, 뒤 구간 평가. */
  calibration?: {
    temperature: number;
    samples: number;
    before: { logLoss: number | null; brier: number | null; ece: number | null };
    after: { logLoss: number | null; brier: number | null; ece: number | null };
  } | null;
  /** 비용 반영 OOS 백테스트 요약 — "이 점수가 돈이 되는가"의 관측값. */
  backtest?: MlBacktestSummary | null;
}

export interface MlBacktestSummary {
  direction?: 'long' | 'short';
  marketKey: string;
  costBps: number;
  costApproved: boolean;
  horizon: number;
  chosenThreshold: number | null;
  trades: number;
  winRate: number | null;
  avgGrossPct: number | null;
  expectancyPct: number | null;
  profitFactor: number | null;
  maxDrawdownPct: number | null;
  verdict: 'INSUFFICIENT' | 'NO_EDGE' | 'COST_DOMINATED' | 'OBSERVATION_ONLY';
  sweep: Array<{
    threshold: number;
    trades: number;
    winRate: number | null;
    expectancyPct: number | null;
    profitFactor: number | null;
    maxDrawdownPct: number | null;
    verdict: string;
  }>;
  at: string;
}

export const ML_DISCLAIMER =
  'ML 점수는 후보 순위일 뿐입니다. 수익 보장도, 주문 지시도 아니며, 실주문은 별도 승격 게이트를 통과한 전략만 합니다.';

export interface MlGateInput {
  samples: number;
  folds: number;
  pooledAuc: number | null;
  worstFoldAuc: number | null;
  pooledLiftTop10: number | null;
  featureCount: number;
}

export function evaluateMlGate(
  input: MlGateInput,
  config: MlGateConfig = DEFAULT_ML_GATE,
): { verdict: MlVerdict; reasons: string[] } {
  const reasons: string[] = [];
  const num = (value: number | null): value is number => typeof value === 'number' && Number.isFinite(value);

  // 검증 자체가 불가능한 경우는 "떨어졌다(REJECTED)"가 아니라 "판정 불가(INSUFFICIENT)"다.
  // 검증하지 못한 모델을 탈락시켰다고 말하면 기록이 거짓이 된다.
  const blocking: string[] = [];
  if (input.samples < config.minSamples) blocking.push(`INSUFFICIENT_SAMPLES(${input.samples}<${config.minSamples})`);
  if (input.folds < config.minFolds) blocking.push(`INSUFFICIENT_FOLDS(${input.folds}<${config.minFolds})`);
  if (input.featureCount <= 0) blocking.push('INSUFFICIENT_FEATURES');
  if (blocking.length > 0) return { verdict: 'INSUFFICIENT', reasons: blocking };

  if (!num(input.pooledAuc)) reasons.push('NO_POOLED_AUC');
  else if (input.pooledAuc < config.minPooledAuc) reasons.push(`POOLED_AUC_LOW(${input.pooledAuc.toFixed(3)})`);
  if (!num(input.worstFoldAuc)) reasons.push('NO_FOLD_AUC');
  else if (input.worstFoldAuc < config.minWorstFoldAuc) reasons.push(`FOLD_AUC_LOW(${input.worstFoldAuc.toFixed(3)})`);
  if (!num(input.pooledLiftTop10)) reasons.push('NO_LIFT');
  else if (input.pooledLiftTop10 < config.minLift) reasons.push(`LIFT_LOW(${input.pooledLiftTop10.toFixed(2)})`);
  if (input.featureCount <= 0) reasons.push('NO_FEATURES');

  if (reasons.length === 0) return { verdict: 'SHADOW_READY', reasons: [] };
  return { verdict: 'REJECTED', reasons };
}

export function buildRecord(input: {
  market: string;
  direction?: 'long' | 'short';
  labelMode?: 'surge' | 'triple';
  timeframe: string;
  symbol: string;
  dataStart: string | null;
  dataEnd: string | null;
  featureNames: string[];
  modelHash: string;
  samples: number;
  folds: number;
  pooledAuc: number | null;
  worstFoldAuc: number | null;
  pooledLiftTop10: number | null;
  baseRate: number | null;
  positiveFolds: number;
  createdAt?: string;
  ensemble?: MlModelRecord['ensemble'];
  calibration?: MlModelRecord['calibration'];
  backtest?: MlModelRecord['backtest'];
}): MlModelRecord {
  const createdAt = input.createdAt ?? new Date().toISOString();
  const gate = evaluateMlGate({
    samples: input.samples,
    folds: input.folds,
    pooledAuc: input.pooledAuc,
    worstFoldAuc: input.worstFoldAuc,
    pooledLiftTop10: input.pooledLiftTop10,
    featureCount: input.featureNames.length,
  });
  return {
    id: `${input.market}:${input.timeframe}:${input.symbol}:${input.direction ?? 'long'}:${input.modelHash.slice(0, 12)}`,
    direction: input.direction ?? 'long',
    labelMode: input.labelMode ?? 'surge',
    createdAt,
    market: input.market,
    timeframe: input.timeframe,
    symbol: input.symbol,
    dataStart: input.dataStart,
    dataEnd: input.dataEnd,
    featureNames: input.featureNames,
    modelHash: input.modelHash,
    samples: input.samples,
    folds: input.folds,
    pooledAuc: input.pooledAuc,
    worstFoldAuc: input.worstFoldAuc,
    pooledLiftTop10: input.pooledLiftTop10,
    baseRate: input.baseRate,
    positiveFolds: input.positiveFolds,
    verdict: gate.verdict,
    reasons: gate.reasons,
    disclaimer: ML_DISCLAIMER,
    ensemble: input.ensemble,
    calibration: input.calibration ?? null,
    backtest: input.backtest ?? null,
  };
}

/** append-only 기록 — 같은 모델도 실행 시각이 다르면 새 줄로 남는다(덮어쓰지 않는다). */
export async function appendMlRecord(filePath: string, record: MlModelRecord): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await appendFile(filePath, `${JSON.stringify(record)}\n`, 'utf8');
}

export async function readMlRecords(filePath: string): Promise<MlModelRecord[]> {
  let text = '';
  try {
    text = await readFile(filePath, 'utf8');
  } catch {
    return [];
  }
  const out: MlModelRecord[] = [];
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as MlModelRecord;
      if (parsed && typeof parsed.id === 'string') out.push(parsed);
    } catch {
      // 깨진 줄은 버리지 않고 조용히 건너뛴다(기록 전체를 잃지 않게).
    }
  }
  return out;
}

/** 최신 1건(심볼·시장·시간봉 기준). 없으면 null — 0으로 대체하지 않는다. */
export function latestRecord(
  records: readonly MlModelRecord[],
  filter: { market?: string; timeframe?: string; symbol?: string },
): MlModelRecord | null {
  const matched = records.filter((record) => (
    (filter.market == null || record.market === filter.market)
    && (filter.timeframe == null || record.timeframe === filter.timeframe)
    && (filter.symbol == null || record.symbol === filter.symbol)
  ));
  if (!matched.length) return null;
  return matched.reduce((a, b) => (a.createdAt >= b.createdAt ? a : b));
}
