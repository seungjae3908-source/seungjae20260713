/**
 * task-control.mjs — 실제 종료(SIGTERM → 제한시간 → SIGKILL)와 사후 검증.
 *
 * 원칙:
 *   1) 죽이기 전에 STOPPED 를 디스크에 먼저 기록한다. (재시작 자동 재개 차단)
 *   2) pid 만 믿지 않는다. /proc/<pid>/stat 의 starttime 이 등록 시점과 같아야 같은 프로세스다.
 *   3) 보호 프로세스는 절대 건드리지 않는다(Gateway 자신, PM2 daemon, BTC Grid, PID 1, 자기 자신).
 *   4) 프로세스 그룹(pgid)에 먼저 SIGTERM → 제한 시간 내 안 죽으면 그 작업에만 SIGKILL.
 *   5) "끝났다"는 응답은 /proc 재검증으로만 만든다. 살아남았으면 survived 에 남긴다.
 */
import { execFile } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { collectTree, isSameProcess, listProcesses, readProcEntry } from './proc-table.mjs';
import { readRegistry, recordStopped, attachStopVerification, upsertTask, patchTask, appendCommandLog } from './state-store.mjs';

export const STOP_CONTRACT = 'goose-gateway-control-stop/v1';
export const TERM_GRACE_MS = 6_000;
export const KILL_GRACE_MS = 4_000;

/** 절대 죽이면 안 되는 프로세스(동적 탐지). */
export function protectedPidSet({ selfPid = process.pid, processes = null } = {}) {
  const set = new Set([1, Number(selfPid)]);
  const table = processes ?? listProcesses();
  for (const entry of table) {
    const cmd = String(entry.cmdline ?? '');
    // Goose Gateway 자신 — 제어 평면은 Gateway 와 분리되어 있고 Gateway 는 죽이지 않는다.
    if (/goose\s+gateway\s+start/u.test(cmd)) set.add(entry.pid);
    // PM2 daemon — 앱 운영 프로세스 관리자.
    if (/PM2\s+v?\d|God Daemon/u.test(cmd)) set.add(entry.pid);
    // 보호 대상: BTC Grid paper-forward daemon.
    if (/paper-forward\/daemon\.js/u.test(cmd)) set.add(entry.pid);
    // tmux 세션을 소유한 셸(=gateway 의 부모)도 보호한다.
    if (/tmux new-session/u.test(cmd)) set.add(entry.pid);
  }
  try {
    const pm2Pid = Number(readFileSync('/root/.pm2/pm2.pid', 'utf8').trim());
    if (Number.isSafeInteger(pm2Pid) && pm2Pid > 0) set.add(pm2Pid);
  } catch { /* pm2 pid 파일 없음 */ }
  return set;
}

export function isDockerAvailable() {
  return existsSync('/var/run/docker.sock');
}

/**
 * 작업 트리에서 Docker 컨테이너 ID 를 찾는다.
 * 컨테이너는 프로세스가 아니라서 pid 로 죽일 수 없다. 대신 containerd shim 의
 * cmdline(`... -id <64hex> -address ...`)에 컨테이너 ID 가 들어 있으므로 그것을 수집한다.
 * (docker run 클라이언트만 죽이면 컨테이너는 계속 살아 있으므로 반드시 별도로 중단해야 한다.)
 */
export function discoverDockerIdsFromTree(tree = []) {
  const ids = new Set();
  for (const entry of tree) {
    const cmd = String(entry.cmdline ?? '');
    const shimMatch = /containerd-shim[^-]*-runc-v2[^]*?-id\s+([0-9a-f]{12,64})/u.exec(cmd);
    if (shimMatch) ids.add(shimMatch[1]);
    const runMatch = /--cidfile\s+(\S+)/u.exec(cmd);
    if (runMatch) ids.add(runMatch[1]);
  }
  return [...ids];
}

function runDocker(args, timeoutMs = 15_000) {
  return new Promise((done) => {
    execFile('docker', args, { timeout: timeoutMs }, (error, stdout, stderr) => {
      done({ ok: !error, stdout: String(stdout ?? '').trim(), stderr: String(stderr ?? '').trim(), code: error?.code ?? 0 });
    });
  });
}

function sleep(ms) { return new Promise((done) => { setTimeout(done, ms); }); }

/**
 * 종료 대상 계산.
 * registry 의 살아있는 작업 + 추가 roots + 그 자손 전체.
 */
