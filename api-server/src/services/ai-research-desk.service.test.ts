import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readAiResearchDesk,
  AI_RESEARCH_DESK_SCHEMA_VERSION,
} from './ai-research-desk.service';

async function setup(root: string, files: Record<string, string>) {
  for (const [relative, body] of Object.entries(files)) {
    const file = join(root, relative);
    await mkdir(join(file, '..'), { recursive: true });
    await writeFile(file, body, 'utf8');
  }
}

test('AI desk reports recorded history only and keeps missing sources as null', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ai-desk-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await setup(root, {
    'latest/free-ai-quota-gate-v1.json': JSON.stringify({
      provider: 'gemini', lastAiRunAt: 1798098557684, consecutiveRateLimits: 0, pausedUntil: null, paidFallbackAllowed: false,
    }),
    'video-research/latest.json': JSON.stringify({
      status: 'COMPLETE', provider: 'YOUTUBE_DATA_API_V3', scanned: 50, newVideos: 0, zeroResultReason: 'ALL_RESULTS_ALREADY_SEEN_OR_LOW_SCORE',
    }),
    'latest/autonomous-research-coordinator-v2.json': JSON.stringify({ status: 'IDLE', observedAt: '2026-12-24T07:00:00.000Z' }),
    'ml.jsonl': [
      JSON.stringify({ id: 'KR:1H:000660:long:aaa', market: 'KR', symbol: '000660', timeframe: '1H', direction: 'long', samples: 1686, folds: 4, pooledAuc: 0.8086, verdict: 'SHADOW_READY', createdAt: '2026-12-24T07:10:00.000Z' }),
      JSON.stringify({ id: 'KR:1H:005380:long:bbb', market: 'KR', symbol: '005380', timeframe: '1H', direction: 'long', verdict: 'INSUFFICIENT' }),
    ].join('\n'),
  });

  const desk = await readAiResearchDesk({ stateRoot: root, mlRegistryPath: join(root, 'ml.jsonl'), now: 1798099000000 });

  assert.equal(desk.ok, true);
  assert.equal(desk.schemaVersion, AI_RESEARCH_DESK_SCHEMA_VERSION);
  assert.equal(desk.executionAuthority, 'NONE');
  assert.equal(desk.profitabilityClaimAllowed, false);
  // 무료 AI: 제미나이 기록만 있고 그록 기록 파일은 없다 — 지어내지 않는다.
  assert.equal(desk.freeAi.groqRecorded, false);
  assert.equal(desk.freeAi.providers.length, 1);
  assert.equal(desk.freeAi.providers[0].provider, 'gemini');
  assert.equal(desk.freeAi.providers[0].pausedUntil, null);
  assert.equal(desk.youtube?.newVideos, 0);
  assert.equal(desk.youtube?.zeroResultReason, 'ALL_RESULTS_ALREADY_SEEN_OR_LOW_SCORE');
  // ML: 없는 값은 null 로 남고, 최근 기록이 먼저 나온다.
  assert.equal(desk.machineLearning.records, 2);
  assert.equal(desk.machineLearning.shadowReady, 1);
  assert.equal(desk.machineLearning.insufficient, 1);
  assert.equal(desk.machineLearning.recent[0].id, 'KR:1H:005380:long:bbb');
  assert.equal(desk.machineLearning.recent[0].pooledAuc, null);
  assert.equal(desk.machineLearning.recent[0].samples, null);
  // 기록이 없는 연구 재료는 정직하게 NOT_OBSERVED.
  const roadmap = Object.fromEntries(desk.roadmap.map((row) => [row.step, row.state]));
  assert.equal(roadmap['무료 AI(제미나이·그록) 퀀트 연구'], 'RUNNING');
  assert.equal(roadmap['유튜브 AI 자료 조사'], 'COMPLETE');
  assert.equal(roadmap['머신러닝 자체 모델 학습'], 'RUNNING');
  assert.equal(roadmap['깃허브·트레이딩뷰·거래 에이전트 자료 연결'], 'NOT_OBSERVED');
});

test('AI desk with no artifacts at all stays empty instead of inventing zeros of success', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ai-desk-empty-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const desk = await readAiResearchDesk({ stateRoot: root, mlRegistryPath: join(root, 'missing.jsonl') });

  assert.equal(desk.freeAi.providers.length, 0);
  assert.equal(desk.freeAi.groqRecorded, false);
  assert.equal(desk.youtube, null);
  assert.equal(desk.machineLearning.records, 0);
  assert.equal(desk.machineLearning.latestTrainedAt, null);
  assert.equal(desk.quantResearch.coordinatorStatus, null);
  assert.equal(desk.quantResearch.factoryStatus, null);
  assert.equal(desk.roadmap.find((row) => row.step.includes('무료 AI'))?.state, 'NO_RECORD');
  assert.equal(desk.roadmap.find((row) => row.step.includes('유튜브'))?.state, 'NO_RECORD');
  assert.equal(desk.roadmap.find((row) => row.step.includes('머신러닝'))?.state, 'NO_RECORD');
});
