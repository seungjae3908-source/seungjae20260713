import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateCardCalcVerdict, calcVerdictAlertsAllowed } from './scanner-calc-verdict';

function card(quality: { pass: boolean; qualityScore?: number; reasons?: string[] }, score = 70) {
  return { score, signalQuality: { pass: quality.pass, qualityScore: quality.qualityScore, reasons: quality.reasons ?? [] } } as never;
}

test('계산 점수 65 이상이면 위원회/ML 없이도 합격한다', () => {
  const result = evaluateCardCalcVerdict(card({ pass: false, qualityScore: 75, reasons: ['COMMITTEE: 의견 분열'] }));
  assert.equal(result.verdict, 'PASS');
  assert.ok(result.score >= 65);
});

test('장 마감 사유는 감점하지 않는다', () => {
  const result = evaluateCardCalcVerdict(card({ pass: false, qualityScore: 75, reasons: ['SESSION_CLOSED: 장 마감'] }));
  assert.equal(result.verdict, 'PASS');
  assert.equal(calcVerdictAlertsAllowed(result.codes), false);
});

test('고시간봉 역배열·거래량 약함·유동성 부족은 감점되어 불합격', () => {
  const result = evaluateCardCalcVerdict(card({ pass: false, qualityScore: 40, reasons: ['HTF_NOT_ALIGNED', 'VOLUME_WEAK', 'LIQUIDITY_LOW'] }, 40));
  assert.equal(result.verdict, 'FAIL');
});

test('방향 신호 없음은 즉시 불합격', () => {
  const result = evaluateCardCalcVerdict(card({ pass: true, qualityScore: 95, reasons: ['NO_DIRECTION'] }));
  assert.equal(result.verdict, 'FAIL');
});

test('검증된 우위 없음(EDGE_UNCONFIRMED)은 품질점수가 높아도 합격(65)에 못 미친다', () => {
  const result = evaluateCardCalcVerdict(card({ pass: false, qualityScore: 75, reasons: ['EDGE_UNCONFIRMED: 표본 우위 없음'] }));
  assert.notEqual(result.verdict, 'PASS');
  assert.equal(result.verdict, 'UNVERIFIED');
});
