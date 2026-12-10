import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CHECKPOINT_CONTRACT_V1, CHECKPOINT_PHASES_V1, acquireLeaseV1, releaseLeaseV1, readCheckpointV1,
  writeCheckpointV1, createCheckpointV1, resumeDecisionV1, markResumedV1, advancePhaseV1,
  isolateTaskFailureV1, createLoopLedgerWriterV1, checkpointDirV1, reclaimStaleLeaseV1,
  recordResumeDecisionV1,
} from './checkpoint-store.mjs';

const stateRoot = () => mkdtempSync(join(tmpdir(), 'ai-dev-loop-state-'));

test('체크포인트는 원자적으로 쓰고 그대로 읽힌다(임시 파일 잔여 0)', () => {
  const root = stateRoot();
  const checkpoint = advancePhaseV1({ checkpoint: { ...createCheckpointV1({ loopId: 'app-dev', nowMs: 1000 }), taskId: 'T-1', attempt: 1 }, phase: 'PATCH' });
  const written = writeCheckpointV1(root, checkpoint);
  assert.equal(written.checkpoint.contract, CHECKPOINT_CONTRACT_V1);
  assert.equal(written.checkpoint.phase, 'PATCH');
  assert.equal(written.checkpoint.phaseIndex, CHECKPOINT_PHASES_V1.indexOf('PATCH'));

  const read = readCheckpointV1(root, 'app-dev');
  assert.equal(read.taskId, 'T-1');
  assert.equal(read.phase, 'PATCH');
  const files = readdirSync(checkpointDirV1(root));
  assert.deepEqual(files.filter((name) => name.includes('.tmp-')), [], '임시 파일이 남으면 안 된다');
});

test('손상된 체크포인트는 null 로 읽고 덮어쓰기를 강요하지 않는다', () => {
  const root = stateRoot();
  writeCheckpointV1(root, createCheckpointV1({ loopId: 'app-dev' }));
  const path = join(checkpointDirV1(root), 'app-dev.checkpoint.json');
  writeFileSync(path, '{ broken json');
  assert.equal(readCheckpointV1(root, 'app-dev'), null);
  writeFileSync(path, JSON.stringify({ contract: 'other/v1' }));
  assert.equal(readCheckpointV1(root, 'app-dev'), null);
});

test('lease: 다른 소유자가 살아 있으면 중복 실행을 막는다', () => {
  const root = stateRoot();
  const first = acquireLeaseV1({ stateRoot: root, loopId: 'app-dev', owner: 'A', ttlMs: 60_000, nowMs: 10_000 });
  assert.equal(first.acquired, true);

  const second = acquireLeaseV1({ stateRoot: root, loopId: 'app-dev', owner: 'B', ttlMs: 60_000, nowMs: 20_000 });
  assert.equal(second.acquired, false);
  assert.equal(second.reason, 'LEASE_HELD');
  assert.equal(second.holder, 'A');
  assert.equal(second.leaseUntilMs, 70_000);

  // 같은 소유자는 갱신 가능
  assert.equal(acquireLeaseV1({ stateRoot: root, loopId: 'app-dev', owner: 'A', ttlMs: 60_000, nowMs: 30_000 }).acquired, true);

  // 만료 후에는 다른 소유자도 획득
  assert.equal(acquireLeaseV1({ stateRoot: root, loopId: 'app-dev', owner: 'B', ttlMs: 60_000, nowMs: 200_000 }).acquired, true);
});

test('lease 해제는 소유자만 할 수 있다', () => {
  const root = stateRoot();
  acquireLeaseV1({ stateRoot: root, loopId: 'app-dev', owner: 'A', nowMs: 10_000 });
  const wrong = releaseLeaseV1({ stateRoot: root, loopId: 'app-dev', owner: 'B' });
  assert.equal(wrong.released, false);
  assert.equal(wrong.reason, 'LEASE_OWNER_MISMATCH');
  assert.equal(releaseLeaseV1({ stateRoot: root, loopId: 'app-dev', owner: 'A' }).released, true);
  assert.equal(releaseLeaseV1({ stateRoot: root, loopId: 'app-dev', owner: 'A' }).reason, 'NO_LEASE');
});

