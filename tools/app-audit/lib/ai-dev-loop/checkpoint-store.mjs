/**
 * AI_DEV_LOOP_CHECKPOINT_V1 — 원자적 체크포인트 + lease 임대 잠금 + 중복 재개 방지.
 *
 * 왜: 37차 감사에서 "무료 한도 소진 → 중단 → 체크포인트 재개"가 NOT_IMPLEMENTED 로 판정됐다.
 * auto-dev-loop.js 에는 checkpoint/resume 이 없고, 크론이 겹치면 같은 작업을 두 번 수행한다.
 *
 * 저장 규칙:
 *   - 모든 쓰기는 tmp → fsync → rename (원자적). 중간 상태 파일이 남지 않는다.
 *   - lease({owner, leaseUntilMs}) 가 살아 있으면 다른 프로세스는 재개할 수 없다.
 *   - 같은 작업/단계를 minResumeGapMs 안에 다시 재개하려 하면 DUPLICATE_RESUME 으로 거부한다.
 *   - attempts 가 상한을 넘으면 EXHAUSTED — 그 작업만 격리하고 루프는 다음 작업으로 간다.
 */
import { existsSync, mkdirSync, openSync, fsyncSync, closeSync, renameSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { sha256Hex } from './queue-merge-writer.mjs';
import { LOOP_LIMITS_V1 } from './deepseek-gate.mjs';

export const CHECKPOINT_CONTRACT_V1 = 'ai-dev-loop-checkpoint/v1';
export const CHECKPOINT_PHASES_V1 = Object.freeze(['PLAN', 'PATCH', 'TEST', 'REVIEW', 'RECORD', 'DONE']);

export function checkpointDirV1(stateRoot) {
  return join(resolve(String(stateRoot)), 'ai-dev-loop');
}

export function checkpointPathV1(stateRoot, loopId = 'default') {
  return join(checkpointDirV1(stateRoot), `${String(loopId).replace(/[^A-Za-z0-9._-]/gu, '_')}.checkpoint.json`);
}

export function leasePathV1(stateRoot, loopId = 'default') {
  return join(checkpointDirV1(stateRoot), `${String(loopId).replace(/[^A-Za-z0-9._-]/gu, '_')}.lease.json`);
}

function writeJsonAtomicWithFsync(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  const payload = `${JSON.stringify(value, null, 2)}\n`;
  writeFileSync(tmp, payload, { mode: 0o600, flag: 'wx' });
  const fd = openSync(tmp, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path);
  return { path, bytes: Buffer.byteLength(payload), sha256: sha256Hex(payload) };
}

export function createCheckpointV1({ loopId = 'default', workstream = 'app', nowMs = Date.now() } = {}) {
  return Object.freeze({
    schemaVersion: 1,
    contract: CHECKPOINT_CONTRACT_V1,
    loopId,
    workstream,
    taskId: null,
    queueItemSha: null,
    phase: null,
    phaseIndex: -1,
    attempt: 0,
    maxAttempts: LOOP_LIMITS_V1.maxAttemptsPerTask,
    lastErrorCode: null,
    lastErrorMessage: null,
    status: 'IDLE', // IDLE | RUNNING | PAUSED_PEAK | PAUSED_QUOTA | FAILED_ISOLATED | DONE
    resumeFrom: null,
    aiCalls: 0,
    startedAtIso: null,
    updatedAtIso: new Date(nowMs).toISOString(),
    completedTasks: [],
    isolatedFailures: [],
    safety: Object.freeze({ executionAuthority: 'NONE', liveTrading: false, paidFallback: false }),
  });
}

export function readCheckpointV1(stateRoot, loopId = 'default') {
  const path = checkpointPathV1(stateRoot, loopId);
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed?.contract !== CHECKPOINT_CONTRACT_V1) return null;
    return parsed;
  } catch {
    // 손상된 체크포인트는 "없음"으로 취급하되, 덮어쓰기는 호출자가 명시적으로 선택한다.
    return null;
  }
}

