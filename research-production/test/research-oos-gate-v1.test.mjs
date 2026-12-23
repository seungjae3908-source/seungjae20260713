// 6번 항목: OOS/paper-forward 승격 게이트 기준 고정(권장값 승인).
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  OOS_GATE_DEFAULTS_V1,
  RESEARCH_OOS_GATE_CONTRACT_V1,
  evaluateOosGateV1,
  summarizePaperForwardV1,
} from '../src/research-oos-gate-v1.mjs';

const weeks = (n, value = 1) => Array.from({ length: n }, (_, index) => ({ weekStartIso: `2026-11-${String(index + 1).padStart(2, '0')}`, netReturnPct: value }));

const GOOD = Object.freeze({
  oosMonths: 6,
  walkForwardFolds: 3,
  trades: 120,
  pbo: 0.42,
  deflatedSharpe: 0.35,
  maxDrawdownPct: 9.5,
  costsApplied: true,
  dataLeakageFlags: [],
  paperForwardWeeks: weeks(3),
});

test('권장 기준이 상수로 고정되어 있다', () => {
  assert.equal(RESEARCH_OOS_GATE_CONTRACT_V1, 'RESEARCH_OOS_GATE_V1');
  assert.deepEqual({ ...OOS_GATE_DEFAULTS_V1 }, {
    oosMonths: 6, walkForwardFolds: 3, minTrades: 100, maxPbo: 0.5,
    minDeflatedSharpe: 0, paperForwardWeeks: 2, maxDrawdownPct: 15,
  });
});

test('모든 기준을 만족하면 PASS 이고 승격 가능 표시가 붙는다(집행 권한 없음)', () => {
  const result = evaluateOosGateV1({ evidence: GOOD });
  assert.equal(result.state, 'PASS');
  assert.equal(result.promotable, true);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.executionAuthority, 'NONE');
  assert.equal(result.liveTrading, false);
});

test('값이 누락되면 0으로 대체하지 않고 INSUFFICIENT 로 남긴다', () => {
  const result = evaluateOosGateV1({ evidence: { ...GOOD, pbo: null, trades: undefined } });
  assert.equal(result.state, 'INSUFFICIENT');
  assert.equal(result.promotable, false);
  assert.ok(result.reasons.includes('FIELD_MISSING:pbo'));
  assert.ok(result.reasons.includes('FIELD_MISSING:trades'));
});

test('비용 미반영은 FAIL 이다(수치가 좋아도 승격 불가)', () => {
  const result = evaluateOosGateV1({ evidence: { ...GOOD, costsApplied: false } });
  assert.equal(result.state, 'FAIL');
  assert.ok(result.reasons.includes('COSTS_NOT_APPLIED'));
});

test('데이터 누설 플래그가 있으면 다른 수치와 무관하게 FAIL', () => {
  const result = evaluateOosGateV1({ evidence: { ...GOOD, dataLeakageFlags: ['FUTURE_RETURN_IN_FEATURE'] } });
  assert.equal(result.state, 'FAIL');
  assert.ok(result.reasons.some((reason) => reason.startsWith('DATA_LEAKAGE:')));
});

test('OOS 기간·폴드·표본·PBO·샤프·낙폭 기준 미달을 각각 잡는다', () => {
  assert.equal(evaluateOosGateV1({ evidence: { ...GOOD, oosMonths: 3 } }).state, 'FAIL');
  assert.equal(evaluateOosGateV1({ evidence: { ...GOOD, walkForwardFolds: 2 } }).state, 'FAIL');
  assert.equal(evaluateOosGateV1({ evidence: { ...GOOD, trades: 99 } }).state, 'FAIL');
  assert.equal(evaluateOosGateV1({ evidence: { ...GOOD, pbo: 0.51 } }).state, 'FAIL');
  assert.equal(evaluateOosGateV1({ evidence: { ...GOOD, deflatedSharpe: 0 } }).state, 'FAIL');
  assert.equal(evaluateOosGateV1({ evidence: { ...GOOD, maxDrawdownPct: 15.1 } }).state, 'FAIL');
});

test('경계값은 통과한다(6개월/3폴드/100건/PBO 0.5/낙폭 15%)', () => {
  const result = evaluateOosGateV1({
    evidence: { ...GOOD, oosMonths: 6, walkForwardFolds: 3, trades: 100, pbo: 0.5, maxDrawdownPct: 15, deflatedSharpe: 0.0001, paperForwardWeeks: weeks(2) },
  });
  assert.equal(result.state, 'PASS');
});

test('paper-forward 2주 연속 양수가 없으면 INSUFFICIENT', () => {
  const result = evaluateOosGateV1({ evidence: { ...GOOD, paperForwardWeeks: [{ netReturnPct: 1 }, { netReturnPct: -0.2 }, { netReturnPct: 0.4 }] } });
  assert.equal(result.state, 'INSUFFICIENT');
  assert.ok(result.reasons.some((reason) => reason.startsWith('PAPER_FORWARD_STREAK_SHORT')));
});

test('paper-forward 주간 값이 비어 있으면 끊김으로 계산한다', () => {
  const result = evaluateOosGateV1({ evidence: { ...GOOD, paperForwardWeeks: [{ netReturnPct: 1 }, { netReturnPct: null }, { netReturnPct: 1 }, { netReturnPct: 1 }] } });
  assert.equal(result.state, 'INSUFFICIENT');
  assert.ok(result.reasons.some((reason) => reason.startsWith('PAPER_FORWARD_INCOMPLETE_WEEKS')));
});

test('summarizePaperForward 는 최장 연속 양수 주를 계산한다', () => {
  assert.deepEqual({ ...summarizePaperForwardV1([{ netReturnPct: 1 }, { netReturnPct: 2 }, { netReturnPct: -1 }, { netReturnPct: 3 }]) }, {
    bestConsecutivePositiveWeeks: 2, evaluatedWeeks: 4, incompleteWeeks: 0,
  });
  assert.equal(summarizePaperForwardV1([{ netPnlKrw: 1000 }, { netPnlKrw: 1 }]).bestConsecutivePositiveWeeks, 2);
});

test('증거 객체가 아니면 조용히 통과시키지 않고 예외를 던진다', () => {
  assert.throws(() => evaluateOosGateV1({ evidence: null }), /OOS_EVIDENCE_INVALID/u);
  assert.throws(() => evaluateOosGateV1({ evidence: [] }), /OOS_EVIDENCE_INVALID/u);
});