export function resolveTargets({ stateRoot, loopId = null, extraRoots = [], processes = null } = {}) {
  const table = processes ?? listProcesses();
  const registry = readRegistry(stateRoot);
  const tasks = registry.tasks.filter((task) => (loopId ? task.loopId === loopId : true));
  const roots = [];
  const startTimeByPid = new Map();
  for (const task of tasks) {
    if (!task.pid) continue;
    // supervisor(watchdog)는 제어 평면의 감시자다 — /stop 대상이 아니다.
    // (STOPPED 를 읽고 스스로 대기하며, /resume 이후 연속 실행을 이어간다.)
    if (task.supervisor === true) continue;
    const check = isSameProcess(task.pid, task.starttime);
    if (!check.alive) continue;
    roots.push(task.pid);
    startTimeByPid.set(task.pid, task.starttime);
    if (task.pgid && !startTimeByPid.has(task.pgid) && readProcEntry(task.pgid)) {
      roots.push(task.pgid);
      startTimeByPid.set(task.pgid, null);
    }
  }
  for (const pid of extraRoots) {
    const id = Number(pid);
    if (!Number.isSafeInteger(id) || id <= 0) continue;
    const entry = readProcEntry(id);
    if (entry && entry.alive) roots.push(id);
  }
  const uniqueRoots = [...new Set(roots)];
  const tree = collectTree(uniqueRoots, table);
  return { tasks, roots: uniqueRoots, tree, startTimeByPid, registry };
}

/** SIGKILL 후에도 남았는지 확인해 "실제로 죽었다"를 증명한다. */
export function verifyGone(targets, { processes = null } = {}) {
  const table = processes ?? listProcesses();
  const byPid = new Map(table.map((entry) => [entry.pid, entry]));
  const survived = [];
  for (const target of targets) {
    const entry = byPid.get(target.pid);
    if (!entry) continue;
    // starttime 이 다르면 pid 재사용 → 원래 프로세스는 죽은 것으로 본다.
    if (target.starttime !== null && target.starttime !== undefined && Number(entry.starttime) !== Number(target.starttime)) continue;
    if (entry.state === 'Z') continue; // 좀비는 이미 종료됨(부모가 회수 대기)
    survived.push({ pid: entry.pid, pgid: entry.pgid, starttime: entry.starttime, comm: entry.comm });
  }
  return { allGone: survived.length === 0, survived };
}

function signalTarget(pid, signal, { pgid = false } = {}) {
  try {
    process.kill(pgid ? -Number(pid) : Number(pid), signal);
    return { pid, signal, ok: true };
  } catch (error) {
    return { pid, signal, ok: false, code: error?.code ?? 'UNKNOWN' };
  }
}

/**
 * 작업 중단. 반환값은 실제 /proc 검증 결과를 담는다.
 */
