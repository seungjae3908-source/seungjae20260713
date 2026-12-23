import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  createDeepSeekAdapterV1, createUnavailableDepsV1, runAiDevLoopV1, LOOP_RUNNER_CONTRACT_V1,
} from './loop-runner.mjs';
import { kstWallClockMsV1 } from './peak-window.mjs';
import { acquireLeaseV1 } from './checkpoint-store.mjs';
import { readNotifyLedgerV1 } from './telegram-notify.mjs';

const MON = (hour, minute = 0) => kstWallClockMsV1({ year: 2026, month: 12, day: 7, hour, minute });
const root = () => mkdtempSync(join(tmpdir(), 'loop-run-'));

const generalTask = (id = 'T-GEN') => ({
  id, title: '대시보드 빈 상태가 0 으로 표시된다', priority: 'P2', status: 'OPEN', approvalRequired: false,
  evidenceRefs: ['stock-analyzer/src/pages/dashboard.tsx'], acceptance: ['빈 상태는 — 로 표시'],
});
const protectedTask = (id = 'T-PROT') => ({
  id, title: 'auto-dev-loop 체크포인트 추가', priority: 'P1', status: 'OPEN', approvalRequired: true,
  evidenceRefs: ['market-prediction-lab/scripts/auto-dev-loop.js'], acceptance: ['재개 검증'],
});

function workingDeps(overrides = {}) {
  return {
    deepseek: {
      available: true, model: null, reason: 'ENABLED',
      async proposePatch() { return { files: ['stock-analyzer/src/pages/dashboard.tsx'], changedLines: 6, diffText: '- 0\n+ —', commands: ['node --test x'] }; },
    },
    applyPatch: async () => ({ applied: true }),
    runTests: async () => ({ ok: true }),
    reReview: async () => ({ gemini: { ok: true, decision: 'PILOT', model: 'gemini-3.5-flash-lite' }, groq: { ok: true, decision: 'PILOT', model: 'openai/gpt-oss-20b' }, aiCallCount: 2 }),
    ...overrides,
  };
}

test('DeepSeek 어댑터는 승인 전에는 사용 불가로 정직하게 보고한다', async () => {
  const noKey = createDeepSeekAdapterV1({ env: {} });
  assert.equal(noKey.available, false);
  assert.equal(noKey.reason, 'DEEPSEEK_KEY_ABSENT');

  // 키만 있고 사용자 충전 동의가 없으면 호출하지 않는다
  const noAck = createDeepSeekAdapterV1({ env: { DEEPSEEK_API_KEY: 'k'.repeat(32), AI_DEV_LOOP_DEEPSEEK_ENABLED: 'true' } });
  assert.equal(noAck.available, false);
  assert.equal(noAck.reason, 'DEEPSEEK_BILLING_ACK_MISSING');
  await assert.rejects(() => noAck.proposePatch(), /DEEPSEEK_BILLING_ACK_MISSING/);

  // 동의가 있어도 명시적 enable 이 없으면 실행하지 않는다
  const notEnabled = createDeepSeekAdapterV1({ env: { DEEPSEEK_API_KEY: 'k'.repeat(32), DEEPSEEK_BILLING_ACK: 'USER_FUNDED' } });
  assert.equal(notEnabled.available, false);
  assert.equal(notEnabled.reason, 'DEEPSEEK_NOT_ENABLED_REQUIRES_APPROVAL');
  assert.equal(noAck.paidFallbackAllowed, false);
  const unavailable = createUnavailableDepsV1();
  await assert.rejects(() => unavailable.runTests(), /DEPS_NOT_INJECTED/);
});

test('피크 시간대에는 루프가 선제 정지하고 PEAK_PAUSE 를 알림 원장에 남긴다', async () => {
  const stateRoot = root();
  const result = await runAiDevLoopV1({
    repoRoot: process.cwd(), stateRoot, nowMs: MON(11), queueItems: [generalTask()],
    deps: workingDeps(), env: {}, notifyDryRun: true,
  });
  assert.equal(result.contract, LOOP_RUNNER_CONTRACT_V1);
  assert.equal(result.status, 'PAUSED_PEAK');
  assert.equal(result.tasksExecuted.length, 0);
  const ledger = readNotifyLedgerV1(stateRoot);
  const types = ledger.sent.map((entry) => entry.type);
  assert.ok(types.includes('PEAK_PAUSE'), `알림: ${types.join(',')}`);
  assert.equal(ledger.sent.every((entry) => entry.sender === 'DRY_RUN'), true, '실발송 금지');
});