export function writeCheckpointV1(stateRoot, checkpoint) {
  const next = { ...checkpoint, updatedAtIso: new Date().toISOString() };
  const written = writeJsonAtomicWithFsync(checkpointPathV1(stateRoot, next.loopId), next);
  return Object.freeze({ checkpoint: next, path: written.path, sha256: written.sha256 });
}

/** lease 획득. 살아 있는 다른 소유자가 있으면 실패(중복 실행 차단). */
export function acquireLeaseV1({ stateRoot, loopId = 'default', owner, ttlMs = 30 * 60_000, nowMs = Date.now() }) {
  const path = leasePathV1(stateRoot, loopId);
  if (existsSync(path)) {
    let current = null;
    try { current = JSON.parse(readFileSync(path, 'utf8')); } catch { current = null; }
    const heldUntil = Number(current?.leaseUntilMs ?? 0);
    const sameOwner = String(current?.owner ?? '') === String(owner);
    if (current && heldUntil > nowMs && !sameOwner) {
      return Object.freeze({ acquired: false, reason: 'LEASE_HELD', holder: current.owner ?? null, leaseUntilMs: heldUntil });
    }
  }
  const lease = Object.freeze({
    contract: 'ai-dev-loop-lease/v1',
    loopId,
    owner: String(owner),
    acquiredAtMs: nowMs,
    leaseUntilMs: nowMs + Math.max(60_000, Number(ttlMs) || 30 * 60_000),
    acquiredAtIso: new Date(nowMs).toISOString(),
  });
  writeJsonAtomicWithFsync(path, lease);
  return Object.freeze({ acquired: true, reason: 'LEASE_ACQUIRED', lease });
}

export function releaseLeaseV1({ stateRoot, loopId = 'default', owner }) {
  const path = leasePathV1(stateRoot, loopId);
  if (!existsSync(path)) return Object.freeze({ released: false, reason: 'NO_LEASE' });
  let current = null;
  try { current = JSON.parse(readFileSync(path, 'utf8')); } catch { current = null; }
  if (current && String(current.owner) !== String(owner)) {
    return Object.freeze({ released: false, reason: 'LEASE_OWNER_MISMATCH', holder: current.owner ?? null });
  }
  unlinkSync(path);
  return Object.freeze({ released: true, reason: 'LEASE_RELEASED' });
}

/**
 * 재개 판정(순수). 중복 재개 방지가 핵심이다.
 * 반환 reason:
 *   NO_CHECKPOINT | ALREADY_DONE | LEASE_HELD | EXHAUSTED | DUPLICATE_RESUME |
 *   RESUME_FROM_PHASE | START_NEW_TASK
 */
export function resumeDecisionV1({ checkpoint, nowMs = Date.now(), owner = null, lease = null, limits = LOOP_LIMITS_V1, taskId = null } = {}) {
  if (!checkpoint) return Object.freeze({ resume: false, reason: 'NO_CHECKPOINT', phase: null });
  if (checkpoint.status === 'DONE') return Object.freeze({ resume: false, reason: 'ALREADY_DONE', phase: 'DONE' });
  const heldUntil = Number(lease?.leaseUntilMs ?? 0);
  if (lease && heldUntil > nowMs && String(lease.owner) !== String(owner)) {
    return Object.freeze({ resume: false, reason: 'LEASE_HELD', phase: checkpoint.phase, holder: lease.owner });
  }
  const targetTask = taskId ?? checkpoint.taskId;
  // 시도 상한 소진은 "그 작업"에만 적용한다. 다른 작업은 새로 시작할 수 있어야 한다.
  if (targetTask && checkpoint.taskId === targetTask
    && Number(checkpoint.attempt ?? 0) >= Number(limits.maxAttemptsPerTask ?? checkpoint.maxAttempts ?? 2)) {
    return Object.freeze({ resume: false, reason: 'EXHAUSTED', phase: checkpoint.phase, attempt: checkpoint.attempt });
  }
  if (targetTask && checkpoint.taskId === targetTask) {
    const lastResumeAt = Number(checkpoint.lastResumedAtMs ?? 0);
    if (lastResumeAt > 0 && nowMs - lastResumeAt < Number(limits.minResumeGapMs ?? LOOP_LIMITS_V1.minResumeGapMs)) {
      return Object.freeze({ resume: false, reason: 'DUPLICATE_RESUME', phase: checkpoint.phase, lastResumedAtMs: lastResumeAt });
    }
    if (checkpoint.phase && checkpoint.phase !== 'DONE') {
      return Object.freeze({ resume: true, reason: 'RESUME_FROM_PHASE', phase: checkpoint.phase, attempt: checkpoint.attempt });
    }
  }
  return Object.freeze({ resume: false, reason: 'START_NEW_TASK', phase: null });
}