export async function stopTasks({
  stateRoot,
  loopId = 'app-dev',
  reason = 'USER_STOP',
  by = 'telegram',
  extraRoots = [],
  termGraceMs = TERM_GRACE_MS,
  killGraceMs = KILL_GRACE_MS,
  stopDocker = true,
  protectedPids = null,
  processes = null,
  nowMs = Date.now(),
} = {}) {
  if (!stateRoot) throw new Error('STATE_ROOT_REQUIRED');
  const before = resolveTargets({ stateRoot, loopId, extraRoots, processes });
  const protectedSet = protectedPids ?? protectedPidSet({ processes });
  const dockerIds = [...new Set([...before.tasks.flatMap((task) => task.dockerIds ?? []), ...discoverDockerIdsFromTree(before.tree)])];

  // 0) 대상이 없어도 STOPPED 는 기록한다 — "죽일 게 없다"와 "재개 금지"는 다르다.
  const primaryTask = before.tasks.filter((task) => task.state === 'RUNNING').slice(-1)[0] ?? before.tasks.slice(-1)[0] ?? null;
  const stopped = recordStopped(stateRoot, {
    loopId,
    reason,
    by,
    taskId: primaryTask?.taskId ?? null,
    goal: primaryTask?.goal ?? null,
    phase: primaryTask?.phase ?? null,
    checkpointPath: primaryTask?.checkpointPath ?? null,
    resumeAllowed: true,
  });

  // 1) 보호 프로세스 제외 + pid 재사용 확인
  const eligible = before.tree.filter((entry) => {
    if (protectedSet.has(entry.pid)) return false;
    if (entry.pid === process.pid) return false;
    return true;
  });
  const skippedProtected = before.tree.filter((entry) => protectedSet.has(entry.pid)).map((entry) => ({ pid: entry.pid, comm: entry.comm }));
  if (eligible.length === 0) {
    const verification = { allGone: true, survived: [], checked: 0 };
    attachStopVerification(stateRoot, verification);
    const doc = patchTask(stateRoot, { taskId: primaryTask?.taskId ?? '', role: primaryTask?.role ?? 'worker', patch: { state: 'STOPPED', stoppedAtIso: new Date(nowMs).toISOString(), stopVerification: verification } });
    appendCommandLog(stateRoot, { event: 'STOP_NO_TARGETS', loopId, reason, by, skippedProtected, doc: doc?.taskId ?? null });
    return Object.freeze({
      contract: STOP_CONTRACT, ok: true, loopId, reason, by, state: stopped.state,
      targets: [], terminated: [], survived: [], skippedProtected, docker: [], verification, stoppedDoc: stopped, atIso: new Date(nowMs).toISOString(),
    });
  }

  // 2) 그룹 단위 SIGTERM(자손까지 함께) → 개별 SIGTERM
  const groupRoots = [...new Set(eligible.filter((entry) => entry.depth === 0).map((entry) => entry.pgid || entry.pid))];
  const signals = [];
  for (const pgid of groupRoots) signals.push(signalTarget(pgid, 'SIGTERM', { pgid: true }));
  for (const entry of eligible) signals.push(signalTarget(entry.pid, 'SIGTERM'));

  // 3) 제한 시간 대기(폴링). 모두 사라지면 즉시 종료.
  const deadline = Date.now() + Math.max(500, termGraceMs);
  let after = verifyGone(eligible);
  while (!after.allGone && Date.now() < deadline) {
    await sleep(150);
    after = verifyGone(eligible);
  }

  // 4) SIGKILL — 살아남은 그 작업에만.
  const killed = [];
  if (!after.allGone) {
    for (const survivor of after.survived) {
      killed.push(signalTarget(survivor.pgid || survivor.pid, 'SIGKILL', { pgid: true }));
      killed.push(signalTarget(survivor.pid, 'SIGKILL'));
    }
    const killDeadline = Date.now() + Math.max(300, killGraceMs);
    after = verifyGone(eligible);
    while (!after.allGone && Date.now() < killDeadline) {
      await sleep(100);
      after = verifyGone(eligible);
    }
  }

  // 5) Docker 컨테이너(존재하는 호스트에서만). 실패는 정직하게 기록.
  const dockerResults = [];
  if (stopDocker && dockerIds.length > 0 && isDockerAvailable()) {
    for (const id of dockerIds) {
      const stop = await runDocker(['stop', '--time', '5', id]);
      let inspect = await runDocker(['inspect', '--format', '{{.State.Running}}', id]);
      let stillRunning = inspect.stdout === 'true';
      if (stillRunning) {
        // SIGTERM 유예 내 종료 실패 → 그 컨테이너만 강제 중단.
        await runDocker(['kill', id]);
        await sleep(300);
        inspect = await runDocker(['inspect', '--format', '{{.State.Running}}', id]);
        stillRunning = inspect.stdout === 'true';
      }
      dockerResults.push({ id, stopped: stop.ok && !stillRunning, stillRunning, forcedKill: stop.ok && !stillRunning && inspect.stdout !== '', stderr: stop.stderr.slice(0, 120) });
    }
  } else if (dockerIds.length > 0) {
    for (const id of dockerIds) dockerResults.push({ id, stopped: false, reason: 'DOCKER_UNAVAILABLE' });
  }

  const containersGone = dockerResults.every((entry) => entry.stillRunning !== true);
  const verification = { allGone: after.allGone && containersGone, survived: after.survived, containersSurvived: dockerResults.filter((entry) => entry.stillRunning === true).map((entry) => entry.id), checked: eligible.length };
  const terminated = eligible.filter((entry) => !after.survived.some((s) => s.pid === entry.pid)).map((entry) => ({ pid: entry.pid, comm: entry.comm, depth: entry.depth }));
  attachStopVerification(stateRoot, verification);

  for (const task of before.tasks) {
    patchTask(stateRoot, {
      taskId: task.taskId,
      role: task.role,
      patch: {
        state: after.allGone ? 'STOPPED' : 'STOP_INCOMPLETE',
        stoppedAtIso: new Date(nowMs).toISOString(),
        stopVerification: verification,
      },
    });
  }

  appendCommandLog(stateRoot, {
    event: 'STOP_EXECUTED', loopId, reason, by, targets: eligible.length,
    terminated: terminated.length, survived: after.survived, killedWithSigkill: killed.filter((k) => k.ok).length, docker: dockerResults,
  });

  return Object.freeze({
    contract: STOP_CONTRACT,
    ok: after.allGone,
    loopId,
    reason,
    by,
    state: stopped.state,
    stopSeq: stopped.stopSeq,
    targets: eligible.map((entry) => ({ pid: entry.pid, pgid: entry.pgid, comm: entry.comm, depth: entry.depth })),
    signals,
    terminated,
    survived: after.survived,
    skippedProtected,
    docker: dockerResults,
    verification,
    stoppedDoc: stopped,
    atIso: new Date(nowMs).toISOString(),
  });
}

/** 살아있는 추적 작업(중복 실행 차단 판정용). */
export function liveTasks(stateRoot, loopId = null) {
  const registry = readRegistry(stateRoot);
  return registry.tasks
    .filter((task) => (loopId ? task.loopId === loopId : true))
    .filter((task) => task.state === 'RUNNING' || task.state === 'STARTING')
    .filter((task) => isSameProcess(task.pid, task.starttime).alive);
}

export { upsertTask };