test('재개 판정: 체크포인트 없음/DONE/시도 초과/중복 재개를 구분한다', () => {
  assert.equal(resumeDecisionV1({ checkpoint: null }).reason, 'NO_CHECKPOINT');
  assert.equal(resumeDecisionV1({ checkpoint: { status: 'DONE', phase: 'DONE' } }).reason, 'ALREADY_DONE');

  const exhausted = { status: 'FAILED_ISOLATED', phase: 'PATCH', attempt: 2, taskId: 'T-1', lastResumedAtMs: 0 };
  assert.equal(resumeDecisionV1({ checkpoint: exhausted, nowMs: 10_000_000 }).reason, 'EXHAUSTED');

  const resumedRecently = { status: 'PAUSED_PEAK', phase: 'TEST', attempt: 1, taskId: 'T-1', lastResumedAtMs: 1_000_000 };
  const duplicate = resumeDecisionV1({ checkpoint: resumedRecently, nowMs: 1_000_000 + 60_000, owner: 'A' });
  assert.equal(duplicate.resume, false);
  assert.equal(duplicate.reason, 'DUPLICATE_RESUME');

  const afterGap = resumeDecisionV1({ checkpoint: resumedRecently, nowMs: 1_000_000 + 6 * 60_000, owner: 'A' });
  assert.equal(afterGap.resume, true);
  assert.equal(afterGap.reason, 'RESUME_FROM_PHASE');
  assert.equal(afterGap.phase, 'TEST');

  const marked = markResumedV1({ checkpoint: resumedRecently, nowMs: 2_000_000, phase: 'TEST' });
  assert.equal(marked.lastResumedAtMs, 2_000_000);
  assert.equal(marked.resumeCount, 1);
  assert.equal(marked.status, 'RUNNING');
});

test('다른 소유자의 lease 가 살아 있으면 재개하지 않는다', () => {
  const checkpoint = { status: 'PAUSED_PEAK', phase: 'PATCH', attempt: 1, taskId: 'T-1', lastResumedAtMs: 0 };
  const decision = resumeDecisionV1({ checkpoint, nowMs: 5_000, owner: 'B', lease: { owner: 'A', leaseUntilMs: 9_000 } });
  assert.equal(decision.reason, 'LEASE_HELD');
  const sameOwner = resumeDecisionV1({ checkpoint, nowMs: 5_000, owner: 'A', lease: { owner: 'A', leaseUntilMs: 9_000 } });
  assert.equal(sameOwner.resume, true);
});

test('작업 실패는 그 작업만 격리하고 루프 상태를 보존한다', () => {
  const checkpoint = { ...createCheckpointV1({ loopId: 'app-dev' }), completedTasks: [{ taskId: 'T-0', atIso: 'x' }], taskAttempts: { 'T-0': 1 } };
  const isolated = isolateTaskFailureV1({ checkpoint, taskId: 'T-1', errorCode: 'TEST_FAILED', errorMessage: 'unit fail', nowMs: 5_000 });
  assert.equal(isolated.status, 'FAILED_ISOLATED');
  assert.equal(isolated.lastErrorCode, 'TEST_FAILED');
  assert.equal(isolated.isolatedFailures.length, 1);
  assert.deepEqual(isolated.completedTasks, checkpoint.completedTasks, '이미 완료한 작업 기록은 유지');
});

test('시도 원장은 JSONL 로 append 되고 손상 라인은 건너뛴다', () => {
  const root = stateRoot();
  const ledger = createLoopLedgerWriterV1(root);
  ledger.append({ event: 'TASK_DONE', taskId: 'T-1' });
  ledger.append({ event: 'TASK_ISOLATED_FAILURE', taskId: 'T-2' });
  const all = ledger.readAll();
  assert.equal(all.length, 2);
  assert.equal(all[0].event, 'TASK_DONE');
  assert.ok(readFileSync(ledger.path, 'utf8').trim().split('\n').every((line) => JSON.parse(line)));
});

test('유령 lease(죽은 pid)는 재시작 시 회수된다 — 30분 LEASE_HELD 정지 제거', () => {
  const root = stateRoot();
  acquireLeaseV1({ stateRoot: root, loopId: 'app-dev', owner: 'continuous:999999', ttlMs: 30 * 60_000, nowMs: 1_000 });
  const reclaim = reclaimStaleLeaseV1({ stateRoot: root, loopId: 'app-dev', nowMs: 2_000, isPidAlive: () => false });
  assert.equal(reclaim.reclaimed, true);
  assert.equal(reclaim.reason, 'STALE_LEASE_RECLAIMED');
  assert.equal(reclaim.pid, 999999);
  // 회수 후에는 새 소유자가 정상적으로 lease 를 얻는다.
  const next = acquireLeaseV1({ stateRoot: root, loopId: 'app-dev', owner: 'continuous:4242', nowMs: 3_000 });
  assert.equal(next.acquired, true);
});

test('살아 있는 소유자의 lease 는 회수하지 않는다(중복 실행 방지 유지)', () => {
  const root = stateRoot();
  acquireLeaseV1({ stateRoot: root, loopId: 'app-dev', owner: 'continuous:4242', nowMs: 1_000 });
  const reclaim = reclaimStaleLeaseV1({ stateRoot: root, loopId: 'app-dev', nowMs: 2_000, isPidAlive: () => true });
  assert.equal(reclaim.reclaimed, false);
  assert.equal(reclaim.reason, 'OWNER_ALIVE');
  const blocked = acquireLeaseV1({ stateRoot: root, loopId: 'app-dev', owner: 'continuous:7777', nowMs: 3_000 });
  assert.equal(blocked.acquired, false);
  assert.equal(blocked.reason, 'LEASE_HELD');
});

