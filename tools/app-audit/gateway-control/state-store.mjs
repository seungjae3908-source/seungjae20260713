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

/** 운영 상태 경로 — 테스트/셀프테스트가 여기에 쓰면 실제 운영이 오염된다. */
export const DEFAULT_PRODUCTION_STATE_ROOT = '/var/lib/investment-research-production';

/**
 * 쓰기 가드.
 *
 * 실제 사고(2026-12-06): 셀프테스트가 운영 stateRoot 에 `state:RUNNING, reason:SELFTEST_CLEARED`
 * 를 써서, 사용자가 걸어둔 STOPPED 가 조용히 풀렸다(자동 재개 위험).
 * 테스트/검증 도구는 임시 stateRoot 를 써야 하고, 부득이할 때만 ALLOW_SELFTEST_PROD_STATE=1 로 푼다.
 */
export function assertStateWriteAllowed(stateRoot, { by = null } = {}) {
  const target = resolve(String(stateRoot ?? ''));
  const prod = resolve(String(process.env.PRODUCTION_STATE_ROOT ?? DEFAULT_PRODUCTION_STATE_ROOT));
  if (target !== prod) return true;
  const actor = String(by ?? '');
  if (/(?:selftest|self-test|e2e|isolated-control)/iu.test(actor) && process.env.ALLOW_SELFTEST_PROD_STATE !== '1') {
    throw new Error(`SELFTEST_STATE_WRITE_BLOCKED: ${actor} 는 운영 상태 경로(${prod})에 쓸 수 없습니다`);
  }
  return true;
}

/**
 * 명시적 상태 모델(사용자 요구 4).
 *   RUNNING     실행 중
 *   SUSPENDING  안전한 보류 처리 중(프로세스 종료·체크포인트 보존 진행)
 *   SUSPENDED   보류 완료(체크포인트 보존됨, 재개 가능) — 우선순위 변경으로 잠시 내려놓은 상태
 *   STOPPED     사용자가 명시적으로 완전 중단(자동 재개 금지)
 *   RESUMING    보류/중단 지점에서 재개 중
 * IDLE/WAITING 은 기존 관찰용 값으로 유지한다(하위 호환).
 */
export const CONTROL_STATES = Object.freeze(['RUNNING', 'SUSPENDING', 'SUSPENDED', 'STOPPED', 'RESUMING', 'IDLE', 'WAITING']);

/** 새 작업을 시작하면 안 되는(작업 실행 차단) 상태. */
export const HOLD_STATES = Object.freeze(['STOPPED', 'SUSPENDED', 'SUSPENDING']);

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
    preservedCheckpointPath: rest.preservedCheckpointPath ?? null,
    /**
     * 보존된 작업 스냅샷(요구 4). 전환/중단 시점의 작업 상태를 그대로 담는다.
     * { taskId, goal, phase, doneSteps[], pendingSteps[], changedFiles[], testResults[], inflightTools[], nextActions[], directives[], priority }
     */
    work: rest.work ?? null,
    /**
     * 중단 시점에 "대화하고 있던 세션". 이 값이 없으면 /resume 이 체크포인트 복원으로
     * 흘러가 **다른 작업**을 시작해 버린다(실측: 세션 재개와 무관한 루프가 다시 돌았다).
     */
    sessionId: rest.sessionId ?? null,
    sessionReason: rest.sessionReason ?? null,
    /**
     * 목표 전환(/new) 직후 "이전 턴이 다시 띄우는 작업"을 수거하는 창.
     * 모델 추론 자체는 선점할 수 없으므로, 전환 후 짧은 구간 동안 자식만 계속 걷어낸다.
     */
    cutTurnPid: rest.cutTurnPid ?? null,
    cutUntilMs: rest.cutUntilMs ?? null,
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
  assertStateWriteAllowed(stateRoot, { by: patch?.by ?? null });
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
  assertStateWriteAllowed(stateRoot, { by: patch?.by ?? null });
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

/**
 * 임의 상태 기록(SUSPENDING / SUSPENDED / RESUMING).
 * 기존 문서를 병합하므로 goal/taskId/checkpoint/work 스냅샷이 사라지지 않는다.
 */
export function recordState(stateRoot, state, patch = {}) {
  if (!CONTROL_STATES.includes(state)) throw new Error(`UNKNOWN_CONTROL_STATE:${state}`);
  assertStateWriteAllowed(stateRoot, { by: patch?.by ?? null });
  ensureControlDir(stateRoot);
  const previous = readJson(stopStatePath(stateRoot)) ?? {};
  const next = createStopState({ ...previous, ...patch, state, atMs: Date.now() });
  writeJsonAtomic(stopStatePath(stateRoot), next);
  appendCommandLog(stateRoot, { event: 'CONTROL_STATE', state, reason: next.reason, by: next.by, taskId: next.taskId, stopSeq: next.stopSeq });
  return next;
}

