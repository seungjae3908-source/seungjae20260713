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
  assert.equal(roadmap['지표 아이디어 연구(공개 개념 → 우리 구현 → 비용 후 검증)'], 'NO_RECORD');
  assert.equal(desk.indicatorLab, null);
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
  assert.equal(desk.roadmap.find((row) => row.step.includes('지표 아이디어'))?.state, 'NO_RECORD');
  assert.equal(desk.indicatorLab, null);
  assert.equal(desk.roadmap.find((row) => row.step.includes('유튜브'))?.state, 'NO_RECORD');
  assert.equal(desk.roadmap.find((row) => row.step.includes('머신러닝'))?.state, 'NO_RECORD');
});

test('indicator lab artifact is summarized with survivors, models and an honest stale flag', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ai-desk-lab-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const generatedAt = '2026-12-24T08:25:17.461Z';
  await setup(root, {
    'indicator-lab/latest.json': JSON.stringify({
      contract: 'indicator-idea-lab/v1',
      generatedAt,
      dataAsOf: '2026-12-23T01:00:00.000Z',
      effort: { rulesInCatalog: 26, attempts: 178 },
      universe: [{ lane: 'FUTURES' }, { lane: 'US' }],
      survivors: [{
        ruleId: 'cmf_positive', label: '자금흐름(CMF) 0.1 이상', origin: 'CMF', lane: 'US', timeframe: '1D', side: 'LONG',
        n: 21832, symbols: 58, tStat: 10.154, meanNet: 0.003753, h1MeanNet: 0.003204, h2MeanNet: 0.004303,
      }],
      models: [
        { lane: 'US', timeframe: '1D', trained: true, trainSamples: 5000, validationSamples: 2000, trainAuc: 0.5528, validationAuc: 0.4749 },
        { lane: 'KR', timeframe: '1D', trained: false, reason: 'INSUFFICIENT_SAMPLES(10/5)' },
      ],
      costTable: { sha256: 'a'.repeat(64), modelVersion: 'cost-model-v1' },
      methodology: { caveat: '신호가 겹칠 수 있어 t-통계량은 낙관적일 수 있다.' },
      executionAuthority: 'NONE',
      profitabilityClaimAllowed: false,
    }),
  });

  const fresh = await readAiResearchDesk({ stateRoot: root, mlRegistryPath: join(root, 'missing.jsonl'), now: Date.parse('2026-12-24T09:00:00.000Z') });
  assert.equal(fresh.indicatorLab?.stale, false);
  assert.equal(fresh.indicatorLab?.rules, 26);
  assert.equal(fresh.indicatorLab?.attempts, 178);
  assert.equal(fresh.indicatorLab?.survivors, 1);
  assert.equal(fresh.indicatorLab?.trainedModels, 1);
  assert.equal(fresh.indicatorLab?.top[0].ruleId, 'cmf_positive');
  assert.equal(fresh.indicatorLab?.costTableApproved, true);
  assert.equal(fresh.indicatorLab?.costTableSha256Short, 'aaaaaaaaaaaa');
  assert.match(fresh.indicatorLab?.caveat ?? '', /t-통계량/);
  assert.equal(fresh.roadmap.find((row) => row.step.includes('지표 아이디어'))?.state, 'RUNNING');

  // 24시간 넘게 갱신이 없으면 오래됨으로 표시한다 — 신선한 척하지 않는다.
  const stale = await readAiResearchDesk({ stateRoot: root, mlRegistryPath: join(root, 'missing.jsonl'), now: Date.parse('2026-12-26T09:00:00.000Z') });
  assert.equal(stale.indicatorLab?.stale, true);
  assert.equal(stale.indicatorLab?.staleReason, 'INDICATOR_LAB_STALE');
  assert.equal(stale.roadmap.find((row) => row.step.includes('지표 아이디어'))?.state, 'STALE');
});

