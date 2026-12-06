/**
 * agent-turn.mjs — "지금 실제로 일하고 있는 에이전트 턴"을 찾아서 멈춘다.
 *
 * 왜 필요한가(실측 결함 2026-12-06):
 *   /stop 은 registry 의 detached 작업(run-ai-dev-cycle, goose run)만 죽였다.
 *   그런데 사용자가 대화하는 주체는 `goose session`(또는 게이트웨이가 띄운 세션)이고,
 *   작업은 **그 프로세스의 턴 안에서** 실행된다. 그래서 resolveTargets() 결과가 0건이 되고,
 *   /stop 은 "중단했습니다"라고 답하면서 아무 것도 죽이지 않았다 → "이전 일을 계속해".
 *
 * 설계:
 *   - 턴 프로세스(goose session/run) 자체는 죽이지 않는다. 죽이면 대화 상대(세션)가 사라진다.
 *   - 턴의 **작업 자식 프로세스**(bash/node/python/도구 실행)를 SIGTERM → SIGKILL 로 종료한다.
 *     MCP 서버(docker github-mcp, npm exec filesystem)는 에이전트 런타임이므로 제외한다.
 *   - 종료 후 일정 시간 새 자식이 생기는지 다시 확인해 재수거한다(모델이 재시도하는 경우).
 *   - "끝났다"는 /proc 재검증으로만 말한다.
 */
import { collectTree, isSameProcess, listProcesses, readProcEntry } from './proc-table.mjs';

export const AGENT_TURN_CONTRACT = 'goose-gateway-agent-turn/v1';

/** 에이전트 턴으로 볼 수 있는 명령행. */
export const AGENT_TURN_PATTERNS = Object.freeze([
  /^(?:\S*\/)?goose\s+session\b/u,
  /^(?:\S*\/)?goose\s+run\b/u,
]);

/** 에이전트 런타임 보조 프로세스(죽이면 세션이 망가진다). */
const AGENT_RUNTIME_HELPER = /modelcontextprotocol|github-mcp-server|(?:^|\s)mcp(?:-|\s|$)|docker\s+run\s+-i\s+--rm\s+--read-only/iu;

function sleep(ms) { return new Promise((done) => { setTimeout(done, ms); }); }

function pidAlive(pid) {
  try { process.kill(Number(pid), 0); return true; } catch { return false; }
}

/**
 * 호출자 자신의 조상 pid 집합.
 *
 * 중요: 제어 평면이 대화 세션 "안에서" 실행되는 경우(예: 사용자가 텔레그램에서 /stop 을 눌러도
 * 실제로는 세션 턴의 도구로 실행되는 경로, 테스트 하네스), 그 턴은 호출자의 조상이다.
 * 조상의 자식을 죽이면 자기 자신/자기 셸이 죽어 제어가 사라진다 → 반드시 제외한다.
 */
export function ancestorPidSet(selfPid = process.pid, { maxDepth = 16 } = {}) {
  const out = new Set();
  let pid = Number(selfPid);
  for (let depth = 0; depth < maxDepth; depth += 1) {
    const entry = readProcEntry(pid);
    if (!entry) break;
    out.add(Number(entry.pid));
    const parent = Number(entry.ppid);
    if (!Number.isSafeInteger(parent) || parent <= 1 || parent === pid) break;
    pid = parent;
  }
  return out;
}

/** 살아있는 에이전트 턴 프로세스 목록(호출자 자신의 조상은 제외). */
export function discoverAgentTurns({ processes = null, selfPid = process.pid } = {}) {
  const table = processes ?? listProcesses();
  const own = ancestorPidSet(selfPid);
  return table
    .filter((entry) => entry.alive !== false && entry.state !== 'Z')
    .filter((entry) => !own.has(Number(entry.pid)))
    .filter((entry) => AGENT_TURN_PATTERNS.some((re) => re.test(String(entry.cmdline ?? '').trim())))
    .map((entry) => ({
      pid: entry.pid,
      pgid: entry.pgid,
      session: entry.session,
      comm: entry.comm,
      starttime: entry.starttime,
      cmdline: String(entry.cmdline ?? '').slice(0, 200),
      cwd: String(entry.cwd ?? ''),
      kind: /goose\s+run\b/u.test(String(entry.cmdline ?? '')) ? 'run' : 'session',
    }));
}