/**
 * 운영자 재개 결정 기록(순수). 재개 여부와 대상 시장은 운영자가 정한다.
 * 이미 완료된 단계(phaseIndex 가 현재 phase 이상)로 되돌리는 재개는 거부해 중복 실행을 막는다.
 * 반환 reason: RESUME_APPROVED | RESUME_DENIED | PHASE_ALREADY_DONE | INVALID_TARGET
 */
export function recordResumeDecisionV1({ checkpoint, approved, targetMarket = null, nowMs = Date.now() } = {}) {
  if (!checkpoint) return Object.freeze({ ok: false, reason: 'NO_CHECKPOINT' });
  if (approved !== true) {
    return Object.freeze({
      ok: true,
      reason: 'RESUME_DENIED',
      checkpoint: Object.freeze({ ...checkpoint, status: 'PAUSED_QUOTA', resumeFrom: null, updatedAtIso: new Date(nowMs).toISOString() }),
    });
  }
  const market = targetMarket == null ? null : String(targetMarket);
  if (market !== null && !/^[A-Za-z0-9._-]{1,32}$/u.test(market)) {
    return Object.freeze({ ok: false, reason: 'INVALID_TARGET' });
  }
  const currentIndex = Number(checkpoint.phaseIndex ?? -1);
  const resumePhase = checkpoint.phase ?? null;
  if (resumePhase === 'DONE' || (resumePhase && CHECKPOINT_PHASES_V1.indexOf(resumePhase) < currentIndex)) {
    return Object.freeze({ ok: false, reason: 'PHASE_ALREADY_DONE', phase: resumePhase });
  }
  return Object.freeze({
    ok: true,
    reason: 'RESUME_APPROVED',
    checkpoint: Object.freeze({
      ...checkpoint,
      status: 'RUNNING',
      resumeFrom: resumePhase,
      targetMarket: market,
      resumeApprovedAtMs: nowMs,
      updatedAtIso: new Date(nowMs).toISOString(),
    }),
  });
}

/**
 * 프로세스 사망 후 남은 "유령 lease" 회수.
 *
 * 왜 필요한가: acquireLeaseV1 은 leaseUntilMs(기본 30분)만 보고 판단한다. worker 가
 * kill -9 로 죽으면 lease 파일이 남아 30분 동안 재시작이 전부 LEASE_HELD 로 막힌다
 * — 이것이 "프로세스 재시작 후 복구 실패"의 실제 원인이었다.
 *
 * 규칙(보수적):
 *   - owner 문자열에서 pid 를 파싱할 수 없으면 절대 회수하지 않는다(UNKNOWN_OWNER).
 *   - 그 pid 가 살아 있으면 회수하지 않는다(OWNER_ALIVE) — 진짜 중복 실행 방지.
 *   - 죽은 pid 일 때만 lease 를 제거하고 reclaimedFrom 을 남긴다.
 *   - leaseUntilMs 가 아직 미래여도 pid 가 죽었으면 회수한다(그것이 유령의 정의).
 */
