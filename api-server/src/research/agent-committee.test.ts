import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateAgentCommittee, COMMITTEE_AGENT_COUNT, type CommitteeInput } from './agent-committee';

function input(over: Partial<CommitteeInput> = {}): CommitteeInput {
  return {
    lane: 'SPOT',
    timeframe: '15m',
    direction: 'LONG',
    pass: true,
    reasons: [],
    htfScore: 0.6,
    htfUsed: ['1H', '4H', '1D'],
    costBps: 20,
    minTargetPct: 0.6,
    targetPct: 1.5,
    costMultiple: 7.5,
    qualityScore: 72,
    mlProbability: null,
    mlFilterActive: false,
    metrics: { volumeRatio: 1.8, atrPct: 1.2, tradingValue: 2_000_000_000, spreadPercent: 0.05, closedBars: 120 },
    score: 78,
    confidence: 80,
    riskScore: 30,
    dataState: 'complete',
    dataQualityState: 'TRUSTED',
    dataQualityScore: 100,
    dataQualityIssues: [],
    quantScore: { technical: 70, trend: 65, momentum: 60, volume: 70, liquidity: 80, volatility: 60, marketRegime: 60, risk: 40 },
    pricePlan: { riskReward: 2, targetCount: 1, hasStop: true },
    evidence: [{ key: 'data-quality', label: 'Data Quality Gate', status: 'matched', reasons: ['검증 통과'] }],
    warnings: [],
    backtestStatus: 'missing',
    nowMs: Date.parse('2026-12-15T13:00:00Z'),
    ...over,
  };
}

test('13인 위원회가 모두 의견을 내고 정렬된 통과 후보는 합의 지지한다', () => {
  const result = evaluateAgentCommittee(input());
  assert.equal(result.agentsTotal, COMMITTEE_AGENT_COUNT);
  assert.equal(result.opinions.length, 13);
  assert.equal(result.support + result.oppose + result.neutral, 13);
  assert.ok(result.support >= 5, `support ${result.support}`);
  assert.equal(result.decision, 'CONSENSUS_SUPPORT');
  assert.ok(result.consensusScore > 0.25);
  assert.ok(result.rebuttals.length >= 0);
});

test('규칙 미통과 후보는 위원회가 BLOCK으로 막고 반박도 기각된다', () => {
  const result = evaluateAgentCommittee(input({
    pass: false,
    reasons: ['VOLUME_WEAK: 거래량 0.42배 < 1.2배.'],
    htfScore: -0.3,
    costMultiple: null,
    targetPct: null,
  }));
  assert.equal(result.decision, 'BLOCK');
  assert.ok(result.oppose >= 2);
  assert.ok(result.opinions.some((item) => item.agentId === 'strategy' && item.stance === 'OPPOSE'));
  assert.ok(result.chairNote.includes('VOLUME_WEAK'));
  assert.ok(result.rebuttals.some((item) => !item.accepted));
});

test('데이터 품질 신뢰 불가는 하드 거부로 기록된다', () => {
  const result = evaluateAgentCommittee(input({
    dataQualityState: 'DATA_UNTRUSTED',
    dataQualityIssues: ['timestamp gap'],
  }));
  assert.equal(result.decision, 'BLOCK');
  assert.ok(result.hardVetoReasons.length >= 1);
  assert.ok(result.opinions.some((item) => item.agentId === 'quality' && item.hardVeto === true));
});

test('활성 ML 필터가 낮은 확률을 주면 머신러닝 에이전트가 반대한다', () => {
  const result = evaluateAgentCommittee(input({ mlFilterActive: true, mlProbability: 0.32 }));
  const ml = result.opinions.find((item) => item.agentId === 'ml');
  assert.equal(ml?.stance, 'OPPOSE');
  assert.ok(ml?.claim.includes('32%'));
});

test('서로 반박하는 과정에서 수용된 반박은 상대 신뢰도를 낮춘다', () => {
  const result = evaluateAgentCommittee(input({ metrics: { volumeRatio: 1.8, atrPct: 1.2, tradingValue: 2_000_000_000, spreadPercent: 0.45, closedBars: 120 } }));
  assert.ok(result.rebuttals.length >= 1);
  assert.ok(result.rebuttals.some((item) => item.accepted), JSON.stringify(result.rebuttals));
  const risk = result.opinions.find((item) => item.agentId === 'risk');
  assert.equal(risk?.stance, 'OPPOSE');
  assert.ok((risk?.confidence ?? 1) <= 0.7);
});