/** 게이트웨이가 띄운 대화 세션의 작업 디렉터리 표식. */
export const GATEWAY_SESSION_CWD = /\/\.config\/goose\/gateway\//u;

/**
 * "사용자가 지금 텔레그램으로 대화 중인 세션의 턴"을 고른다.
 *
 * 왜 필요한가: `goose session` 의 cmdline 에는 session id 가 없어서, 예전 discoverAgentTurns 는
 * 무관한 터미널 세션(예: 다른 작업 세션)까지 전부 /stop 대상으로 삼았다. cwd 로 게이트웨이
 * 세션을 식별하고, 식별에 성공하면 그 턴만 대상으로 삼는다(실패하면 전체로 폴백하되 confident=false).
 */
export function discoverGatewayTurns({ processes = null, selfPid = process.pid } = {}) {
  const all = discoverAgentTurns({ processes, selfPid });
  const scoped = all.filter((turn) => GATEWAY_SESSION_CWD.test(String(turn.cwd ?? '')));
  if (scoped.length > 0) return { turns: scoped, all, confident: true, reason: 'GATEWAY_TURN' };
  return { turns: all, all, confident: false, reason: all.length > 0 ? 'FALLBACK_ALL_TURNS' : 'NO_TURNS' };
}

/** 턴이 실제로 돌리고 있는 작업 자식(런타임 보조 제외). */
export function turnWorkChildren(turn, { processes = null } = {}) {
  if (!turn?.pid) return [];
  const table = processes ?? listProcesses();
  return collectTree([Number(turn.pid)], table)
    .filter((entry) => Number(entry.pid) !== Number(turn.pid))
    .filter((entry) => entry.alive !== false && entry.state !== 'Z')
    .filter((entry) => !AGENT_RUNTIME_HELPER.test(String(entry.cmdline ?? '')));
}

function signalTree(entry, signal) {
  const pid = Number(entry.pid);
  const pgid = Number(entry.pgid);
  const results = [];
  // 그룹 kill 은 "그 프로세스가 그룹 리더일 때"만 한다.
  //   이유: 자식이 부모의 그룹을 공유하면 -pgid kill 이 제어 평면 자신/무관한 프로세스를 죽인다.
  if (Number.isSafeInteger(pgid) && pgid > 0 && pgid === pid && pgid !== process.pid) {
    try { process.kill(-pgid, signal); results.push({ pid, pgid, signal, group: true, ok: true }); } catch (error) { results.push({ pid, pgid, signal, group: true, ok: false, code: error?.code ?? 'UNKNOWN' }); }
  }
  try { process.kill(pid, signal); results.push({ pid, signal, group: false, ok: true }); } catch (error) { results.push({ pid, signal, group: false, ok: false, code: error?.code ?? 'UNKNOWN' }); }
  return results;
}

/**
 * 한 턴을 중단한다: 작업 자식만 종료하고, 새로 생기는 자식도 확인 시간 동안 재수거한다.
 *
 * @returns {{contract,found,turnPid,turnKind,childrenFound,childrenKilled,survived,newChildren,idle,rootAlive,signaled}}
 */