export function reclaimStaleLeaseV1({ stateRoot, loopId = 'default', nowMs = Date.now(), isPidAlive = defaultIsPidAlive } = {}) {
  const path = leasePathV1(stateRoot, loopId);
  if (!existsSync(path)) return Object.freeze({ reclaimed: false, reason: 'NO_LEASE' });
  let current = null;
  try { current = JSON.parse(readFileSync(path, 'utf8')); } catch { current = null; }
  if (!current) {
    // 손상된 lease 는 소유자를 증명할 수 없으므로 회수 사유를 남기고 제거한다.
    try { unlinkSync(path); } catch { return Object.freeze({ reclaimed: false, reason: 'UNLINK_FAILED' }); }
    return Object.freeze({ reclaimed: true, reason: 'CORRUPT_LEASE_REMOVED' });
  }
  const owner = String(current.owner ?? '');
  const pidMatch = /(\d{2,})$/u.exec(owner);
  if (!pidMatch) return Object.freeze({ reclaimed: false, reason: 'UNKNOWN_OWNER', holder: owner || null });
  const pid = Number(pidMatch[1]);
  if (isPidAlive(pid)) return Object.freeze({ reclaimed: false, reason: 'OWNER_ALIVE', holder: owner, pid });
  try { unlinkSync(path); } catch { return Object.freeze({ reclaimed: false, reason: 'UNLINK_FAILED', holder: owner, pid }); }
  return Object.freeze({
    reclaimed: true,
    reason: 'STALE_LEASE_RECLAIMED',
    holder: owner,
    pid,
    leaseUntilMs: Number(current.leaseUntilMs ?? 0),
    atIso: new Date(nowMs).toISOString(),
  });
}

function defaultIsPidAlive(pid) {
  if (!Number.isSafeInteger(Number(pid)) || Number(pid) <= 0) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (error) {
    // EPERM = 프로세스는 존재하지만 신호 권한이 없다 → 살아 있는 것으로 본다(fail-closed).
    return error?.code === 'EPERM';
  }
}

/** 재개 실행을 체크포인트에 기록(중복 재개 방지 타임스탬프). */
export function markResumedV1({ checkpoint, nowMs = Date.now(), phase = null } = {}) {
  return Object.freeze({
    ...checkpoint,
    status: 'RUNNING',
    phase: phase ?? checkpoint.phase,
    lastResumedAtMs: nowMs,
    resumeCount: Number(checkpoint.resumeCount ?? 0) + 1,
    updatedAtIso: new Date(nowMs).toISOString(),
  });
}

export function advancePhaseV1({ checkpoint, phase, nowMs = Date.now() }) {
  const index = CHECKPOINT_PHASES_V1.indexOf(String(phase));
  if (index < 0) throw new Error(`UNKNOWN_PHASE:${phase}`);
  return Object.freeze({
    ...checkpoint,
    phase,
    phaseIndex: index,
    status: phase === 'DONE' ? 'DONE' : 'RUNNING',
    updatedAtIso: new Date(nowMs).toISOString(),
  });
}

/** 작업 단위 격리 실패 기록 — 루프 전체를 죽이지 않는다. */
export function isolateTaskFailureV1({ checkpoint, taskId, errorCode, errorMessage = null, nowMs = Date.now() } = {}) {
  const isolated = Array.isArray(checkpoint?.isolatedFailures) ? checkpoint.isolatedFailures : [];
  return Object.freeze({
    ...checkpoint,
    status: 'FAILED_ISOLATED',
    lastErrorCode: errorCode ?? 'UNKNOWN',
    lastErrorMessage: errorMessage,
    isolatedFailures: [...isolated, { taskId, errorCode: errorCode ?? 'UNKNOWN', atIso: new Date(nowMs).toISOString() }],
    updatedAtIso: new Date(nowMs).toISOString(),
  });
}

export function createLoopLedgerWriterV1(stateRoot) {
  const dir = checkpointDirV1(stateRoot);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, 'ledger.jsonl');
  return Object.freeze({
    path,
    append(entry) {
      const line = JSON.stringify({ atIso: new Date().toISOString(), ...entry });
      writeFileSync(path, `${line}\n`, { flag: 'a', mode: 0o600 });
      return line.length;
    },
    readAll() {
      if (!existsSync(path)) return [];
      return readFileSync(path, 'utf8').split(/\r?\n/u).filter(Boolean).flatMap((line) => {
        try { return [JSON.parse(line)]; } catch { return []; }
      });
    },
  });
}
