/**
 * runtime.mjs — 제어 명령의 실제 구현(stop / status / resume / switchGoal).
 *
 * 핵심 설계:
 *   Gateway(텔레그램 봇)와 "작업 실행 프로세스"는 완전히 분리되어 있다.
 *   제어 평면은 작업을 detached(자체 프로세스 그룹)로 띄우고, pid/pgid/starttime 을 registry 에 남긴다.
 *   따라서 /stop 은 Gateway 를 죽이지 않고 작업 트리만 정확히 종료할 수 있다.
 */
import { spawn, execFileSync } from 'node:child_process';
import { openSync, mkdirSync, copyFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { buildStatus, formatStatusText, readLoopCheckpoint } from './status-report.mjs';
import { hasRealWork, liveTasks, resolveTargets, stopTasks } from './task-control.mjs';
import { isSameProcess, readProcEntry } from './proc-table.mjs';
import {
  acquireControlLock, appendCommandLog, ensureControlDir, readStopState, recordRunning, recordState, recordStopped, releaseControlLock, upsertTask,
} from './state-store.mjs';
import { readPendingDirectives } from './directive-inbox.mjs';
import { MAX_GOAL_CHARS } from './commands.mjs';

export const RUNTIME_CONTRACT = 'goose-gateway-control-runtime/v1';

function sleep(ms) { return new Promise((done) => { setTimeout(done, ms); }); }

/**
 * 보류/전환 시점의 작업 스냅샷(요구 4).
 *
 * "체크포인트 파일이 있다"만으로는 사용자가 물었을 때 완료/미완료 단계·수정 파일·테스트 결과를
 * 답할 수 없다. 그래서 전환 시점에 실제 상태를 한 문서로 떠서 stop-state 에 보존한다.
 */
export function collectWorkSnapshot({ repoRoot = null, summary = null, checkpoint = null, directives = [], nowMs = Date.now() } = {}) {
  const cp = checkpoint ?? null;
  const completedRaw = Array.isArray(cp?.completedTasks) ? cp.completedTasks : [];
  const doneSteps = completedRaw.map((entry) => (typeof entry === 'string' ? entry : entry?.taskId)).filter(Boolean).slice(-50);
  const pendingSteps = [];
  if (cp?.taskId && !doneSteps.includes(cp.taskId)) pendingSteps.push(`미완료 작업: ${cp.taskId}`);
  if (cp?.phase) pendingSteps.push(`재개 시 이어갈 단계: ${cp.phase}`);
  if (Number.isFinite(Number(cp?.phaseIndex)) && Number(cp.phaseIndex) >= 0) pendingSteps.push(`단계 인덱스: ${cp.phaseIndex}`);

  let changedFiles = [];
  if (repoRoot) {
    try {
      const out = execFileSync('git', ['-C', String(repoRoot), 'status', '--porcelain'], { encoding: 'utf8', timeout: 5_000, maxBuffer: 1 << 20 });
      changedFiles = out.split('\n').map((line) => line.trim()).filter(Boolean).slice(0, 40);
    } catch { changedFiles = []; }
  }

  const testResults = [];
  if (cp?.status) testResults.push(`checkpoint.status=${cp.status}`);
  if (cp?.lastErrorCode) testResults.push(`lastErrorCode=${cp.lastErrorCode}`);
  if (Array.isArray(cp?.isolatedFailures) && cp.isolatedFailures.length > 0) testResults.push(`isolatedFailures=${cp.isolatedFailures.length}`);

  return {
    taskId: cp?.taskId ?? summary?.task?.taskId ?? null,
    goal: summary?.task?.goal ?? null,
    phase: cp?.phase ?? summary?.task?.phase ?? null,
    doneSteps,
    pendingSteps,
    changedFiles,
    testResults,
    inflightTools: (summary?.processes?.taskPids ?? []).map((entry) => `pid ${entry.pid}(${entry.comm})`).slice(0, 20),
    nextActions: [...pendingSteps],
    directives: (directives ?? []).map((entry) => `[${entry.kind}] ${String(entry.text).slice(0, 160)}`).slice(-10),
    priority: (directives ?? []).filter((entry) => entry.kind === 'priority').slice(-1)[0]?.meta?.rank ?? null,
    capturedAtIso: new Date(nowMs).toISOString(),
  };
}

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

  /** 체크포인트 보존 사본(삭제 금지). 반환: 절대경로 또는 null. */
  function preserveCheckpoint(label = 'suspend') {
    const checkpointPath = resolve(stateRoot, 'ai-dev-loop', `${loopId}.checkpoint.json`);
    if (!existsSync(checkpointPath)) return null;
    try {
      const stamp = new Date(nowMs()).toISOString().replace(/[:.]/gu, '-');
      const target = resolve(ensureControlDir(stateRoot), 'preserved', `${loopId}.checkpoint.${label}.${stamp}.json`);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      copyFileSync(checkpointPath, target);
      return target;
    } catch { return null; }
  }

  /**
   * 보류(SUSPENDED). /stop(STOPPED) 과 구분한다.
   *   - 프로세스는 실제로 종료하고 /proc 로 확인한다.
   *   - 체크포인트·완료 단계·수정 파일·테스트 결과·지시를 work 스냅샷으로 보존한다.
   *   - 상태는 SUSPENDED 로 남겨 재개(/resume)가 가능하고, 자동 재개는 금지된다.
   */
  async function suspend({ reason = 'USER_SUSPEND', by = 'telegram', transport = 'unknown' } = {}) {
    const summary = await status();
    const checkpoint = readLoopCheckpoint(stateRoot, loopId).doc;
    const directives = readPendingDirectives(stateRoot);
    const work = collectWorkSnapshot({ repoRoot, summary, checkpoint, directives, nowMs: nowMs() });
    recordState(stateRoot, 'SUSPENDING', {
      loopId, reason, by,
      taskId: work.taskId, goal: work.goal, phase: work.phase, work,
      checkpointPath: resolve(stateRoot, 'ai-dev-loop', `${loopId}.checkpoint.json`),
    });
    const preserved = preserveCheckpoint('suspend');
    const lock = acquireControlLock(stateRoot, { owner: `suspend:${process.pid}` });
    try {
      const result = await stopTasks({ stateRoot, loopId, reason, by, finalState: 'SUSPENDED', work });
      const doc = recordState(stateRoot, 'SUSPENDED', { loopId, reason, by, work, preservedCheckpointPath: preserved });
      await log({ event: 'SUSPEND_DONE', reason, by, taskId: work.taskId, allGone: result.verification?.allGone === true, preserved, stopSeq: doc.stopSeq });
      return { ...result, state: 'SUSPENDED', work, preservedCheckpointPath: preserved, stopSeq: doc.stopSeq };
    } finally {
      if (lock.acquired) releaseControlLock(stateRoot, { owner: `suspend:${process.pid}` });
    }
  }

  async function resume({ by = 'telegram', transport = 'unknown', taskId = null } = {}) {
    const live = liveTasks(stateRoot, loopId);
    if (live.length > 0) {
      await log({ event: 'RESUME_REFUSED_DUPLICATE', pid: live[0].pid, by });
      return { contract: RUNTIME_CONTRACT, ok: false, reason: 'DUPLICATE_RESUME', pid: live[0].pid };
    }
    const stopDoc = currentStopDoc();
    if (stopDoc?.state === 'RUNNING' || stopDoc?.state === 'RESUMING') {
      await log({ event: 'RESUME_ALREADY_RUNNING_STATE', by, state: stopDoc?.state ?? null });
      return { contract: RUNTIME_CONTRACT, ok: false, reason: 'RESUME_ALREADY_RUNNING_STATE' };
    }
    // 재개 가능: 중단(STOPPED) + 보류(SUSPENDED). 그 외에는 재개할 작업이 없다.
    if (!stopDoc || !['STOPPED', 'SUSPENDED'].includes(stopDoc.state)) {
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
    // 보류 시점의 체크포인트로 되돌린다(요구 4: "중단 당시 체크포인트"). 현재 파일은 백업한다.
    let restoredFrom = null;
    if (stopDoc.state === 'SUSPENDED' && stopDoc.preservedCheckpointPath && existsSync(stopDoc.preservedCheckpointPath)) {
      try {
        if (existsSync(checkpointPath)) {
          const backup = resolve(ensureControlDir(stateRoot), 'preserved', `${loopId}.checkpoint.pre-resume.${new Date(nowMs()).toISOString().replace(/[:.]/gu, '-')}.json`);
          mkdirSync(dirname(backup), { recursive: true, mode: 0o700 });
          copyFileSync(checkpointPath, backup);
        }
        copyFileSync(stopDoc.preservedCheckpointPath, checkpointPath);
        restoredFrom = stopDoc.preservedCheckpointPath;
        await log({ event: 'CHECKPOINT_RESTORED', from: restoredFrom, to: checkpointPath });
      } catch (error) {
        await log({ event: 'CHECKPOINT_RESTORE_FAILED', reason: String(error?.message ?? 'UNKNOWN').slice(0, 120) });
      }
    }
    // 재개 진행 상태를 먼저 기록한다(스폰 실패 시 원상 복구).
    recordState(stateRoot, 'RESUMING', { loopId, reason: 'RESUME', by, taskId: stopDoc.taskId ?? null, phase: stopDoc.phase ?? null, checkpointPath });
    // 재개는 "승인된 체크포인트"만 이어간다 — 큐에 새 작업을 자동 생성하지 않는다(--no-replenish).
    const args = [cyclePath, '--continuous', '--state-root', stateRoot, '--resume', '--no-replenish', '--round', '91'];
    if (queuePath) args.push('--queue', queuePath);
    let spawned;
    try {
      spawned = spawnImpl({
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
    } catch (error) {
      // 스폰 실패 → RESUMING 에 머무르면 이후 /resume 이 영구 거부된다. 원래 상태로 되돌린다.
      recordState(stateRoot, stopDoc.state, { loopId, reason: 'RESUME_SPAWN_FAILED', by, taskId: stopDoc.taskId ?? null, phase: stopDoc.phase ?? null, checkpointPath });
      await log({ event: 'RESUME_SPAWN_FAILED', reason: String(error?.code ?? error?.message ?? 'UNKNOWN').slice(0, 120) });
      return { contract: RUNTIME_CONTRACT, ok: false, reason: 'RESUME_SPAWN_FAILED' };
    }
    recordRunning(stateRoot, { loopId, reason: 'RESUME', by, taskId: stopDoc.taskId ?? null, phase: stopDoc.phase ?? null, checkpointPath });
    await log({ event: 'RESUME_STARTED', pid: spawned.pid, taskId: stopDoc.taskId ?? null, by, transport, restoredFrom });
    return {
      contract: RUNTIME_CONTRACT, ok: true, reason: 'RESUME_STARTED',
      pid: spawned.pid, pgid: spawned.pgid, taskId: stopDoc.taskId ?? null,
      phase: stopDoc.phase ?? null, logPath: spawned.logPath, restoredFrom,
      work: stopDoc.work ?? null,
    };
  }

  /**
   * "이전 작업 이어서 해" — 보류된 체크포인트에서 재개(요구 4 C).
   * 진행 중 작업이 있으면 중복 실행하지 않고 거부한다.
   */
  async function resumePrevious({ by = 'telegram', transport = 'unknown' } = {}) {
    const live = liveTasks(stateRoot, loopId);
    if (live.length > 0) return { contract: RUNTIME_CONTRACT, ok: false, reason: 'DUPLICATE_RESUME', pid: live[0].pid };
    const doc = currentStopDoc();
    const candidates = [];
    if (doc?.preservedCheckpointPath && existsSync(doc.preservedCheckpointPath)) candidates.push(doc.preservedCheckpointPath);
    const preservedDir = resolve(ensureControlDir(stateRoot), 'preserved');
    try {
      // 파일명 정렬이 아니라 "실제 보존 시각(mtime)" 최신순으로 고른다.
      const names = readdirSync(preservedDir)
        .filter((name) => name.endsWith('.json') && !name.includes('pre-resume'))
        .map((name) => {
          const path = resolve(preservedDir, name);
          let mtimeMs = 0;
          try { mtimeMs = statSync(path).mtimeMs; } catch { mtimeMs = 0; }
          return { path, mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const entry of names) candidates.push(entry.path);
    } catch { /* 보존 디렉터리 없음 */ }
    const preserved = candidates.find((path) => existsSync(path));
    if (!preserved) {
      await log({ event: 'RESUME_PREVIOUS_NO_CHECKPOINT', by, transport });
      return { contract: RUNTIME_CONTRACT, ok: false, reason: 'NO_PRESERVED_CHECKPOINT' };
    }
    recordState(stateRoot, 'SUSPENDED', {
      loopId, reason: 'RESUME_PREVIOUS', by,
      taskId: doc?.work?.taskId ?? doc?.taskId ?? null,
      goal: doc?.work?.goal ?? doc?.goal ?? null,
      work: doc?.work ?? null,
      preservedCheckpointPath: preserved,
    });
    await log({ event: 'RESUME_PREVIOUS', by, transport, preserved });
    return resume({ by, transport });
  }

  /**
   * 새 목표 전환: 실행 중 작업이 있으면 먼저 보류·검증·체크포인트 보존 후 새 작업 시작.
   * mode='suspend'  → 기존 작업은 SUSPENDED 로 보존(재개 가능, 기본값)
   * mode='stop'     → 기존 작업을 STOPPED 로 완전 중단
   */
  async function switchGoal({ goal, by = 'telegram', transport = 'unknown', runner = 'goose', localCommand = null, localArgs = [], mode = 'suspend' } = {}) {
    const text = String(goal ?? '').trim();
    if (!text) return { contract: RUNTIME_CONTRACT, ok: false, reason: 'GOAL_EMPTY' };
    // 요구 2: 장문 메시지 전체를 goal 로 실행하지 않는다(마지막 방어선 — 라우터를 우회한 호출도 차단).
    if (text.length > MAX_GOAL_CHARS || /[\r\n]/u.test(text)) {
      await log({ event: 'GOAL_REJECTED', reason: 'GOAL_TOO_LONG_OR_MULTILINE', length: text.length, max: MAX_GOAL_CHARS, by, preview: text.replace(/\s+/gu, ' ').slice(0, 120) });
      return { contract: RUNTIME_CONTRACT, ok: false, reason: 'GOAL_REJECTED_TOO_LONG', length: text.length, max: MAX_GOAL_CHARS };
    }
    const live = liveTasks(stateRoot, loopId);
    const resolvedBefore = resolveTargets({ stateRoot, loopId });
    // 일시적 채팅 셸을 "진행 중 작업"으로 오인해 자기 자신을 죽이지 않도록 실제 작업만 판정한다.
    const realWork = live.length > 0 ? { real: true, source: 'registry' } : hasRealWork({ stateRoot, loopId });
    await log({ event: 'SWITCH_PRECHECK', live: live.length, realWork: realWork.real, source: realWork.source, by });
    let previousStopped = false;
    let previousVerification = null;
    let previousTaskId = null;
    let preservedCheckpointPath = null;
    let previousWork = null;
    if (live.length > 0 || realWork.real) {
      previousTaskId = live[live.length - 1]?.taskId ?? resolvedBefore.tasks.slice(-1)[0]?.taskId ?? null;
      const holdResult = mode === 'stop'
        ? await stop({ reason: 'NEW_GOAL_SWITCH', by, transport })
        : await suspend({ reason: 'NEW_GOAL_SWITCH', by, transport });
      previousStopped = true;
      previousVerification = holdResult.verification;
      preservedCheckpointPath = holdResult.preservedCheckpointPath ?? null;
      previousWork = holdResult.work ?? null;
      if (holdResult.verification?.allGone !== true) {
        await log({ event: 'SWITCH_REFUSED_CHILDREN_ALIVE', survived: holdResult.survived, by });
        return {
          contract: RUNTIME_CONTRACT, ok: false, reason: 'PREVIOUS_CHILDREN_ALIVE',
          previousStopped, previousTaskId, previousVerification, preservedCheckpointPath, survived: holdResult.survived,
        };
      }
    }
    // 체크포인트 보존(삭제 금지) — 재개에 쓸 수 있게 복사본을 남긴다.
    const checkpointPath = resolve(stateRoot, 'ai-dev-loop', `${loopId}.checkpoint.json`);
    if (!preservedCheckpointPath) preservedCheckpointPath = preserveCheckpoint('switch');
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
    return {
      contract: RUNTIME_CONTRACT, ok: true, reason: 'GOAL_STARTED', taskId, goal: text, pid: spawned.pid, pgid: spawned.pgid,
      previousStopped, previousTaskId, previousVerification, previousWork, preservedCheckpointPath, mode, logPath: spawned.logPath,
    };
  }

  return {
    contract: RUNTIME_CONTRACT,
    stateRoot, repoRoot, loopId,
    stop, suspend, status, resume, resumePrevious, switchGoal, log,
    formatStatus: formatStatusText,
  };
}

export { sleep, recordStopped };
