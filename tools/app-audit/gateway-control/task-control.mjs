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
import { clockTicksPerSecond, collectTree, isSameProcess, listProcesses, readProcEntry } from './proc-table.mjs';
import { GATEWAY_SESSION_CWD, discoverAgentTurns, reapAgentTurnChildren, turnWorkChildren } from './agent-turn.mjs';
import { readRegistry, readStopState, recordStopped, recordState, attachStopVerification, upsertTask, patchTask, appendCommandLog } from './state-store.mjs';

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
    // 텔레그램 제어 평면 자신(poll/bridge/dispatch)은 절대 종료 대상이 아니다.
    // 이걸 보호하지 않으면 /stop 이 poller 를 죽여 이후 명령 수신 자체가 불가능해진다.
    if (/gateway-control\/controller\.mjs/u.test(cmd)) set.add(entry.pid);
  }
  // 제어 명령을 실행한 프로세스의 조상(셸 체인)도 보호한다.
  for (const pid of ancestorPids(Number(selfPid))) set.add(pid);
  try {
    const pm2Pid = Number(readFileSync('/root/.pm2/pm2.pid', 'utf8').trim());
    if (Number.isSafeInteger(pm2Pid) && pm2Pid > 0) set.add(pm2Pid);
  } catch { /* pm2 pid 파일 없음 */ }
  return set;
}

/** 주어진 pid 들의 모든 자손(같은 트리 안). 호출자 자신의 명령 체인을 보호하는 데 쓴다. */
export function descendantPids(pids = [], processes = null) {
  const table = processes ?? listProcesses();
  const childrenByParent = new Map();
  for (const entry of table) {
    const parent = Number(entry.ppid);
    if (!childrenByParent.has(parent)) childrenByParent.set(parent, []);
    childrenByParent.get(parent).push(entry.pid);
  }
  const out = new Set();
  const queue = [...pids].map(Number).filter((pid) => Number.isSafeInteger(pid) && pid > 0);
  while (queue.length > 0) {
    const pid = queue.shift();
    for (const child of childrenByParent.get(pid) ?? []) {
      if (out.has(child)) continue;
      out.add(child);
      queue.push(child);
    }
  }
  return out;
}

/** self 의 부모 체인(셸·tmux·gateway). /stop 이 자기 자신의 실행 경로를 끊지 않게 한다. */
export function ancestorPids(selfPid, { maxDepth = 12 } = {}) {
  const out = new Set();
  let pid = Number(selfPid);
  for (let depth = 0; depth < maxDepth; depth += 1) {
    const entry = readProcEntry(pid);
    if (!entry) break;
    out.add(entry.pid);
    const parent = Number(entry.ppid);
    if (!Number.isSafeInteger(parent) || parent <= 1 || parent === pid) break;
    pid = parent;
  }
  return out;
}

/**
 * 실제 개발 작업(DeepSeek 세션)은 Goose Gateway 가 만든 자식 프로세스들이다.
 * 예전에는 run-ai-dev-cycle 로 띄운 작업만 registry 에 등록되어, Gateway 세션 안에서
 * 돌아가는 작업은 /stop 대상이 하나도 없었다(= "끝났다"고 답하고 계속 실행).
 * 여기서는 registry 와 무관하게 /proc 에서 "Gateway 의 자식"을 실제로 찾아낸다.
 * Gateway 자신과 그 부모(tmux)는 절대 root 에 넣지 않는다.
 */
export function discoverGatewayWorkRoots({ processes = null, pattern = /^(?:\S*\/)?goose\s+gateway\s+start/u } = {}) {
  const table = processes ?? listProcesses();
  // cmdline 선두가 goose 실행 파일일 때만 Gateway 로 본다.
  // (tmux cmdline 안에 "goose gateway start" 문자열이 들어 있어 단순 포함검사는 tmux 를 Gateway 로 오인한다.)
  const gatewayPids = new Set(table.filter((entry) => pattern.test(String(entry.cmdline ?? '').trim())).map((entry) => entry.pid));
  if (gatewayPids.size === 0) return { gatewayPids: [], roots: [] };
  const roots = table
    .filter((entry) => gatewayPids.has(Number(entry.ppid)))
    .filter((entry) => !gatewayPids.has(entry.pid))
    .filter((entry) => entry.alive !== false && entry.state !== 'Z')
    .map((entry) => entry.pid);
  return { gatewayPids: [...gatewayPids], roots: [...new Set(roots)] };
}

