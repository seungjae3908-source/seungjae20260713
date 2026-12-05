/**
 * state-store.mjs — 제어 평면 상태의 원자적 영속 저장.
 *
 * 왜 필요한가:
 *   /stop 은 "지금 프로세스를 죽였다"만으로 끝나면 안 된다. Gateway 나 서버가 재시작하면
 *   watchdog 이 다시 작업을 띄워 자동 재개되어 버린다. 그래서 STOPPED 상태를 디스크에
 *   영구 기록하고, 모든 실행 진입점(watchdog / continuous runner)이 시작 전에 반드시
 *   이 파일을 확인하게 한다.
 *
 * 규칙:
 *   - 쓰기는 tmp → fsync → rename (원자적). 반쯤 쓰인 상태 파일이 남지 않는다.
 *   - 디렉터리 0700 / 파일 0600.
 *   - 읽기 실패(손상) 시 null → 호출자는 "없음"으로 취급하고 fail-safe 로 동작한다.
 */
import { existsSync, mkdirSync, openSync, fsyncSync, closeSync, renameSync, writeFileSync, readFileSync, unlinkSync, appendFileSync, chmodSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export const CONTROL_STATE_CONTRACT = 'goose-gateway-control-state/v1';
export const CONTROL_STATES = Object.freeze(['RUNNING', 'STOPPED', 'IDLE', 'WAITING']);

export function controlDir(stateRoot) {
  return join(resolve(String(stateRoot)), 'ai-dev-loop', 'control');
}

export function controlPath(stateRoot, name) {
  return join(controlDir(stateRoot), name);
}

export function stopStatePath(stateRoot) {
  return controlPath(stateRoot, 'stop-state.json');
}
export function registryPath(stateRoot) {
  return controlPath(stateRoot, 'registry.json');
}
export function commandLogPath(stateRoot) {
  return controlPath(stateRoot, 'commands.jsonl');
}
export function controlLockPath(stateRoot) {
  return controlPath(stateRoot, 'control.lock');
}

export function ensureControlDir(stateRoot) {
  const dir = controlDir(stateRoot);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* ignore */ }
  return dir;
}

