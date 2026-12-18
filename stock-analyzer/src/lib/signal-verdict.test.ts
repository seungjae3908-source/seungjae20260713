import test from 'node:test';
import assert from 'node:assert/strict';
import { signalVerdict } from './signal-verdict.ts';

const base = { signalGrade: 'B' as const, strongSignalEligible: false };
test('규칙 필터를 통과하지 못하면 불합격이다', () => {
  const r = signalVerdict({ ...base, signalQuality: { pass: false, mlFilterActive: false } as never });
  assert.equal(r.verdict, 'FAIL');
});
test('위원회가 차단하면 불합격이다', () => {
  const r = signalVerdict({ ...base, signalQuality: { pass: true, mlFilterActive: false } as never, agentCommittee: { decision: 'BLOCK' } as never });
  assert.equal(r.verdict, 'FAIL');
});
test('규칙은 통과했지만 머신러닝 필터가 없으면 합격이 아니라 미평가다', () => {
  const r = signalVerdict({ ...base, signalGrade: 'B', signalQuality: { pass: true, mlFilterActive: false } as never, agentCommittee: { decision: 'CONSENSUS_SUPPORT' } as never });
  assert.equal(r.verdict, 'UNVERIFIED');
});
test('3중 검증을 모두 통과하면 등급과 무관하게 합격이다', () => {
  const gradeB = signalVerdict({ ...base, signalGrade: 'B', signalQuality: { pass: true, mlFilterActive: true } as never, agentCommittee: { decision: 'CONSENSUS_SUPPORT' } as never });
  assert.equal(gradeB.verdict, 'PASS');
  const pass = signalVerdict({ ...base, signalGrade: 'A', signalQuality: { pass: true, mlFilterActive: true } as never, agentCommittee: { decision: 'CONSENSUS_SUPPORT' } as never });
  assert.equal(pass.verdict, 'PASS');
  const noCommittee = signalVerdict({ ...base, signalGrade: 'A', signalQuality: { pass: true, mlFilterActive: true } as never, agentCommittee: { decision: 'CONTESTED' } as never });
  assert.equal(noCommittee.verdict, 'UNVERIFIED');
});
test('불합격 사유 코드를 한국어 짧은 표현으로 요약한다', () => {
  const r = signalVerdict({
    ...base,
    signalQuality: {
      pass: false,
      mlFilterActive: false,
      reasons: ['VOLUME_WEAK: 거래량 0.39배 < 1.2배.', 'LIQUIDITY_LOW: 거래대금 부족', 'TARGET_UNVERIFIED: 목표가 없음'],
    } as never,
  });
  assert.equal(r.verdict, 'FAIL');
  assert.ok(r.headline.includes('거래량 약함'));
  assert.ok(r.headline.includes('유동성 부족'));
  assert.ok(r.reason.includes('규칙·비용 필터 미통과'));
});
test('위원회 차단과 규칙 미통과를 구분해 표기한다', () => {
  const r = signalVerdict({ ...base, signalQuality: { pass: true, mlFilterActive: false } as never, agentCommittee: { decision: 'BLOCK' } as never });
  assert.equal(r.headline, '위원회 차단');
  const ml = signalVerdict({ ...base, signalQuality: { pass: true, mlFilterActive: false } as never, agentCommittee: { decision: 'CONSENSUS_SUPPORT' } as never });
  assert.equal(ml.headline, 'ML 필터 학습 전');
});