test('per-provider free AI gate files let Groq be recorded next to Gemini', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ai-desk-groq-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await setup(root, {
    'latest/free-ai-quota-gate-v1.json': JSON.stringify({ provider: 'gemini', lastAiRunAt: 1798098557684, consecutiveRateLimits: 0, pausedUntil: null }),
    'latest/free-ai-quota-gate-v1.groq.json': JSON.stringify({ provider: 'groq', lastAiRunAt: 1798099000000, consecutiveRateLimits: 0, pausedUntil: null }),
  });
  const desk = await readAiResearchDesk({ stateRoot: root, mlRegistryPath: join(root, 'missing.jsonl') });
  assert.equal(desk.freeAi.groqRecorded, true);
  assert.deepEqual(desk.freeAi.providers.map((row) => row.provider), ['gemini', 'groq']);
});

test('groq proposal artifact is summarized as unvalidated ideas and stays honest when paused or stale', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'ai-desk-groq-proposals-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await setup(root, {
    'groq-research/latest.json': JSON.stringify({
      contract: 'groq-indicator-proposals/v1',
      generatedAt: '2026-12-24T08:55:09.797Z',
      provider: 'groq',
      model: 'openai/gpt-oss-20b',
      status: 'COMPLETED',
      proposals: [
        { name: 'VWAP Pullback', side: 'LONG', entryRule: 'close > VWAP and close[1] < VWAP[1]', whyItMightWork: 'trend resume', validated: false },
        { name: '', entryRule: 'broken' },
        { name: 'Donchian Break', side: 'SHORT', entryRule: 'close < DonchianLow20', whyItMightWork: '', validated: false },
      ],
    }),
  });
  const fresh = await readAiResearchDesk({ stateRoot: root, mlRegistryPath: join(root, 'missing.jsonl'), now: Date.parse('2026-12-24T09:00:00.000Z') });
  assert.equal(fresh.groqResearch?.status, 'COMPLETED');
  assert.equal(fresh.groqResearch?.model, 'openai/gpt-oss-20b');
  assert.equal(fresh.groqResearch?.stale, false);
  assert.equal(fresh.groqResearch?.proposals.length, 2);
  assert.deepEqual(fresh.groqResearch?.proposals.map((p) => p.name), ['VWAP Pullback', 'Donchian Break']);
  assert.equal(fresh.groqResearch?.proposals[1].side, 'SHORT');
  assert.equal(fresh.roadmap.find((row) => row.step.includes('그록 지표 제안'))?.state, 'RUNNING');

  // 8시간이 넘으면 오래됨으로 표시한다.
  const stale = await readAiResearchDesk({ stateRoot: root, mlRegistryPath: join(root, 'missing.jsonl'), now: Date.parse('2026-12-24T18:00:00.000Z') });
  assert.equal(stale.groqResearch?.stale, true);
  assert.equal(stale.roadmap.find((row) => row.step.includes('그록 지표 제안'))?.state, 'STALE');

  // 한도 정지 상태에서는 제안을 보여주지 않고 정지 사실만 보여준다.
  await setup(root, {
    'groq-research/latest.json': JSON.stringify({
      contract: 'groq-indicator-proposals/v1',
      generatedAt: '2026-12-24T08:55:09.797Z',
      provider: 'groq',
      model: 'openai/gpt-oss-20b',
      status: 'PAUSED_BY_RATE_LIMIT',
      reason: 'GROQ_RATE_LIMITED',
      proposals: [{ name: 'stale idea', side: 'LONG', entryRule: 'x' }],
    }),
  });
  const paused = await readAiResearchDesk({ stateRoot: root, mlRegistryPath: join(root, 'missing.jsonl'), now: Date.parse('2026-12-24T09:00:00.000Z') });
  assert.equal(paused.groqResearch?.status, 'PAUSED_BY_RATE_LIMIT');
  assert.equal(paused.groqResearch?.reason, 'GROQ_RATE_LIMITED');
  assert.equal(paused.groqResearch?.proposals.length, 0);
  assert.equal(paused.roadmap.find((row) => row.step.includes('그록 지표 제안'))?.state, 'PAUSED_BY_RATE_LIMIT');
});
