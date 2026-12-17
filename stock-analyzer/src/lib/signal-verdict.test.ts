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