export function writeJsonAtomic(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}`;
  const payload = `${JSON.stringify(value, null, 2)}\n`;
  writeFileSync(tmp, payload, { mode: 0o600, flag: 'wx' });
  const fd = openSync(tmp, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path);
  return { path, bytes: Buffer.byteLength(payload) };
}

export function readJson(path) {
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

/** STOPPED/RUNNING 상태 문서. loopId 별로 하나. */
export function createStopState({ state = 'RUNNING', loopId = 'app-dev', nowMs = Date.now(), ...rest } = {}) {
  return Object.freeze({
    schemaVersion: 1,
    contract: CONTROL_STATE_CONTRACT,
    loopId,
    state,
    reason: rest.reason ?? null,
    by: rest.by ?? null,
    taskId: rest.taskId ?? null,
    goal: rest.goal ?? null,
    phase: rest.phase ?? null,
    checkpointPath: rest.checkpointPath ?? null,
    stopSeq: Number(rest.stopSeq ?? 0),
    resumeAllowed: rest.resumeAllowed !== false,
    atMs: nowMs,
    atIso: new Date(nowMs).toISOString(),
    verification: rest.verification ?? null,
  });
}

export function readStopState(stateRoot, loopId = 'app-dev') {
  const doc = readJson(stopStatePath(stateRoot));
  if (!doc || doc.contract !== CONTROL_STATE_CONTRACT) return null;
  if (loopId && doc.loopId && doc.loopId !== loopId) return null;
  return doc;
}

/** STOPPED 기록. stopSeq 를 증가시켜 "이번 중단 이후 재개 여부"를 구분한다. */
export function recordStopped(stateRoot, patch = {}) {
  ensureControlDir(stateRoot);
  const previous = readJson(stopStatePath(stateRoot)) ?? {};
  const next = createStopState({
    ...previous,
    ...patch,
    state: 'STOPPED',
    stopSeq: Number(previous.stopSeq ?? 0) + 1,
    atMs: Date.now(),
  });
  writeJsonAtomic(stopStatePath(stateRoot), next);
  return next;
}

/** 검증 결과를 STOPPED 기록에 덧붙인다(stopSeq 는 증가시키지 않는다). */
export function attachStopVerification(stateRoot, verification) {
  ensureControlDir(stateRoot);
  const current = readJson(stopStatePath(stateRoot));
  if (!current) return null;
  const next = { ...current, verification: verification ?? null, verifiedAtIso: new Date().toISOString() };
  writeJsonAtomic(stopStatePath(stateRoot), next);
  return next;
}

export function recordRunning(stateRoot, patch = {}) {
  ensureControlDir(stateRoot);
  const previous = readJson(stopStatePath(stateRoot)) ?? {};
  const next = createStopState({
    ...previous,
    ...patch,
    state: 'RUNNING',
    atMs: Date.now(),
  });
  writeJsonAtomic(stopStatePath(stateRoot), next);
  return next;
}

/** 시작 진입점이 호출한다. STOPPED 면 실행하면 안 된다. */
export function isStopped(stateRoot, loopId = 'app-dev') {
  const doc = readStopState(stateRoot, loopId);
  return { stopped: doc?.state === 'STOPPED', state: doc?.state ?? 'UNKNOWN', doc };
}

export function appendCommandLog(stateRoot, entry) {
  ensureControlDir(stateRoot);
  const path = commandLogPath(stateRoot);
  appendFileSync(path, `${JSON.stringify({ atIso: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* ignore */ }
  return path;
}

/* ── registry: 추적 중인 작업(pid/pgid/starttime/docker) ───────────────── */

export const REGISTRY_CONTRACT = 'goose-gateway-control-registry/v1';

export function readRegistry(stateRoot) {
  const doc = readJson(registryPath(stateRoot));
  if (!doc || doc.contract !== REGISTRY_CONTRACT) return { schemaVersion: 1, contract: REGISTRY_CONTRACT, tasks: [] };
  return { ...doc, tasks: Array.isArray(doc.tasks) ? doc.tasks : [] };
}

function normalizeTask(task) {
  return {
    taskId: String(task.taskId ?? ''),
    loopId: String(task.loopId ?? 'app-dev'),
    role: String(task.role ?? 'worker'),
    pid: Number(task.pid ?? 0) || null,
    pgid: Number(task.pgid ?? 0) || null,
    starttime: task.starttime === null || task.starttime === undefined ? null : Number(task.starttime),
    model: task.model ?? null,
    sessionId: task.sessionId ?? null,
    goal: task.goal ?? null,
    phase: task.phase ?? null,
    checkpointPath: task.checkpointPath ?? null,
    dockerIds: Array.isArray(task.dockerIds) ? task.dockerIds.map(String) : [],
    supervisor: task.supervisor === true,
    currentTaskId: task.currentTaskId ?? null,
    state: String(task.state ?? 'RUNNING'),
    startedAtIso: task.startedAtIso ?? new Date().toISOString(),
    updatedAtIso: new Date().toISOString(),
    stoppedAtIso: task.stoppedAtIso ?? null,
    stopVerification: task.stopVerification ?? null,
  };
}

/** 같은 taskId+role 은 갱신(upsert), 아니면 추가. */
export function upsertTask(stateRoot, task) {
  ensureControlDir(stateRoot);
  const doc = readRegistry(stateRoot);
  const next = normalizeTask(task);
  const index = doc.tasks.findIndex((item) => item.taskId === next.taskId && item.role === next.role);
  if (index >= 0) doc.tasks[index] = { ...doc.tasks[index], ...next };
  else doc.tasks.push(next);
  // 최근 200건만 유지(무한 증가 방지)
  const trimmed = doc.tasks.slice(-200);
  writeJsonAtomic(registryPath(stateRoot), { schemaVersion: 1, contract: REGISTRY_CONTRACT, updatedAtIso: new Date().toISOString(), tasks: trimmed });
  return next;
}

export function patchTask(stateRoot, { taskId, role = 'worker', patch = {} }) {
  ensureControlDir(stateRoot);
  const doc = readRegistry(stateRoot);
  const index = doc.tasks.findIndex((item) => item.taskId === String(taskId) && item.role === role);
  if (index < 0) return null;
  doc.tasks[index] = { ...doc.tasks[index], ...patch, updatedAtIso: new Date().toISOString() };
  writeJsonAtomic(registryPath(stateRoot), { schemaVersion: 1, contract: REGISTRY_CONTRACT, updatedAtIso: new Date().toISOString(), tasks: doc.tasks });
  return doc.tasks[index];
}

export function removeTask(stateRoot, { taskId, role = 'worker' }) {
  ensureControlDir(stateRoot);
  const doc = readRegistry(stateRoot);
  const next = doc.tasks.filter((item) => !(item.taskId === String(taskId) && item.role === role));
  if (next.length === doc.tasks.length) return false;
  writeJsonAtomic(registryPath(stateRoot), { schemaVersion: 1, contract: REGISTRY_CONTRACT, updatedAtIso: new Date().toISOString(), tasks: next });
  return true;
}

/* ── 중복 실행 방지용 명령 잠금 ───────────────────────────────────────── */

function pidAlive(pid) {
  if (!Number.isSafeInteger(Number(pid)) || Number(pid) <= 0) return false;
  try { process.kill(Number(pid), 0); return true; } catch (error) { return error?.code === 'EPERM'; }
}

export function acquireControlLock(stateRoot, { owner = `control:${process.pid}`, ttlMs = 120_000, nowMs = Date.now() } = {}) {
  ensureControlDir(stateRoot);
  const path = controlLockPath(stateRoot);
  const existing = readJson(path);
  if (existing) {
    const heldUntil = Number(existing.expiresAtMs ?? 0);
    const busy = heldUntil > nowMs && String(existing.owner) !== String(owner);
    if (busy && pidAlive(existing.pid)) {
      return { acquired: false, reason: 'CONTROL_LOCK_HELD', holder: existing.owner ?? null };
    }
    try { unlinkSync(path); } catch { /* ignore */ }
  }
  const doc = { contract: 'goose-gateway-control-lock/v1', owner, pid: process.pid, acquiredAtMs: nowMs, expiresAtMs: nowMs + Math.max(10_000, ttlMs) };
  try {
    writeFileSync(path, `${JSON.stringify(doc)}\n`, { mode: 0o600, flag: 'wx' });
  } catch {
    return { acquired: false, reason: 'CONTROL_LOCK_RACE' };
  }
  return { acquired: true, reason: 'CONTROL_LOCK_ACQUIRED', doc };
}

export function releaseControlLock(stateRoot, { owner = `control:${process.pid}` } = {}) {
  const path = controlLockPath(stateRoot);
  const existing = readJson(path);
  if (existing && String(existing.owner) !== String(owner)) return { released: false, reason: 'LOCK_OWNER_MISMATCH' };
  try { unlinkSync(path); } catch { return { released: false, reason: 'NO_LOCK' }; }
  return { released: true, reason: 'LOCK_RELEASED' };
}