test('pid 를 알 수 없는 lease 는 회수하지 않는다(UNKNOWN_OWNER)', () => {
  const root = stateRoot();
  acquireLeaseV1({ stateRoot: root, loopId: 'app-dev', owner: 'manual-cycle', nowMs: 1_000 });
  const reclaim = reclaimStaleLeaseV1({ stateRoot: root, loopId: 'app-dev', nowMs: 2_000, isPidAlive: () => false });
  assert.equal(reclaim.reclaimed, false);
  assert.equal(reclaim.reason, 'UNKNOWN_OWNER');
});

test('lease 가 없으면 회수는 NO_LEASE 로 조용히 끝난다', () => {
  const root = stateRoot();
  assert.equal(reclaimStaleLeaseV1({ stateRoot: root, loopId: 'app-dev' }).reason, 'NO_LEASE');
});

// --- recordResumeDecisionV1: 자율 루프가 추가한 운영자 재개 결정 (근거 테스트) ---

test('재개 거부는 PAUSED_QUOTA 로 기록하고 resumeFrom 을 비운다', () => {
  const checkpoint = { ...createCheckpointV1({ loopId: 'app-dev', nowMs: 1000 }), taskId: 'T-1', phase: 'PLAN', resumeFrom: 'TEST' };
  const result = recordResumeDecisionV1({ checkpoint, approved: false, nowMs: 2000 });
  assert.equal(result.ok, true);
  assert.equal(result.reason, 'RESUME_DENIED');
  assert.equal(result.checkpoint.status, 'PAUSED_QUOTA');
  assert.equal(result.checkpoint.resumeFrom, null);
  assert.equal(result.checkpoint.updatedAtIso, new Date(2000).toISOString());
});

test('체크포인트가 없으면 재개 결정을 만들지 않는다', () => {
  const result = recordResumeDecisionV1({ checkpoint: null, approved: true });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'NO_CHECKPOINT');
});

test('승인된 재개는 RUNNING 과 resumeFrom/targetMarket 을 남긴다', () => {
  const checkpoint = advancePhaseV1({ checkpoint: { ...createCheckpointV1({ loopId: 'app-dev', nowMs: 1000 }), taskId: 'T-1', attempt: 1 }, phase: 'PLAN', nowMs: 1000 });
  const result = recordResumeDecisionV1({ checkpoint, approved: true, targetMarket: 'CRYPTO_FUTURES', nowMs: 5000 });
  assert.equal(result.ok, true);
  assert.equal(result.reason, 'RESUME_APPROVED');
  assert.equal(result.checkpoint.status, 'RUNNING');
  assert.equal(result.checkpoint.resumeFrom, 'PLAN');
  assert.equal(result.checkpoint.targetMarket, 'CRYPTO_FUTURES');
  assert.equal(result.checkpoint.resumeApprovedAtMs, 5000);
  assert.equal(Object.isFrozen(result.checkpoint), true, '반환 체크포인트는 불변이어야 한다');
});

test('완료(DONE)되었거나 이미 지나간 단계로의 재개는 거부한다', () => {
  const done = recordResumeDecisionV1({ checkpoint: { ...createCheckpointV1({ loopId: 'app-dev', nowMs: 1000 }), phase: 'DONE' }, approved: true });
  assert.equal(done.ok, false);
  assert.equal(done.reason, 'PHASE_ALREADY_DONE');

  const back = recordResumeDecisionV1({
    checkpoint: { ...createCheckpointV1({ loopId: 'app-dev', nowMs: 1000 }), phase: 'PATCH', phaseIndex: CHECKPOINT_PHASES_V1.indexOf('TEST') },
    approved: true,
  });
  assert.equal(back.ok, false);
  assert.equal(back.reason, 'PHASE_ALREADY_DONE');
  assert.equal(back.phase, 'PATCH');
});

test('대상 시장 표기가 규칙을 벗어나면 재개하지 않는다', () => {
  const checkpoint = { ...createCheckpointV1({ loopId: 'app-dev', nowMs: 1000 }), phase: 'PLAN' };
  for (const market of ['CRYPTO FUTURES', 'x'.repeat(33), '../etc']) {
    const result = recordResumeDecisionV1({ checkpoint, approved: true, targetMarket: market });
    assert.equal(result.ok, false, `${market} 는 거부되어야 한다`);
    assert.equal(result.reason, 'INVALID_TARGET');
  }
});
