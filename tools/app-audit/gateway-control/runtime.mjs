/**
 * runtime.mjs — 제어 명령의 실제 구현(stop / status / resume / switchGoal).
 *
 * 핵심 설계:
 *   Gateway(텔레그램 봇)와 "작업 실행 프로세스"는 완전히 분리되어 있다.
 *   제어 평면은 작업을 detached(자체 프로세스 그룹)로 띄우고, pid/pgid/starttime 을 registry 에 남긴다.
 *   따라서 /stop 은 Gateway 를 죽이지 않고 작업 트리만 정확히 종료할 수 있다.
 */
import { spawn } from 'node:child_process';
import { openSync, mkdirSync, copyFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { buildStatus, formatStatusText } from './status-report.mjs';
import { liveTasks, resolveTargets, stopTasks } from './task-control.mjs';
import { isSameProcess, readProcEntry } from './proc-table.mjs';
import {
  acquireControlLock, appendCommandLog, ensureControlDir, readStopState, recordRunning, recordStopped, releaseControlLock, upsertTask,
} from './state-store.mjs';

export const RUNTIME_CONTRACT = 'goose-gateway-control-runtime/v1';

function sleep(ms) { return new Promise((done) => { setTimeout(done, ms); }); }

/**
 * detached 작업 실행. stdio 는 파일로 넘겨 부모가 죽어도 작업이 살아 있게 한다.
 * register 에 pid/pgid/starttime 을 남겨야 /stop 이 pid 재사용 없이 정확히 죽일 수 있다.
 */
export function spawnTrackedTask({
  stateRoot,
  repoRoot,
  loopId = 'app-dev',
  taskId,
  role = 'worker',
  goal = null,
  model = null,
  sessionId = null,
  command,
  args,
  env = {},
  logName = 'worker.log',
  checkpointPath = null,
}) {
  const dir = ensureControlDir(stateRoot);
  const logPath = resolve(dir, logName);
  mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
  const fd = openSync(logPath, 'a', 0o600);
  const child = spawn(command, args, {
    cwd: repoRoot,
    detached: true,
    stdio: ['ignore', fd, fd],
    env: { ...process.env, ...env },
  });
  child.unref();
  // starttime 은 스폰 직후 /proc 에서 읽는다(이후 pid 재사용 판별에 사용).
  let entry = null;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    entry = readProcEntry(child.pid);
    if (entry) break;
    // 동기 대기 — 스폰 직후 /proc 반영 지연은 수 ms 수준.
    const until = Date.now() + 25;
    while (Date.now() < until) { /* spin */ }
  }
  const task = upsertTask(stateRoot, {
    taskId,
    loopId,
    role,
    pid: child.pid,
    pgid: child.pid, // detached → 새 프로세스 그룹 리더
    starttime: entry?.starttime ?? null,
    model,
    sessionId,
    goal,
    phase: 'STARTING',
    checkpointPath,
    dockerIds: [],
    state: 'RUNNING',
  });
  appendCommandLog(stateRoot, { event: 'TASK_SPAWNED', loopId, taskId, role, pid: child.pid, pgid: child.pid, starttime: entry?.starttime ?? null, logPath });
  return { pid: child.pid, pgid: child.pid, starttime: entry?.starttime ?? null, logPath, task };
}