/** 작업 실행을 막는 상태인가(새 사이클 시작 금지). */
export function isHeld(stateRoot, loopId = 'app-dev') {
  const doc = readStopState(stateRoot, loopId);
  return { held: HOLD_STATES.includes(doc?.state), state: doc?.state ?? 'UNKNOWN', doc };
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

/**
 * registry 정리.
 *
 * 실제 관측된 두 문제:
 *   1) 같은 taskId(WORKER-446510)가 RUNNING 과 EXITED 두 항목으로 남아 "살아있는 작업" 판정이 흔들렸다.
 *   2) 같은 PID 가 서로 다른 taskId(P2-LIVE-STREAM-RECONNECT / WORKER-453917)로 두 번 등록됐다.
 *      한 프로세스는 하나의 작업이다 → 같은 PID 는 한 항목만 남긴다.
 *   3) RUNNING/STARTING 으로 기록됐지만 PID 가 이미 죽은 "유령 워커" 가 남아 /status 를 거짓말로 만들었다.
 *      → 살아있지 않은 RUNNING 은 EXITED 로 정정한다(기록은 보존, 상태만 사실로).
 *
 * 반환: {removed, kept, duplicates, ghosts}
 */
export function pruneRegistry(stateRoot, { role = null, aliveCheck = pidAlive } = {}) {
  const doc = readRegistry(stateRoot);
  const removed = [];
  const ghosts = [];

  // 1) taskId+role 중복 제거 — 살아있는 항목을 우선 보존한다.
  const byTask = new Map();
  for (const task of doc.tasks) {
    const key = `${task.taskId}|${task.role}`;
    const previous = byTask.get(key);
    if (!previous) { byTask.set(key, task); continue; }
    const previousAlive = aliveCheck(previous.pid);
    const currentAlive = aliveCheck(task.pid);
    const preferCurrent = currentAlive || !previousAlive;
    if (preferCurrent) {
      removed.push({ taskId: previous.taskId, role: previous.role, pid: previous.pid, reason: 'DUPLICATE_TASK' });
      byTask.set(key, task);
    } else {
      removed.push({ taskId: task.taskId, role: task.role, pid: task.pid, reason: 'DUPLICATE_TASK' });
    }
  }

  // 2) 같은 PID 가 여러 작업으로 등록된 경우 하나만 남긴다(동일 PID 다중 워커 금지).
  const byPid = new Map();
  const ordered = [...byTask.values()];
  for (const task of ordered) {
    const pid = Number(task.pid);
    if (!Number.isSafeInteger(pid) || pid <= 0) { byPid.set(`nopid:${task.taskId}|${task.role}`, task); continue; }
    const previous = byPid.get(pid);
    if (!previous) { byPid.set(pid, task); continue; }
    const previousAlive = aliveCheck(previous.pid);
    const currentAlive = aliveCheck(task.pid);
    // 살아있는 항목 > 최근 등록(updatedAtIso) 항목 우선
    const preferCurrent = currentAlive !== previousAlive
      ? currentAlive
      : String(task.updatedAtIso ?? task.startedAtIso ?? '') >= String(previous.updatedAtIso ?? previous.startedAtIso ?? '');
    const winner = preferCurrent ? task : previous;
    const loser = preferCurrent ? previous : task;
    removed.push({ taskId: loser.taskId, role: loser.role, pid: loser.pid, reason: 'DUPLICATE_PID', keptTaskId: winner.taskId });
    byPid.set(pid, winner);
  }

  // 3) 유령 RUNNING 정정 — 기록은 남기고 상태만 사실(EXITED)로 바꾼다.
  const tasks = [...byPid.values()].map((task) => {
    const activeStates = ['RUNNING', 'STARTING', 'RESUMING', 'RUNNING_UNVERIFIED'];
    if (!activeStates.includes(String(task.state))) return task;
    if (aliveCheck(task.pid)) return task;
    const ghost = {
      taskId: task.taskId, role: task.role, pid: task.pid, previousState: task.state,
      startedAtIso: task.startedAtIso ?? null, updatedAtIso: task.updatedAtIso ?? null,
    };
    ghosts.push(ghost);
    return { ...task, state: 'EXITED', staleReason: 'PID_GONE', reconciledAtIso: new Date().toISOString() };
  }).filter((task) => (role ? task.role === role : true));

  if (removed.length > 0 || ghosts.length > 0) {
    writeJsonAtomic(registryPath(stateRoot), { schemaVersion: 1, contract: REGISTRY_CONTRACT, updatedAtIso: new Date().toISOString(), tasks });
    if (ghosts.length > 0) {
      try { appendCommandLog(stateRoot, { event: 'REGISTRY_GHOST_RECONCILED', ghosts }); } catch { /* ignore */ }
    }
    if (removed.length > 0) {
      try { appendCommandLog(stateRoot, { event: 'REGISTRY_PRUNED', removed }); } catch { /* ignore */ }
    }
  }
  return { removed: removed.length, kept: tasks.length, duplicates: removed, ghosts };
}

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