export async function interruptAgentTurn({
  turn = null,
  processes = null,
  termGraceMs = 2_500,
  killGraceMs = 1_500,
  monitorMs = 6_000,
  pollMs = 500,
  signalRoot = false,
  now = Date.now,
} = {}) {
  const startedAtMs = now();
  const target = turn ?? discoverAgentTurns({ processes }).slice(-1)[0] ?? null;
  if (!target) {
    return {
      contract: AGENT_TURN_CONTRACT, found: false, turnPid: null, turnKind: null,
      childrenFound: [], childrenKilled: [], survived: [], newChildren: [], idle: true, rootAlive: false, signaled: [],
      startedAtMs, finishedAtMs: now(),
    };
  }
  // 자기 자신/조상 턴은 중단 대상이 아니다(제어 경로 자체가 사라진다).
  if (ancestorPidSet().has(Number(target.pid)) || Number(target.pid) === process.pid) {
    return {
      contract: AGENT_TURN_CONTRACT, found: true, turnPid: target.pid, turnKind: target.kind,
      childrenFound: [], childrenKilled: [], survived: [], newChildren: [], idle: true,
      rootAlive: true, signaled: [], skipped: 'SELF_ANCESTOR_TURN',
      startedAtMs, finishedAtMs: now(),
    };
  }

  const childrenFound = turnWorkChildren(target, { processes });
  const killed = [];
  const signals = [];

  for (const child of childrenFound) {
    for (const result of signalTree(child, 'SIGTERM')) signals.push(result);
    killed.push({ pid: child.pid, pgid: child.pgid, comm: child.comm, cmdline: String(child.cmdline ?? '').slice(0, 100) });
  }
  if (childrenFound.length > 0) await sleep(Math.min(termGraceMs, 2_500));

  // 살아남은 자식은 SIGKILL.
  for (const child of turnWorkChildren(target, { processes: null })) {
    if (!pidAlive(child.pid)) continue;
    for (const result of signalTree(child, 'SIGKILL')) signals.push(result);
  }
  if (childrenFound.length > 0) await sleep(Math.min(killGraceMs, 1_200));

  // 모델이 도구를 다시 호출해 새 자식을 만드는 경우를 확인 시간 동안 계속 수거한다.
  const newChildren = [];
  const deadline = now() + Math.max(0, monitorMs);
  while (now() < deadline) {
    const fresh = turnWorkChildren(target, { processes: null });
    if (fresh.length === 0) break;
    for (const child of fresh) {
      newChildren.push({ pid: child.pid, pgid: child.pgid, comm: child.comm, cmdline: String(child.cmdline ?? '').slice(0, 100) });
      for (const result of signalTree(child, 'SIGTERM')) signals.push(result);
    }
    await sleep(Math.min(pollMs, 500));
    for (const child of turnWorkChildren(target, { processes: null })) {
      for (const result of signalTree(child, 'SIGKILL')) signals.push(result);
    }
  }

  // 루트(세션)는 기본적으로 건드리지 않는다. 요청된 경우에만 SIGINT(턴 취소)를 보내고 생존을 확인한다.
  const signaled = [];
  if (signalRoot && pidAlive(target.pid)) {
    try { process.kill(Number(target.pid), 'SIGINT'); signaled.push({ pid: target.pid, signal: 'SIGINT', ok: true }); } catch (error) { signaled.push({ pid: target.pid, signal: 'SIGINT', ok: false, code: error?.code ?? 'UNKNOWN' }); }
    await sleep(800);
  }

  const remaining = turnWorkChildren(target, { processes: null });
  const survived = remaining.map((entry) => ({ pid: entry.pid, pgid: entry.pgid, comm: entry.comm, cmdline: String(entry.cmdline ?? '').slice(0, 100) }));
  return {
    contract: AGENT_TURN_CONTRACT,
    found: true,
    turnPid: target.pid,
    turnPgid: target.pgid,
    turnKind: target.kind,
    childrenFound: childrenFound.map((entry) => ({ pid: entry.pid, comm: entry.comm })),
    childrenKilled: killed,
    newChildren,
    survived,
    idle: survived.length === 0,
    rootAlive: pidAlive(target.pid),
    rootIdentityStable: readProcEntry(target.pid)?.starttime === target.starttime,
    signaled,
    startedAtMs,
    finishedAtMs: now(),
  };
}

/** STOPPED 유지 중 재수거용(짧은 확인만, 새 자식만 죽인다). */
export async function reapAgentTurnChildren({ processes = null, termGraceMs = 800, monitorMs = 0, shouldReap = null } = {}) {
  const turns = discoverAgentTurns({ processes });
  const out = [];
  for (const turn of turns) {
    let children = turnWorkChildren(turn, { processes });
    // shouldReap: "이 자식을 죽여도 되는가" 판단(호출측 정책). 사람이 쓰는 터미널 세션의
    // 자식(지금 실행 중인 사용자의 명령)까지 수거하면 셸 작업이 계속 끊긴다(실측 2026-12-06).
    if (typeof shouldReap === 'function') children = children.filter((child) => { try { return shouldReap(turn, child) === true; } catch { return false; } });
    if (children.length === 0) continue;
    for (const child of children) signalTree(child, 'SIGKILL');
    if (termGraceMs > 0) await sleep(termGraceMs);
    out.push({ turnPid: turn.pid, killed: children.map((entry) => ({ pid: entry.pid, comm: entry.comm })) });
  }
  return out;
}

export { isSameProcess };
