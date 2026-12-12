import assert from 'node:assert/strict';
import test from 'node:test';
import {
  alignmentBlocksAutomaticEntry, alignmentReasons, intelligenceAlignment, ALIGNMENT_MINIMUM_EDGE,
} from './market-intelligence-alignment.service';

test('규칙 방향과 점수가 같으면 ALIGNED, 반대면 CONFLICT', () => {
  assert.equal(intelligenceAlignment('buy', { bullishScore: 72, bearishScore: 20 }).state, 'ALIGNED');
  assert.equal(intelligenceAlignment('long', { bullishScore: 72, bearishScore: 20 }).state, 'ALIGNED');
  assert.equal(intelligenceAlignment('sell', { bullishScore: 20, bearishScore: 72 }).state, 'ALIGNED');
  assert.equal(intelligenceAlignment('short', { bullishScore: 20, bearishScore: 72 }).state, 'ALIGNED');
  const conflict = intelligenceAlignment('buy', { bullishScore: 20, bearishScore: 72 });
  assert.equal(conflict.state, 'CONFLICT');
  assert.equal(conflict.reason, 'INTELLIGENCE_OPPOSES_RULE_DIRECTION');
  assert.ok(conflict.edge! < 0);
});

test('점수 차이가 잡음 수준이면 NEUTRAL — 잡음으로 주문을 막지 않는다', () => {
  const within = intelligenceAlignment('buy', { bullishScore: 52, bearishScore: 50 });
  assert.equal(within.state, 'NEUTRAL');
  assert.equal(within.reason, 'INTELLIGENCE_NEUTRAL_WITHIN_NOISE');
  assert.equal(intelligenceAlignment('buy', { bullishScore: 50 + ALIGNMENT_MINIMUM_EDGE, bearishScore: 50 }).state, 'ALIGNED');
});

test('점수가 없으면 0(중립)이 아니라 UNKNOWN 이다', () => {
  for (const scores of [{}, { bullishScore: null, bearishScore: 30 }, { bullishScore: 30 },
    { bullishScore: 120, bearishScore: 10 }, { bullishScore: Number.NaN, bearishScore: 10 }]) {
    const verdict = intelligenceAlignment('buy', scores as never);
    assert.equal(verdict.state, 'UNKNOWN', JSON.stringify(scores));
    assert.equal(verdict.score, null);
    assert.equal(verdict.reason, 'INTELLIGENCE_SCORE_UNAVAILABLE');
  }
});

test('실거래 자동 진입만 CONFLICT 로 막는다 — 모의·수동·청산은 막지 않는다', () => {
  const conflict = intelligenceAlignment('buy', { bullishScore: 10, bearishScore: 80 });
  assert.equal(alignmentBlocksAutomaticEntry({ verdict: conflict, automatic: true, live: true }), true);
  assert.equal(alignmentBlocksAutomaticEntry({ verdict: conflict, automatic: true, live: false }), false, '모의는 기록만');
  assert.equal(alignmentBlocksAutomaticEntry({ verdict: conflict, automatic: false, live: true }), false);
  assert.equal(alignmentBlocksAutomaticEntry({ verdict: conflict, automatic: true, live: true, reduceOnly: true }), false);
  const unknown = intelligenceAlignment('buy', {});
  assert.equal(alignmentBlocksAutomaticEntry({ verdict: unknown, automatic: true, live: true }), false);
  // 점수 차가 작으면(잡음) 막지 않는다 — 한두 점 차이로 실거래를 세우지 않는다.
  const weak = intelligenceAlignment('buy', { bullishScore: 44, bearishScore: 60 });
  assert.equal(weak.state, 'CONFLICT');
  assert.equal(alignmentBlocksAutomaticEntry({ verdict: weak, automatic: true, live: true }), false);
});

test('판정 근거가 계획 사유로 남는다(무엇을 보고 판단했는지 증거)', () => {
  const verdict = intelligenceAlignment('long', { bullishScore: 72, bearishScore: 20 });
  const reasons = alignmentReasons(verdict, 'abcdef1234567890');
  assert.ok(reasons.includes('AI_ALIGNMENT:ALIGNED'));
  assert.ok(reasons.includes('AI_EDGE:52'));
  assert.ok(reasons.includes('AI_SOURCE:market-intelligence@abcdef123456'), reasons.join(','));
});
