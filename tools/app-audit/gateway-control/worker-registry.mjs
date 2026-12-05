/**
 * worker-registry.mjs — 작업 실행 프로세스가 "자기 자신을 등록"하는 헬퍼.
 *
 * 제어 평면(/stop, /status)은 추측하지 않는다. 워커가 실제 pid/pgid/starttime 을
 * 여기에 남기고, 주기적으로 phase 를 갱신해야만 상태가 "실행 중"으로 표시된다.
 */
import { readFileSync } from 'node:fs';
import { recordStopped, upsertTask, patchTask, readStopState, ensureControlDir } from './state-store.mjs';
import { readProcEntry } from './proc-table.mjs';

export const WORKER_REGISTRY_CONTRACT = 'goose-gateway-control-worker/v1';

/** 현재 프로세스를 추적 대상으로 등록한다. supervisor=true 는 /stop 이 죽이지 않는다. */
export function registerWorker({
  stateRoot,
  loopId = 'app-dev',
  taskId = `WORKER-${process.pid}`,
  role = 'worker',
  supervisor = false,
  goal = null,
  model = null,
  sessionId = null,
  phase = null,
  checkpointPath = null,
  dockerIds = [],
} = {}) {
  ensureControlDir(stateRoot);
  const self = readProcEntry(process.pid);
  const task = upsertTask(stateRoot, {
    taskId,
    loopId,
    role,
    supervisor: supervisor === true,
    pid: process.pid,
    pgid: (() => { try { return Number(readPgid()); } catch { return process.pid; } })(),
    starttime: self?.starttime ?? null,
    model,
    sessionId,
    goal,
    phase,
    checkpointPath,
    dockerIds,
    state: 'RUNNING',
  });
  const onExit = () => { try { patchTask(stateRoot, { taskId, role, patch: { state: 'EXITED', stoppedAtIso: new Date().toISOString() } }); } catch { /* 종료 중 실패 무시 */ } };
  process.once('exit', onExit);
  return task;
}

function readPgid() {
  // /proc/self/stat 의 5번째 필드(pgrp)
  const raw = readFileSync('/proc/self/stat', 'utf8');
  const close = raw.lastIndexOf(')');
  const rest = raw.slice(close + 1).trim().split(/\s+/u);
  return Number(rest[2]);
}

export function updateWorkerPhase(stateRoot, { taskId, role = 'worker', phase = null, currentTaskId = null, goal = null }) {
  const patch = { phase };
  if (currentTaskId !== null) patch.currentTaskId = currentTaskId;
  if (goal !== null) patch.goal = goal;
  return patchTask(stateRoot, { taskId, role, patch });
}

export function markWorkerStopped(stateRoot, { taskId, role = 'worker', reason = 'USER_STOP', loopId = 'app-dev', phase = null, checkpointPath = null, goal = null }) {
  patchTask(stateRoot, {
    taskId, role,
    patch: { state: 'STOPPED', stoppedAtIso: new Date().toISOString(), stopVerification: { allGone: true, survived: [] } },
  });
  return recordStopped(stateRoot, { loopId, reason, by: 'worker', taskId: currentOr(taskId), phase, checkpointPath, goal });
}

function currentOr(value) { return value ?? null; }

/** 워커가 스스로 확인하는 "중단 요청" 판정. STOPPED 면 새 사이클을 시작하면 안 된다. */
export function stopRequested(stateRoot, loopId = 'app-dev') {
  const doc = readStopState(stateRoot, loopId);
  return { requested: doc?.state === 'STOPPED', state: doc?.state ?? 'UNKNOWN', doc };
}
