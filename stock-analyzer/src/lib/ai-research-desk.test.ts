import test from 'node:test';
import assert from 'node:assert/strict';
import {
  describeMachineLearning,
  isValidAiResearchDesk,
  providerLabel,
  roadmapStateLabel,
  verdictLabel,
  youtubeZeroReasonLabel,
} from './ai-research-desk.ts';

function payload() {
  return {
    ok: true,
    schemaVersion: 'ai-research-desk-v1',
    generatedAt: '2026-12-24T07:40:00.000Z',
    disclaimer: '연구 기록입니다. 실제 주문 권한이 없고 수익을 보장하지 않습니다.',
    freeAi: {
      providers: [{ provider: 'gemini', lastRunAt: '2026-12-24T07:09:17.684Z', pausedUntil: null, pauseReason: null, consecutiveRateLimits: 0 }],
      groqRecorded: false,
    },
    youtube: { status: 'COMPLETE', observedAt: null, provider: 'YOUTUBE_DATA_API_V3', scanned: 50, newVideos: 0, zeroResultReason: 'ALL_RESULTS_ALREADY_SEEN_OR_LOW_SCORE' },
    machineLearning: {
      records: 1614, latestTrainedAt: '2026-12-24T07:10:00.000Z', shadowReady: 120, insufficient: 1494,
      verdicts: { SHADOW_READY: 120, INSUFFICIENT: 1494 },
      recent: [{ id: 'KR:1H:000660:long:3ae45efdb907', market: 'KR', symbol: '000660', timeframe: '1H', direction: 'long', samples: 1686, folds: 4, pooledAuc: 0.8086, pooledLiftTop10: null, verdict: 'SHADOW_READY', createdAt: '2026-12-24T07:10:00.000Z' }],
    },
    quantResearch: { coordinatorStatus: null, coordinatorObservedAt: null, factoryStatus: null, factoryFirstZero: null },
    roadmap: [
      { step: '무료 AI(제미나이·그록) 퀀트 연구', state: 'RUNNING' },
      { step: '깃허브·트레이딩뷰·거래 에이전트 자료 연결', state: 'NOT_OBSERVED' },
    ],
    executionAuthority: 'NONE',
    profitabilityClaimAllowed: false,
  };
}

test('AI desk contract accepts a valid payload and rejects a payload that claims order authority', () => {
  assert.equal(isValidAiResearchDesk(payload()), true);
  assert.equal(isValidAiResearchDesk({ ...payload(), executionAuthority: 'LIVE' }), false);
  assert.equal(isValidAiResearchDesk({ ...payload(), profitabilityClaimAllowed: true }), false);
  assert.equal(isValidAiResearchDesk({ ...payload(), schemaVersion: 'forward-observer-desk-v1' }), false);
  assert.equal(isValidAiResearchDesk({ ...payload(), machineLearning: { ...payload().machineLearning, records: -1 } }), false);
});

test('AI desk labels explain provider, verdict, roadmap and empty YouTube result in plain Korean', () => {
  assert.equal(providerLabel('gemini'), '제미나이(무료)');
  assert.equal(providerLabel('groq'), '그록(무료)');
  assert.equal(providerLabel('unknown-vendor'), 'unknown-vendor');
  assert.equal(verdictLabel('SHADOW_READY'), '그림자 검증 통과');
  assert.equal(verdictLabel('INSUFFICIENT'), '표본 부족');
  assert.equal(roadmapStateLabel('NOT_OBSERVED'), '기록 없음');
  assert.equal(roadmapStateLabel('RUNNING'), '작동 중');
  assert.match(youtubeZeroReasonLabel('ALL_RESULTS_ALREADY_SEEN_OR_LOW_SCORE'), /이미 본 영상/);
});

test('machine learning summary says there is no record instead of showing zeros as success', () => {
  assert.equal(describeMachineLearning({ records: 0, latestTrainedAt: null, shadowReady: 0, insufficient: 0, verdicts: {}, recent: [] }), '아직 학습 기록이 없습니다.');
  assert.match(describeMachineLearning(payload().machineLearning), /학습 기록 1614건/);
});
