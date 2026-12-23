import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateMlPromotion, ML_PROMOTION_POLICY } from './ml-promotion-policy';

test('ML 메타 필터는 표본·OOS·보정·워크포워드 기준을 모두 통과해야 paper 검증 후보가 된다', () => {
  const ok = evaluateMlPromotion({
    trainSamples: 600, oosSamples: 300, oosMeanNetPct: 0.4, oosT: 2.5, positiveDayPct: 56,
    calibrationEce: 0.02, calibrationSamples: 300, purgedWalkForward: true, costModelApplied: true,
  });
  assert.equal(ok.eligibleForPaper, true, ok.reasons.join(','));
  assert.equal(ok.executionAuthority, 'NONE');
  assert.equal(ML_PROMOTION_POLICY.autoPromotion, false);

  const few = evaluateMlPromotion({
    trainSamples: 40, oosSamples: 20, oosMeanNetPct: 1, oosT: 3, positiveDayPct: 60,
    calibrationEce: 0.01, calibrationSamples: 20, purgedWalkForward: true, costModelApplied: true,
  });
  assert.equal(few.eligibleForPaper, false);
  assert.ok(few.reasons.includes('TRAIN_SAMPLES_LT_300'));
  assert.ok(few.reasons.includes('OOS_SAMPLES_LT_200'));
  assert.ok(few.reasons.includes('CALIBRATION_SAMPLES_INSUFFICIENT'));
});