export function createRuntime({
  stateRoot,
  repoRoot,
  loopId = 'app-dev',
  queuePath = null,
  cycleScript = null,
  spawnImpl = spawnTrackedTask,
  nowMs = () => Date.now(),
} = {}) {
  if (!stateRoot) throw new Error('STATE_ROOT_REQUIRED');
  if (!repoRoot) throw new Error('REPO_ROOT_REQUIRED');
  const cyclePath = cycleScript ?? resolve(repoRoot, 'tools/app-audit/run-ai-dev-cycle.mjs');

  const log = async (entry) => { try { appendCommandLog(stateRoot, entry); } catch { /* 기록 실패가 제어를 막지 않는다 */ } };

  async function status() {
    return buildStatus({ stateRoot, repoRoot, loopId });
  }

  function currentStopDoc() { return readStopState(stateRoot, loopId); }

  async function stop({ reason = 'USER_STOP', by = 'telegram', transport = 'unknown' } = {}) {
    const lock = acquireControlLock(stateRoot, { owner: `stop:${process.pid}` });
    if (!lock.acquired && lock.reason === 'CONTROL_LOCK_HELD') {
      await log({ event: 'STOP_LOCK_BUSY', holder: lock.holder, by });
      // 락 보유자가 실제로 진행 중이다. 중복 /stop 은 여기서 멈추지 않고 아래에서 재검증만 한다.
    }
    try {
      const previous = currentStopDoc();
      const live = liveTasks(stateRoot, loopId);
      const targets = resolveTargets({ stateRoot, loopId });
      const alreadyStopped = previous?.state === 'STOPPED' && live.length === 0 && targets.tree.length === 0;
      const result = await stopTasks({ stateRoot, loopId, reason, by });
      return { ...result, alreadyStopped };
    } finally {
      if (lock.acquired) releaseControlLock(stateRoot, { owner: `stop:${process.pid}` });
    }
  }

  async function resume({ by = 'telegram', transport = 'unknown', taskId = null } = {}) {
    const live = liveTasks(stateRoot, loopId);
    if (live.length > 0) {
      await log({ event: 'RESUME_REFUSED_DUPLICATE', pid: live[0].pid, by });
      return { contract: RUNTIME_CONTRACT, ok: false, reason: 'DUPLICATE_RESUME', pid: live[0].pid };
    }
    const stopDoc = currentStopDoc();
    if (stopDoc?.state === 'RUNNING') {
      await log({ event: 'RESUME_ALREADY_RUNNING_STATE', by });
      return { contract: RUNTIME_CONTRACT, ok: false, reason: 'RESUME_ALREADY_RUNNING_STATE' };
    }
    if (!stopDoc || stopDoc.state !== 'STOPPED') {
      await log({ event: 'RESUME_REFUSED_NO_STOP_STATE', state: stopDoc?.state ?? null, by });
      return { contract: RUNTIME_CONTRACT, ok: false, reason: 'RESUME_REFUSED_NO_STOP_STATE' };
    }
    // 종료 확인: "이전 작업 트리"만 본다.
    // Gateway 자식 전체를 보면 사용자가 채팅을 칠 때마다 생기는 셸까지 '이전 작업'으로 오인해
    // /resume 이 영구히 거부된다(실측: 매 시도마다 새 bash pid 가 잡혀 재개 불가).
    // 따라서 registry 에 등록된 실제 워커 트리만 중복 실행 판정에 쓴다.
    const resolved = resolveTargets({ stateRoot, loopId, includeGatewayWork: false });
    const survivors = resolved.tree.filter((entry) => isSameProcess(entry.pid, entry.starttime).alive);
    if (survivors.length > 0) {
      await log({ event: 'RESUME_REFUSED_CHILD_ALIVE', survivors: survivors.map((entry) => entry.pid), by });
      return { contract: RUNTIME_CONTRACT, ok: false, reason: 'RESUME_REFUSED_CHILD_ALIVE', survived: survivors };
    }

    const checkpointPath = resolve(stateRoot, 'ai-dev-loop', `${loopId}.checkpoint.json`);
    // 재개 허용: STOPPED → RUNNING 으로 바꾼 뒤에만 워커를 띄운다(순서 중요).
    recordRunning(stateRoot, { loopId, reason: 'RESUME', by, taskId: stopDoc.taskId ?? null, phase: stopDoc.phase ?? null, checkpointPath });
    // 재개는 "승인된 체크포인트"만 이어간다 — 큐에 새 작업을 자동 생성하지 않는다(--no-replenish).
    const args = [cyclePath, '--continuous', '--state-root', stateRoot, '--resume', '--no-replenish', '--round', '91'];
    if (queuePath) args.push('--queue', queuePath);
    const spawned = spawnImpl({
      stateRoot, repoRoot, loopId,
      taskId: stopDoc.taskId ?? `RESUME-${new Date(nowMs()).toISOString().slice(11, 19)}`,
      role: 'worker',
      goal: stopDoc.goal ?? null,
      model: 'deepseek-flash',
      command: process.execPath,
      args,
      logName: 'worker.log',
      checkpointPath,
      env: { GATEWAY_CONTROL_RESUMED: '1' },
    });
    await log({ event: 'RESUME_STARTED', pid: spawned.pid, taskId: stopDoc.taskId ?? null, by, transport });
    return {
      contract: RUNTIME_CONTRACT, ok: true, reason: 'RESUME_STARTED',
      pid: spawned.pid, pgid: spawned.pgid, taskId: stopDoc.taskId ?? null,
      phase: stopDoc.phase ?? null, logPath: spawned.logPath,
    };
  }

  /** 새 목표 전환: 실행 중 작업이 있으면 먼저 중단·검증·체크포인트 보존 후 새 작업 시작. */
  async function switchGoal({ goal, by = 'telegram', transport = 'unknown', runner = 'goose', localCommand = null, localArgs = [] } = {}) {
    const text = String(goal ?? '').trim();
    if (!text) return { contract: RUNTIME_CONTRACT, ok: false, reason: 'GOAL_EMPTY' };
    const live = liveTasks(stateRoot, loopId);
    const resolvedBefore = resolveTargets({ stateRoot, loopId });
    let previousStopped = false;
    let previousVerification = null;
    let previousTaskId = null;
    if (live.length > 0 || resolvedBefore.tree.length > 0) {
      previousTaskId = live[live.length - 1]?.taskId ?? resolvedBefore.tasks.slice(-1)[0]?.taskId ?? null;
      const stopResult = await stop({ reason: 'NEW_GOAL_SWITCH', by, transport });
      previousStopped = true;
      previousVerification = stopResult.verification;
      if (stopResult.verification?.allGone !== true) {
        await log({ event: 'SWITCH_REFUSED_CHILDREN_ALIVE', survived: stopResult.survived, by });
        return {
          contract: RUNTIME_CONTRACT, ok: false, reason: 'PREVIOUS_CHILDREN_ALIVE',
          previousStopped, previousTaskId, previousVerification, survived: stopResult.survived,
        };
      }
    }
    // 체크포인트 보존(삭제 금지) — 재개에 쓸 수 있게 복사본을 남긴다.
    const checkpointPath = resolve(stateRoot, 'ai-dev-loop', `${loopId}.checkpoint.json`);
    if (existsSync(checkpointPath)) {
      try {
        const preserved = resolve(ensureControlDir(stateRoot), 'preserved', `${loopId}.checkpoint.${new Date(nowMs()).toISOString().replace(/[:.]/gu, '-')}.json`);
        mkdirSync(dirname(preserved), { recursive: true, mode: 0o700 });
        copyFileSync(checkpointPath, preserved);
        await log({ event: 'CHECKPOINT_PRESERVED', path: preserved });
      } catch (error) {
        await log({ event: 'CHECKPOINT_PRESERVE_FAILED', reason: String(error?.message ?? 'UNKNOWN').slice(0, 120) });
      }
    }

    const taskId = `GOAL-${new Date(nowMs()).toISOString().replace(/[:.]/gu, '-')}`;
    let spawned;
    if (runner === 'goose') {
      spawned = spawnImpl({
        stateRoot, repoRoot, loopId, taskId, role: 'goal',
        goal: text,
        model: 'deepseek-flash',
        command: '/root/.local/bin/goose',
        args: ['run', '--no-session', '-t', text],
        logName: `goal-${taskId}.log`,
        checkpointPath,
        env: { GOOSE_MODE: 'auto' },
      });
    } else if (runner === 'local' && localCommand) {
      // 로컬 실행기: 임의의 장기 작업을 추적 대상으로 띄운다(제어 경로 실측/운영 도구용).
      spawned = spawnImpl({
        stateRoot, repoRoot, loopId, taskId, role: 'worker', goal: text, model: 'local-command',
        command: localCommand, args: localArgs, logName: `goal-${taskId}.log`, checkpointPath,
      });
    } else {
      spawned = spawnImpl({
        stateRoot, repoRoot, loopId, taskId, role: 'worker', goal: text, model: 'deepseek-flash',
        command: process.execPath, args: [cyclePath, '--continuous', '--state-root', stateRoot], logName: 'worker.log',
        checkpointPath,
      });
    }
    recordRunning(stateRoot, { loopId, reason: 'NEW_GOAL', by, taskId, goal: text, checkpointPath });
    await log({ event: 'GOAL_STARTED', taskId, pid: spawned.pid, by, transport, runner });
    return { contract: RUNTIME_CONTRACT, ok: true, reason: 'GOAL_STARTED', taskId, goal: text, pid: spawned.pid, pgid: spawned.pgid, previousStopped, previousTaskId, previousVerification, logPath: spawned.logPath };
  }

  return {
    contract: RUNTIME_CONTRACT,
    stateRoot, repoRoot, loopId,
    stop, status, resume, switchGoal, log,
    formatStatus: formatStatusText,
  };
}

export { sleep, recordStopped };
