/**
 * ML 메타 필터 승격 게이트 (2026-12-23).
 *
 * 실행 평면(자동매매)은 규칙 전용이다. ML은 연구 평면에서만 돌고,
 * 아래 기준을 모두 만족한 모델만 "후보 필터"로 paper 병행 검증에 올릴 수 있다.
 * 자동 채택·실주문 권한은 없다(executionAuthority: NONE).
 */
export const ML_PROMOTION_POLICY = Object.freeze({
  minTrainSamples: 300,
  minOosSamples: 200,
  minOosMeanNetPct: 0,
  minOosT: 2,
  minPositiveDayPct: 50,
  maxCalibrationEce: 0.05,
  minCalibrationSamples: 200,
  requirePurgedWalkForward: true,
  requireCostModel: true,
  autoPromotion: false,
  executionAuthority: 'NONE' as const,
});

export type MlPromotionEvidence = Readonly<{
  trainSamples: number;
  oosSamples: number;
  oosMeanNetPct: number | null;
  oosT: number | null;
  positiveDayPct: number | null;
  calibrationEce: number | null;
  calibrationSamples: number | null;
  purgedWalkForward: boolean;
  costModelApplied: boolean;
}>;

export type MlPromotionDecision = Readonly<{
  eligibleForPaper: boolean;
  reasons: string[];
  executionAuthority: 'NONE';
}>;

export function evaluateMlPromotion(evidence: MlPromotionEvidence): MlPromotionDecision {
  const p = ML_PROMOTION_POLICY;
  const reasons: string[] = [];
  if (!(evidence.trainSamples >= p.minTrainSamples)) reasons.push(`TRAIN_SAMPLES_LT_${p.minTrainSamples}`);
  if (!(evidence.oosSamples >= p.minOosSamples)) reasons.push(`OOS_SAMPLES_LT_${p.minOosSamples}`);
  if (evidence.oosMeanNetPct == null || !(evidence.oosMeanNetPct > p.minOosMeanNetPct)) reasons.push('OOS_NET_NOT_POSITIVE_AFTER_COST');
  if (evidence.oosT == null || !(evidence.oosT >= p.minOosT)) reasons.push(`OOS_T_LT_${p.minOosT}`);
  if (evidence.positiveDayPct == null || !(evidence.positiveDayPct >= p.minPositiveDayPct)) reasons.push(`POS_DAY_LT_${p.minPositiveDayPct}`);
  if (evidence.calibrationSamples == null || !(evidence.calibrationSamples >= p.minCalibrationSamples)) reasons.push('CALIBRATION_SAMPLES_INSUFFICIENT');
  if (evidence.calibrationEce == null || !(evidence.calibrationEce <= p.maxCalibrationEce)) reasons.push(`CALIBRATION_ECE_GT_${p.maxCalibrationEce}`);
  if (p.requirePurgedWalkForward && !evidence.purgedWalkForward) reasons.push('PURGED_WALKFORWARD_REQUIRED');
  if (p.requireCostModel && !evidence.costModelApplied) reasons.push('COST_MODEL_REQUIRED');
  return { eligibleForPaper: reasons.length === 0, reasons, executionAuthority: 'NONE' };
}