test('승인 필요 항목은 실행하지 않고 APPROVAL_WAITING 만 남긴다', async () => {
  const stateRoot = root();
  const result = await runAiDevLoopV1({
    repoRoot: process.cwd(), stateRoot, nowMs: MON(20), queueItems: [protectedTask()],
    deps: workingDeps(), env: {}, notifyDryRun: true,
  });
  assert.equal(result.tasksExecuted.length, 0);
  assert.equal(result.tasksIsolated.length, 0);
  assert.ok(result.notifications.some((entry) => entry.type === 'APPROVAL_WAITING'));
});

test('DeepSeek 가 미구성/미승인이면 작업을 실행하지 않고 DEEPSEEK_NOT_ENABLED 로 멈춘다', async () => {
  const stateRoot = root();
  const result = await runAiDevLoopV1({
    repoRoot: process.cwd(), stateRoot, nowMs: MON(20), queueItems: [generalTask()],
    deps: { ...createUnavailableDepsV1(), deepseek: createDeepSeekAdapterV1({ env: {} }) },
    env: {}, notifyDryRun: true,
  });
  assert.equal(result.status, 'DEEPSEEK_NOT_ENABLED');
  assert.equal(result.tasksExecuted.length, 0);
  assert.equal(result.deepseek.available, false);
});

test('테스트 통과 + 양측 교차검토 확인이면 작업 1건이 완료로 기록된다', async () => {
  const stateRoot = root();
  const result = await runAiDevLoopV1({
    repoRoot: process.cwd(), stateRoot, nowMs: MON(20), queueItems: [generalTask()],
    deps: workingDeps(), env: {}, notifyDryRun: true, limits: { maxTasksPerRun: 3, maxAttemptsPerTask: 2, maxAiCallsPerRun: 6, maxFilesPerTask: 3, maxChangedLinesPerTask: 40, minResumeGapMs: 5 * 60_000 },
  });
  assert.equal(result.status, 'COMPLETED');
  assert.equal(result.tasksExecuted.length, 1);
  assert.equal(result.tasksExecuted[0].crossReview, 'AGREED');
  assert.equal(result.aiCalls, 3, 'patch 1 + review 2');
  const stage = result.notifications.find((entry) => entry.type === 'STAGE_COMPLETE');
  assert.ok(stage, '단계 완료 알림이 있어야 한다');
});

test('교차검토 한쪽이 실패하면 완료로 기록하지 않는다(통과 위장 금지)', async () => {
  const stateRoot = root();
  const result = await runAiDevLoopV1({
    repoRoot: process.cwd(), stateRoot, nowMs: MON(20), queueItems: [generalTask()],
    deps: workingDeps({ reReview: async () => ({ gemini: { ok: true, decision: 'PILOT' }, groq: { ok: false, errorCode: 'GROQ_HTTP_429' } }) }),
    env: {}, notifyDryRun: true,
  });
  assert.equal(result.tasksExecuted.length, 0);
  assert.equal(result.tasksIsolated.length, 1);
  assert.equal(result.tasksIsolated[0].errorCode, 'REVIEW_INCOMPLETE');
  assert.equal(readNotifyLedgerV1(stateRoot).sent.some((entry) => entry.type === 'STAGE_COMPLETE'), false);
});

test('교차검토가 갈리면(CONFLICTING) 자동 완료하지 않고 양측 의견을 기록한다', async () => {
  const stateRoot = root();
  const result = await runAiDevLoopV1({
    repoRoot: process.cwd(), stateRoot, nowMs: MON(20), queueItems: [generalTask()],
    deps: workingDeps({ reReview: async () => ({ gemini: { ok: true, decision: 'ADOPT', model: 'gemini-3.5-flash-lite' }, groq: { ok: true, decision: 'REJECT', model: 'openai/gpt-oss-20b' }, aiCallCount: 2 }) }),
    env: {}, notifyDryRun: true,
  });
  assert.equal(result.tasksExecuted.length, 0, '불일치인데 완료로 기록되면 안 된다');
  assert.equal(result.tasksIsolated.length, 1);
  const failure = result.tasksIsolated[0];
  assert.equal(failure.errorCode, 'CROSS_REVIEW_CONFLICTING');
  assert.equal(failure.opinions.gemini, 'ADOPT');
  assert.equal(failure.opinions.groq, 'REJECT');
  assert.match(String(failure.conflictDetail), /ADOPT.*REJECT/u);
  assert.equal(readNotifyLedgerV1(stateRoot).sent.some((entry) => entry.type === 'STAGE_COMPLETE'), false);
});

