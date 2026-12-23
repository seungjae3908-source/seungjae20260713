import test from 'node:test';
import assert from 'node:assert/strict';
import { signalVerdict } from './signal-verdict.ts';

const base = { signalGrade: 'B' as const, strongSignalEligible: false };

test('계산 점수가 합격 기준을 넘으면 합격이다', () => {
  const r = signalVerdict({ ...base, score: 80, signalQuality: { pass: true, mlFilterActive: false, qualityScore: 71, reasons: [] } as never });
  assert.equal(r.verdict, 'PASS');
  assert.equal(r.score, 81);
  assert.match(r.headline, /계산 81점/);
});

test('AI 필터(ML·위원회)가 없어도 계산식으로 판정한다', () => {
  const pass = signalVerdict({ ...base, score: 82, signalQuality: { pass: true, mlFilterActive: false, qualityScore: 92, reasons: [] } as never, agentCommittee: { decision: 'BLOCK' } as never });
  assert.equal(pass.verdict, 'PASS');
  const watch = signalVerdict({ ...base, score: 50, signalQuality: { pass: true, mlFilterActive: false, qualityScore: 50, reasons: [] } as never, agentCommittee: { decision: 'CONTESTED' } as never });
  assert.equal(watch.verdict, 'UNVERIFIED');
  assert.equal(watch.headline.includes('위원회'), false);
});

test('장 마감은 계산 점수를 감점하지 않는다', () => {
  const r = signalVerdict({
    ...base,
    score: 80,
    signalQuality: { pass: false, mlFilterActive: false, qualityScore: 75, reasons: ['SESSION_CLOSED: 국내주식 정규장 밖입니다.'] } as never,
  });
  assert.equal(r.verdict, 'PASS');
  assert.match(r.headline, /장 마감/);
  assert.equal(r.score, 85);
});

test('거래량 약함 같은 실제 약점은 감점되어 관찰·불합격이 된다', () => {
  const watch = signalVerdict({
    ...base,
    score: 60,
    signalQuality: { pass: false, mlFilterActive: false, qualityScore: 60, reasons: ['VOLUME_WEAK: 거래량 0.4배', 'TARGET_UNVERIFIED: 목표가 없음'] } as never,
  });
  assert.equal(watch.verdict, 'UNVERIFIED');
  assert.equal(watch.score, 52);
  assert.ok(watch.headline.includes('거래량 약함'));

  const fail = signalVerdict({
    ...base,
    score: 40,
    signalQuality: { pass: false, mlFilterActive: false, qualityScore: 25, reasons: ['VOLUME_WEAK: 거래량 0.2배', 'LIQUIDITY_LOW: 거래대금 부족'] } as never,
  });
  assert.equal(fail.verdict, 'FAIL');
  assert.ok(fail.reason.includes('불합격 기준'));
});

test('방향 신호가 없으면 불합격이다', () => {
  const r = signalVerdict({
    ...base,
    score: 90,
    signalQuality: { pass: false, mlFilterActive: false, qualityScore: 90, reasons: ['NO_DIRECTION: 방향 신호가 없습니다.'] } as never,
  });
  assert.equal(r.verdict, 'FAIL');
  assert.match(r.headline, /방향 신호 없음/);
});

test('사유 코드를 한국어 짧은 표현으로 요약한다', () => {
  const r = signalVerdict({
    ...base,
    signalQuality: {
      pass: false,
      mlFilterActive: false,
      qualityScore: 30,
      reasons: ['VOLUME_WEAK: 거래량 부족', 'LIQUIDITY_LOW: 거래대금 부족', 'TARGET_UNVERIFIED: 목표가 없음'],
    } as never,
  });
  assert.equal(r.verdict, 'FAIL');
  assert.ok(r.headline.includes('거래량 약함'));
  assert.ok(r.headline.includes('유동성 부족'));
  assert.ok(r.reason.includes('감점 사유'));
});