/**
 * "탈출한" 작업 프로세스 탐지(요구 1-4).
 *
 * 진행 중인 턴은 도구를 실행할 때마다 자식을 만들고, 그 자식이 setsid 로 새 세션을 만들거나
 * 부모가 먼저 죽으면 ppid 가 1 로 바뀐다(reparent). 이런 프로세스는 Gateway 의 직계 자식이
 * 아니므로 discoverGatewayWorkRoots 로는 잡히지 않아 /stop 뒤에도 계속 살아 있었다.
 *
 * 여기서는 (a) 알려진 개발 작업 cmdline 패턴 + (b) reparent(ppid=1/죽은 부모) 또는 새 세션 리더
 * + (c) Gateway 시작 이후에 생성된 프로세스 — 세 조건을 모두 만족하는 것만 후보로 삼는다.
 * 제어 평면(controller.mjs)과 보호 대상은 호출부에서 다시 제외한다.
 */
export const WORK_CMDLINE_PATTERNS = Object.freeze([
  /run-ai-dev-cycle\.mjs/u,
  /ai-dev-loop-scheduler\.mjs/u,
  /ai-dev-watchdog\.mjs/u,
  /(?:^|\s)goose\s+run\b/u,
]);

export function discoverOrphanedWork({ processes = null, minStarttime = null } = {}) {
  const table = processes ?? listProcesses();
  const gateway = table.filter((entry) => /^(?:\S*\/)?goose\s+gateway\s+start/u.test(String(entry.cmdline ?? '').trim()));
  const gatewayStart = gateway.length > 0 ? Math.min(...gateway.map((entry) => Number(entry.starttime ?? 0) || Number.MAX_SAFE_INTEGER)) : null;
  const cutoff = Number.isFinite(minStarttime) ? minStarttime : (Number.isFinite(gatewayStart) ? gatewayStart : null);
  const alivePids = new Set(table.filter((entry) => entry.alive !== false && entry.state !== 'Z').map((entry) => entry.pid));

  const entries = table.filter((entry) => {
    if (entry.alive === false || entry.state === 'Z') return false;
    const cmd = String(entry.cmdline ?? '');
    if (!WORK_CMDLINE_PATTERNS.some((re) => re.test(cmd))) return false;
    // 제어 평면은 작업이 아니다 — 절대 후보에 넣지 않는다.
    if (/gateway-control\/controller\.mjs/u.test(cmd)) return false;
    const reparented = Number(entry.ppid) === 1 || !alivePids.has(Number(entry.ppid));
    const sessionLeader = Number(entry.pid) === Number(entry.session);
    if (!reparented && !sessionLeader) return false;
    if (cutoff !== null && Number(entry.starttime ?? 0) < cutoff) return false;
    return true;
  });

  return {
    cutoff,
    gatewayStart,
    roots: [...new Set(entries.map((entry) => entry.pid))],
    entries: entries.map((entry) => ({ pid: entry.pid, ppid: entry.ppid, pgid: entry.pgid, session: entry.session, starttime: entry.starttime, comm: entry.comm })),
  };
}

/**
 * "실제 개발 작업" 판정(전환/중복 실행 차단용).
 *
 * 목적: 우선순위 전환을 판단할 때, 사용자가 채팅을 칠 때마다 생기는 *일시적 셸*을
 * "진행 중 작업"으로 오인하면 안 된다(실측: /new 가 자기 자신의 셸을 죽였다).
 *
 * 실제 작업으로 보는 조건:
 *   a) registry 에 살아있는 작업이 있다, 또는
 *   b) Gateway 트리에 알려진 작업 cmdline(run-ai-dev-cycle / goose run / scheduler / watchdog)이 있다, 또는
 *   c) Gateway 트리에 transientMs 보다 오래 살아있는 프로세스가 있다(장기 실행 중인 턴).
 * 호출자의 자기 프로세스/조상(ownPids)은 항상 제외한다.
 */
export function processAgeMs(entry, { uptimeMs = null } = {}) {
  const starttime = Number(entry?.starttime ?? 0);
  if (!Number.isFinite(starttime) || starttime <= 0) return null;
  let uptime = uptimeMs;
  if (uptime === null) {
    try {
      const raw = readFileSync('/proc/uptime', 'utf8').trim().split(/\s+/u)[0];
      uptime = Number(raw) * 1000;
    } catch { return null; }
  }
  const startedAtMs = (starttime / clockTicksPerSecond()) * 1000;
  return Math.max(0, uptime - startedAtMs);
}