test('DeepSeek 를 검토자로 쓰는 자기 승인은 거부한다(SELF_REVIEW_FORBIDDEN)', async () => {
  const stateRoot = root();
  const result = await runAiDevLoopV1({
    repoRoot: process.cwd(), stateRoot, nowMs: MON(20), queueItems: [generalTask()],
    deps: workingDeps({ reReview: async () => ({ gemini: { ok: true, decision: 'ADOPT', model: 'deepseek-flash' }, groq: { ok: true, decision: 'ADOPT', model: 'openai/gpt-oss-20b' }, aiCallCount: 2 }) }),
    env: {}, notifyDryRun: true,
  });
  assert.equal(result.tasksExecuted.length, 0);
  assert.equal(result.tasksIsolated[0].errorCode, 'SELF_REVIEW_FORBIDDEN');
});

test('한 작업 실패는 격리되고 다음 작업은 계속 진행한다', async () => {
  const stateRoot = root();
  let testCalls = 0;
  const result = await runAiDevLoopV1({
    repoRoot: process.cwd(), stateRoot, nowMs: MON(20),
    queueItems: [generalTask('T-1'), generalTask('T-2')],
    deps: workingDeps({ runTests: async () => { testCalls += 1; return testCalls === 1 ? { ok: false, reason: 'UNIT_ASSERT' } : { ok: true }; } }),
    env: {}, notifyDryRun: true,
  });
  assert.equal(testCalls, 2, '두 번째 작업도 계속 실행되어야 한다');
  assert.equal(result.tasksIsolated.length, 1);
  assert.equal(result.tasksIsolated[0].errorCode, 'TEST_FAILED');
  assert.equal(result.tasksExecuted.length, 1);
  assert.equal(result.tasksExecuted[0].taskId, 'T-2');
});

test('패치 예산(파일 수/변경 줄 수) 초과는 적용 전에 거부하고 작업만 격리한다', async () => {
  const stateRoot = root();
  const result = await runAiDevLoopV1({
    repoRoot: process.cwd(), stateRoot, nowMs: MON(20), queueItems: [generalTask()],
    deps: workingDeps({ deepseek: { available: true, model: null, async proposePatch() { return { files: ['a', 'b', 'c', 'd'], changedLines: 200, diffText: '', commands: [] }; } } }),
    env: {}, notifyDryRun: true,
  });
  assert.equal(result.tasksIsolated[0].errorCode, 'PATCH_BUDGET_EXCEEDED');
  assert.equal(result.tasksExecuted.length, 0);
});

test('429 신호는 즉시 중단(PAUSED_QUOTA)되고 유료 전환은 없다', async () => {
  const stateRoot = root();
  const result = await runAiDevLoopV1({
    repoRoot: process.cwd(), stateRoot, nowMs: MON(20), queueItems: [generalTask('T-1'), generalTask('T-2')],
    deps: workingDeps({ runTests: async () => ({ ok: false, reason: 'PROVIDER_HTTP_429_RATE_LIMITED' }) }),
    env: {}, notifyDryRun: true,
  });
  assert.equal(result.status, 'PAUSED_QUOTA');
  assert.equal(result.tasksIsolated.length, 1);
  assert.equal(result.tasksIsolated[0].errorCode, 'TEST_FAILED');
  assert.equal(result.safety.paidFallback, false);
});

test('lease 가 살아 있으면 동시 실행을 거부한다', async () => {
  const stateRoot = root();
  acquireLeaseV1({ stateRoot, loopId: 'app-dev', owner: 'other-process', ttlMs: 600_000, nowMs: MON(20) });
  const result = await runAiDevLoopV1({
    repoRoot: process.cwd(), stateRoot, nowMs: MON(20), loopId: 'app-dev', owner: 'me',
    queueItems: [generalTask()], deps: workingDeps(), env: {}, notifyDryRun: true,
  });
  assert.equal(result.status, 'LEASE_HELD');
  assert.equal(result.tasksExecuted.length, 0);
});

