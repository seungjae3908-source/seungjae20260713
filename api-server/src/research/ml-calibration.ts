/**
 * 확률 캘리브레이션 — "0.8 이라면 실제로 80%가 터져야 한다".
 *
 * 로지스틱 회귀는 순위(AUC)는 좋아도 확률이 과장되는 경우가 많다. 과장된 확률로
 * 임계값을 잡으면 실제 승률이 기대보다 낮아진다(백테스트 기대값 착시).
 *
 * 규칙:
 *  - 보정 파라미터(temperature)는 OOS 예측의 '앞 구간'에서만 적합하고, '뒤 구간'에서 평가한다.
 *    같은 데이터로 맞추고 같은 데이터로 점수를 매기면 보정이 좋아 보이는 착시가 생긴다.
 *  - 표본이 부족하면 null (0 이나 1로 채우지 않는다).
 *  - 결정적 격자 탐색만 쓴다(무작위 없음) — 재현 가능해야 한다.
 */
import { logLoss, brier, expectedCalibrationError } from './ml-evaluate';

export interface CalibrationSplit {
  temperature: number;
  samples: number;
  before: { logLoss: number | null; brier: number | null; ece: number | null };
  after: { logLoss: number | null; brier: number | null; ece: number | null };
}

const TEMPERATURES = [0.5, 0.6, 0.7, 0.8, 0.9, 1, 1.1, 1.25, 1.4, 1.6, 1.8, 2, 2.5, 3] as const;

/** 확률의 로짓을 temperature 로 나눈 뒤 다시 확률로(온도 스케일링). */
export function applyTemperature(probabilities: readonly number[], temperature: number): number[] {
  const t = Number.isFinite(temperature) && temperature > 0 ? temperature : 1;
  return probabilities.map((probability) => {
    const clipped = Math.min(1 - 1e-6, Math.max(1e-6, probability));
    const logit = Math.log(clipped / (1 - clipped)) / t;
    return 1 / (1 + Math.exp(-logit));
  });
}

/** 앞 구간에서 logLoss 를 최소화하는 temperature 를 고른다. */
export function fitTemperature(probabilities: readonly number[], labels: readonly number[]): number {
  if (probabilities.length !== labels.length || probabilities.length < 40) return 1;
  let best = 1;
  let bestLoss = Number.POSITIVE_INFINITY;
  for (const temperature of TEMPERATURES) {
    const scaled = applyTemperature(probabilities, temperature);
    const loss = logLoss(scaled, labels);
    if (loss != null && loss < bestLoss - 1e-12) {
      bestLoss = loss;
      best = temperature;
    }
  }
  return best;
}

/**
 * OOS 예측을 시간순 앞/뒤로 갈라 보정 전·후를 잰다.
 * 앞 60% 로 temperature 를 맞추고, 뒤 40% 에서만 점수를 낸다(정직한 측정).
 */
export function calibrationHoldout(
  probabilities: readonly number[],
  labels: readonly number[],
  options: { fitRatio?: number; minSamples?: number } = {},
): CalibrationSplit | null {
  const minSamples = options.minSamples ?? 200;
  const fitRatio = Math.min(0.9, Math.max(0.3, options.fitRatio ?? 0.6));
  if (probabilities.length !== labels.length || probabilities.length < minSamples) return null;
  const cut = Math.floor(probabilities.length * fitRatio);
  const fitP = probabilities.slice(0, cut);
  const fitY = labels.slice(0, cut);
  const testP = probabilities.slice(cut);
  const testY = labels.slice(cut);
  if (fitP.length < 40 || testP.length < 30) return null;
  const temperature = fitTemperature(fitP, fitY);
  const scaled = applyTemperature(testP, temperature);
  return {
    temperature,
    samples: testP.length,
    before: {
      logLoss: logLoss(testP, testY),
      brier: brier(testP, testY),
      ece: expectedCalibrationError(testP, testY),
    },
    after: {
      logLoss: logLoss(scaled, testY),
      brier: brier(scaled, testY),
      ece: expectedCalibrationError(scaled, testY),
    },
  };
}

/** 사람이 읽는 한 줄. 보정이 나빠졌으면 나빠졌다고 쓴다. */
export function describeCalibration(split: CalibrationSplit | null): string {
  if (!split) return '캘리브레이션 판정 불가(표본 부족)';
  const before = split.before.ece;
  const after = split.after.ece;
  if (before == null || after == null) return `캘리브레이션 판정 불가(구간 부족, T=${split.temperature})`;
  const verdict = after <= before ? '개선' : '개선 없음';
  return `ECE ${before.toFixed(3)} → ${after.toFixed(3)} (${verdict}, T=${split.temperature}, holdout ${split.samples}건)`;
}