export function hasRealWork({
  stateRoot,
  loopId = 'app-dev',
  processes = null,
  transientMs = 15_000,
  ownPids = null,
} = {}) {
  const live = liveTasks(stateRoot, loopId).filter((task) => task.role !== 'watchdog');
  if (live.length > 0) return { real: true, source: 'registry', tasks: live.map((task) => task.taskId), pids: live.map((task) => task.pid) };
  const table = processes ?? listProcesses();
  // 세션/게이트웨이 안에서 도는 턴은 registry 에 없다. 그 턴이 실제 도구(작업)를 실행 중일 때만
  // "작업 중"으로 본다. 프롬프트에서 대기 중인 세션(자식 0개)은 작업 중이 아니다.
  const turns = discoverAgentTurns({ processes: table });
  const turnWork = turns.flatMap((turn) => turnWorkChildren(turn, { processes: table }));
  if (turnWork.length > 0) {
    return {
      real: true, source: 'agent-turn',
      tasks: turns.map((turn) => `AGENT-TURN-${turn.pid}`),
      pids: turns.map((turn) => turn.pid),
      workPids: turnWork.map((entry) => entry.pid),
    };
  }
  const roots = discoverGatewayWorkRoots({ processes: table }).roots;
  const tree = collectTree(roots, table);
  const own = new Set(ownPids ?? ancestorPids(process.pid));
  const candidates = tree.filter((entry) => !own.has(entry.pid) && entry.pid !== process.pid);
  const matched = candidates.filter((entry) => WORK_CMDLINE_PATTERNS.some((re) => re.test(String(entry.cmdline ?? ''))));
  if (matched.length > 0) return { real: true, source: 'gateway-work-pattern', pids: matched.map((entry) => entry.pid) };
  const aged = candidates.filter((entry) => {
    const age = processAgeMs(entry);
    return age !== null && age >= transientMs;
  });
  if (aged.length > 0) return { real: true, source: 'long-lived-turn', pids: aged.map((entry) => entry.pid) };
  return { real: false, source: 'none', pids: [] };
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

/**
 * 그룹 신호 대상 계산(순수 함수).
 * 보호 pid 가 속한 그룹은 그룹 단위로 신호하지 않는다 — 그룹 신호는 보호 pid 까지 죽인다.
 */
export function computeGroupRoots(eligible = [], protectedPgids = new Set()) {
  return [...new Set(eligible.filter((entry) => entry.depth === 0).map((entry) => Number(entry.pgid || entry.pid)))]
    .filter((pgid) => Number.isSafeInteger(pgid) && pgid > 0 && !protectedPgids.has(pgid));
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
export function resolveTargets({ stateRoot, loopId = null, extraRoots = [], processes = null, includeGatewayWork = true } = {}) {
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
  const gatewayWork = includeGatewayWork ? discoverGatewayWorkRoots({ processes: table }) : { gatewayPids: [], roots: [] };
  for (const pid of gatewayWork.roots) {
    const id = Number(pid);
    if (!Number.isSafeInteger(id) || id <= 0) continue;
    if (gatewayWork.gatewayPids.includes(id)) continue;
    roots.push(id);
  }
  // detached/setsid/reparent 된 작업도 같은 제어 경로에서 추적한다.
  const orphaned = includeGatewayWork ? discoverOrphanedWork({ processes: table }) : { roots: [], entries: [], cutoff: null };
  for (const pid of orphaned.roots) {
    const id = Number(pid);
    if (!Number.isSafeInteger(id) || id <= 0) continue;
    roots.push(id);
  }
  const uniqueRoots = [...new Set(roots)];
  const tree = collectTree(uniqueRoots, table);
  return { tasks, roots: uniqueRoots, tree, startTimeByPid, registry, gatewayWork, orphaned };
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
  noSignal = false,
  includeGatewayWork = true,
  finalState = 'STOPPED',
  work = null,
  nowMs = Date.now(),
} = {}) {
  if (!stateRoot) throw new Error('STATE_ROOT_REQUIRED');
  const before = resolveTargets({ stateRoot, loopId, extraRoots, processes, includeGatewayWork });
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

  // 보류(SUSPENDED)인 경우: STOPPED 로 잠깐 기록한 뒤 최종 상태로 덮어쓴다.
  // stopSeq 는 한 번만 증가한다(중단 1회 = seq 1회).
  let stateDoc = stopped;
  if (finalState && finalState !== 'STOPPED') {
    stateDoc = recordState(stateRoot, finalState, {
      loopId, reason, by,
      taskId: primaryTask?.taskId ?? null, goal: primaryTask?.goal ?? null, phase: primaryTask?.phase ?? null,
      checkpointPath: primaryTask?.checkpointPath ?? null, work,
    });
  }

  // 1) 보호 프로세스 제외 + pid 재사용 확인
  //    + 호출자 자신의 명령 체인(내 셸/내가 실행한 도구)은 절대 죽이지 않는다.
  //      보호 목록은 개별 pid 기준이므로, 그 자손까지 함께 제외해야 안전하다.
  const selfChain = new Set([...ancestorPids(process.pid), process.pid]);
  const tableForTree = processes ?? listProcesses();
  const selfSubtree = descendantPids([...selfChain], tableForTree);
  // 예외: 명시적으로 추적 중인 작업(registry/extraRoots)은 호출자의 자손이어도 종료 대상이다.
  //   (테스트/운영 도구가 자기가 띄운 마커를 /stop 으로 정리하는 정상 경로)
  const explicitRootPids = new Set();
  for (const task of before.tasks) {
    if (task.supervisor === true) continue;
    if (Number(task.pid) > 0) explicitRootPids.add(Number(task.pid));
  }
  for (const pid of extraRoots) {
    const id = Number(pid);
    if (Number.isSafeInteger(id) && id > 0) explicitRootPids.add(id);
  }
  const explicitSubtree = descendantPids([...explicitRootPids], tableForTree);
  const eligible = before.tree.filter((entry) => {
    if (protectedSet.has(entry.pid)) return false;
    if (selfChain.has(entry.pid)) return false;
    if (entry.pid === process.pid) return false;
    const inSelfSubtree = selfSubtree.has(entry.pid);
    if (inSelfSubtree && !explicitSubtree.has(entry.pid) && !explicitRootPids.has(entry.pid)) return false;
    return true;
  });
  const skippedProtected = before.tree.filter((entry) => protectedSet.has(entry.pid)).map((entry) => ({ pid: entry.pid, comm: entry.comm }));
  if (eligible.length === 0) {
    const verification = { allGone: true, survived: [], checked: 0 };
    attachStopVerification(stateRoot, verification);
    const doc = patchTask(stateRoot, { taskId: primaryTask?.taskId ?? '', role: primaryTask?.role ?? 'worker', patch: { state: 'STOPPED', stoppedAtIso: new Date(nowMs).toISOString(), stopVerification: verification } });
    appendCommandLog(stateRoot, { event: 'STOP_NO_TARGETS', loopId, reason, by, skippedProtected, doc: doc?.taskId ?? null });
    return Object.freeze({
      contract: STOP_CONTRACT, ok: true, loopId, reason, by, state: stateDoc.state, stopSeq: stateDoc.stopSeq,
      targets: [], terminated: [], survived: [], skippedProtected, docker: [], verification, stoppedDoc: stateDoc, work: stateDoc.work ?? null, atIso: new Date(nowMs).toISOString(),
    });
  }

  // 2) 그룹 단위 SIGTERM(자손까지 함께) → 개별 SIGTERM
  //    주의: 그룹 신호는 그룹에 속한 보호 프로세스까지 죽인다(실측: /new 가 자기 셸을 죽임).
  //    보호 pid 가 하나라도 속한 그룹은 그룹 신호를 보내지 않고 개별 신호만 쓴다.
  const table = tableForTree;
  const protectedPgids = new Set();
  for (const entry of table) {
    if (protectedSet.has(entry.pid) || selfChain.has(entry.pid) || selfSubtree.has(entry.pid)) protectedPgids.add(Number(entry.pgid));
  }
  const groupRoots = computeGroupRoots(eligible, protectedPgids);
  const signals = [];
  if (noSignal) {
    // 테스트 전용: 실제 신호를 보내지 않고 대상 계산/영속화/검증 경로만 실행한다.
    signals.push({ pid: null, signal: 'SKIPPED_NO_SIGNAL', ok: false, code: 'NO_SIGNAL' });
  } else {
    for (const pgid of groupRoots) signals.push(signalTarget(pgid, 'SIGTERM', { pgid: true }));
    for (const entry of eligible) signals.push(signalTarget(entry.pid, 'SIGTERM'));
  }

  // 3) 제한 시간 대기(폴링). 모두 사라지면 즉시 종료.
  const deadline = Date.now() + Math.max(500, termGraceMs);
  let after = verifyGone(eligible);
  while (!after.allGone && Date.now() < deadline) {
    await sleep(150);
    after = verifyGone(eligible);
  }

  // 4) SIGKILL — 살아남은 그 작업에만.
  const killed = [];
  if (!noSignal && !after.allGone) {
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
    event: 'STOP_EXECUTED', loopId, reason, by, targets: eligible.length, finalState: stateDoc.state,
    orphaned: before.orphaned?.entries ?? [], gatewayWorkRoots: before.gatewayWork?.roots ?? [],
    terminated: terminated.length, survived: after.survived, killedWithSigkill: killed.filter((k) => k.ok).length, docker: dockerResults,
  });

  return Object.freeze({
    contract: STOP_CONTRACT,
    ok: after.allGone,
    loopId,
    reason,
    by,
    state: stateDoc.state,
    stopSeq: stateDoc.stopSeq,
    work: stateDoc.work ?? null,
    targets: eligible.map((entry) => ({ pid: entry.pid, pgid: entry.pgid, comm: entry.comm, depth: entry.depth })),
    signals,
    terminated,
    survived: after.survived,
    skippedProtected,
    docker: dockerResults,
    orphaned: before.orphaned?.entries ?? [],
    gatewayWorkRoots: before.gatewayWork?.roots ?? [],
    verification,
    stoppedDoc: stateDoc,
    atIso: new Date(nowMs).toISOString(),
  });
}