test('같은 작업은 5분 이내 다시 재시도하지 않고, 다른 작업은 계속 진행한다', async () => {
  const stateRoot = root();
  const first = await runAiDevLoopV1({
    repoRoot: process.cwd(), stateRoot, nowMs: MON(20), queueItems: [generalTask('T-1')],
    deps: workingDeps({ runTests: async () => { throw Object.assign(new Error('TEST_FAILED:boom'), { code: 'TEST_FAILED' }); } }),
    env: {}, notifyDryRun: true,
  });
  assert.equal(first.tasksIsolated.length, 1);

  // 1분 뒤 같은 작업을 다시 집어들면 재시도 간격(5분) 미달로 보류하고 다른 작업은 실행한다
  const second = await runAiDevLoopV1({
    repoRoot: process.cwd(), stateRoot, nowMs: MON(20) + 60_000, queueItems: [generalTask('T-1'), generalTask('T-2')],
    deps: workingDeps(), env: {}, notifyDryRun: true,
  });
  assert.equal(second.tasksDeferred.length, 1);
  assert.equal(second.tasksDeferred[0].reason, 'RETRY_TOO_SOON');
  assert.deepEqual(second.tasksExecuted.map((entry) => entry.taskId), ['T-2'], '다른 작업은 계속');

  // 6분 경과 후에는 같은 작업도 재시도 가능
  const third = await runAiDevLoopV1({
    repoRoot: process.cwd(), stateRoot, nowMs: MON(20) + 6 * 60_000, queueItems: [generalTask('T-1')],
    deps: workingDeps(), env: {}, notifyDryRun: true,
  });
  assert.deepEqual(third.tasksExecuted.map((entry) => entry.taskId), ['T-1']);
  assert.equal(third.tasksDeferred.length, 0);
});

test('체크포인트 phase 가 남아 있고 최근 재개 기록이 있으면 중복 재개를 거부한다', async () => {
  const stateRoot = root();
  const loopId = 'dup-resume';
  const { writeCheckpointV1, createCheckpointV1, advancePhaseV1, acquireLeaseV1: acquire, releaseLeaseV1: release } = await import('./checkpoint-store.mjs');
  acquire({ stateRoot, loopId, owner: 'prev', nowMs: MON(20) });
  release({ stateRoot, loopId, owner: 'prev' });
  writeCheckpointV1(stateRoot, {
    ...advancePhaseV1({ checkpoint: { ...createCheckpointV1({ loopId, nowMs: MON(20) }), taskId: 'T-1', attempt: 1 }, phase: 'TEST', nowMs: MON(20) }),
    lastResumedAtMs: MON(20),
  });
  const result = await runAiDevLoopV1({
    repoRoot: process.cwd(), stateRoot, loopId, nowMs: MON(20) + 60_000,
    queueItems: [generalTask('T-1')], deps: workingDeps(), env: {}, notifyDryRun: true,
  });
  assert.equal(result.status, 'DUPLICATE_RESUME');
  assert.equal(result.reason, 'DUPLICATE_RESUME');
});

test('하드 블록 작업은 실행 시도조차 하지 않는다', async () => {
  const stateRoot = root();
  let patchCalls = 0;
  const result = await runAiDevLoopV1({
    repoRoot: process.cwd(), stateRoot, nowMs: MON(20),
    queueItems: [{ id: 'T-LIVE', title: '실주문 API 연결', priority: 'P0', status: 'OPEN', approvalRequired: false, evidenceRefs: ['api-server/src/routes/orders.ts'], acceptance: ['주문 실행'] }],
    deps: workingDeps({ deepseek: { available: true, model: null, async proposePatch() { patchCalls += 1; return { files: [], changedLines: 0 }; } } }),
    env: {}, notifyDryRun: true,
  });
  assert.equal(patchCalls, 0);
  assert.equal(result.tasksExecuted.length, 0);
  assert.equal(result.tasksIsolated[0].reason, 'HARD_BLOCK');
});