/**
 * STOPPED 상태를 실제로 강제한다.
 *
 * 왜 필요한가:
 *   진행 중인 턴(turn)은 /stop 을 받아도 즉시 끝나지 않는다. 에이전트는 다음 도구 호출을
 *   계속 만들고, 그때마다 Gateway 가 자식 프로세스를 새로 만든다. 한 번 kill 하고 끝내면
 *   "끝났다"고 보고한 뒤에도 작업이 계속되는 바로 그 증상이 재현된다.
 *   따라서 STOPPED 인 동안에는 새로 생긴 작업 자손을 반복해서 제거한다.
 *   /resume(recordRunning) 이 되면 즉시 멈춘다 — 사용자가 재개를 명시한 경우만 예외다.
 */
/**
 * 목표 전환(/new) 직후의 짧은 수거 창.
 *
 * 실측 문제: /new 로 목표를 바꿔도 **이전 대화 턴**이 계속 도구를 띄워 "기존 작업"이 이어졌다.
 * 턴(모델 추론)은 선점할 수 없으므로, 전환 후 cutUntilMs 까지 그 턴이 새로 띄우는
 * 작업 자식만 계속 걷어낸다. 세션/게이트웨이 프로세스는 건드리지 않는다.
 */
export async function reapCutTurns({ stateRoot, loopId = 'app-dev', nowMs = Date.now(), termGraceMs = 150 } = {}) {
  if (!stateRoot) throw new Error('STATE_ROOT_REQUIRED');
  const doc = readStopState(stateRoot, loopId);
  const until = Number(doc?.cutUntilMs ?? 0);
  if (!until || until < Number(nowMs)) return { reaped: false, reason: 'NO_CUT_WINDOW', killed: [] };
  const reaped = await reapAgentTurnChildren({ termGraceMs });
  const killed = reaped.flatMap((entry) => entry.killed ?? []);
  if (killed.length > 0) {
    appendCommandLog(stateRoot, {
      event: 'CUT_TURN_REAPED', loopId, cutTurnPid: doc?.cutTurnPid ?? null,
      killed: killed.map((entry) => ({ pid: entry.pid, comm: entry.comm })).slice(0, 20),
    });
  }
  return { reaped: killed.length > 0, reason: killed.length > 0 ? 'CUT_TURN_REAPED' : 'NOTHING_TO_REAP', killed, cutTurnPid: doc?.cutTurnPid ?? null, untilMs: until };
}

export async function enforceStop({ stateRoot, loopId = 'app-dev', maxTargets = 64, minAgeMs = 4_000, nowMs = Date.now(), processes = null, noSignal = false } = {}) {
  if (!stateRoot) throw new Error('STATE_ROOT_REQUIRED');
  const stop = readStopState(stateRoot, loopId);
  if (!stop || stop.state !== 'STOPPED') return { enforced: false, reason: 'NOT_STOPPED', killed: [], checked: 0 };
  // 세션/게이트웨이 턴 안에서 도는 작업 자식도 STOPPED 인 동안 계속 수거한다.
  // (턴 루트 프로세스는 보호 — 죽이면 대화 상대/세션이 사라진다)
  // STOPPED 중 세션 턴 자식 수거는 **텔레그램(게이트웨이) 세션 턴** 또는 실제 작업 패턴에만 적용한다.
  // 사람이 쓰는 터미널 세션의 자식은 "지금 사용자가 실행 중인 명령"이므로 죽이면 안 된다.
  const turnReaped = await reapAgentTurnChildren({
    termGraceMs: 150,
    shouldReap: (turn, child) => {
      if (GATEWAY_SESSION_CWD.test(String(turn?.cwd ?? ''))) return true;
      const cmd = String(child?.cmdline ?? '');
      return WORK_CMDLINE_PATTERNS.some((re) => re.test(cmd));
    },
  });
  const table = processes ?? listProcesses();
  const discovered = discoverGatewayWorkRoots({ processes: table });
  const orphaned = discoverOrphanedWork({ processes: table });
  const protectedSet = protectedPidSet({ processes: table });
  // Gateway 직계 자식 + 탈출(detached) 작업을 함께 재수거한다.
  const tree = collectTree([...discovered.roots, ...orphaned.roots], table);
  // 제어 평면 명령(poll/bridge/dispatch)과 그 자손은 절대 죽이지 않는다.
  // (STOPPED 를 강제하는 도중에 /status·/resume 처리기가 죽으면 제어 기능 자체가 사라진다)
  const controlPids = table.filter((entry) => /gateway-control\/controller\.mjs/u.test(String(entry.cmdline ?? ''))).map((entry) => entry.pid);
  const controlSubtree = descendantPids(controlPids, table);
  const workMatched = new Set(tree.filter((entry) => WORK_CMDLINE_PATTERNS.some((re) => re.test(String(entry.cmdline ?? '')))).map((entry) => entry.pid));
  const workSubtree = descendantPids([...workMatched], table);
  const eligible = tree
    .filter((entry) => !protectedSet.has(entry.pid))
    .filter((entry) => !controlSubtree.has(entry.pid))
    .filter((entry) => entry.pid !== process.pid)
    .filter((entry) => entry.alive !== false && entry.state !== 'Z')
    // 실제 작업(패턴/작업의 자손) 이거나, 오래 살아남은 턴 프로세스만 재수거한다.
    // 방금 뜬 제어/도구 셸을 죽이면 사용자의 /status·/resume 이 사라진다.
    .filter((entry) => workMatched.has(entry.pid) || workSubtree.has(entry.pid) || (processAgeMs(entry) ?? 0) >= minAgeMs)
    .slice(0, maxTargets);
  const killed = [];
  const turnKilled = turnReaped.flatMap((entry) => entry.killed);
  if (noSignal) return { enforced: false, reason: 'NO_SIGNAL', stopSeq: stop.stopSeq, killed: [], turnKilled, checked: eligible.length, verification: verifyGone(eligible) };
  for (const entry of eligible) {
    const result = signalTarget(entry.pgid || entry.pid, 'SIGKILL', { pgid: true });
    killed.push({ pid: entry.pid, pgid: entry.pgid, comm: entry.comm, ok: result.ok, code: result.code ?? null });
    if (!result.ok) killed.push({ ...signalTarget(entry.pid, 'SIGKILL'), comm: entry.comm });
  }
  const verification = verifyGone(eligible);
  if (killed.length > 0 || turnKilled.length > 0) {
    attachStopVerification(stateRoot, { ...verification, checked: eligible.length, enforcedAtIso: new Date(nowMs).toISOString() });
    appendCommandLog(stateRoot, { event: 'STOP_ENFORCED', loopId, stopSeq: stop.stopSeq, checked: eligible.length, killed: killed.filter((k) => k.ok).length, turnKilled: turnKilled.length, survived: verification.survived });
  }
  return {
    enforced: killed.length > 0 || turnKilled.length > 0,
    reason: killed.length > 0 || turnKilled.length > 0 ? 'KILLED_NEW_WORK' : 'NO_NEW_WORK',
    stopSeq: stop.stopSeq, killed, turnKilled, checked: eligible.length, verification,
  };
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
