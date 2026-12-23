/**
 * proc-table.mjs — /proc 기반 실제 프로세스 조회(추측 금지).
 *
 * 왜 필요한가:
 *   "/stop 했더니 끝났다고 답했다"를 막으려면, 종료 여부를 실제 커널 상태로 확인해야 한다.
 *   또한 pid 는 재사용되므로 pid 만으로 kill 하면 다른 서비스를 죽일 수 있다.
 *   리눅스 /proc/<pid>/stat 의 22번째 필드(starttime, 부팅 후 clock tick)를
 *   "프로세스 신원"으로 함께 저장하고, kill 직전에 그 값이 같은지 대조한다.
 *
 * 이 모듈은 읽기 전용이다(신호를 보내지 않는다). 신호는 task-control.mjs 담당.
 */
import { readFileSync, readdirSync, readlinkSync } from 'node:fs';

const CLOCK_TICKS_FALLBACK = 100;

/** /proc/<pid>/stat 파싱. comm 에 공백/괄호가 있을 수 있으므로 마지막 ')' 기준으로 자른다. */
export function parseStat(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  const close = raw.lastIndexOf(')');
  const open = raw.indexOf('(');
  if (close < 0 || open < 0 || close < open) return null;
  const pid = Number(raw.slice(0, open).trim());
  const comm = raw.slice(open + 1, close);
  const rest = raw.slice(close + 1).trim().split(/\s+/u);
  // rest[0] = state(3번째), rest[1] = ppid(4번째), rest[2] = pgrp(5번째)
  // rest[19] = starttime(22번째)  → 22 - 3 = 19
  const starttime = Number(rest[19]);
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  return {
    pid,
    comm,
    state: String(rest[0] ?? ''),
    ppid: Number(rest[1] ?? 0),
    pgid: Number(rest[2] ?? 0),
    session: Number(rest[3] ?? 0),
    starttime: Number.isSafeInteger(starttime) ? starttime : null,
  };
}

export function readProcEntry(pid) {
  const id = Number(pid);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  try {
    const stat = parseStat(readFileSync(`/proc/${id}/stat`, 'utf8'));
    if (!stat) return null;
    let cmdline = '';
    try {
      cmdline = readFileSync(`/proc/${id}/cmdline`, 'utf8').split('\u0000').filter(Boolean).join(' ');
    } catch { cmdline = ''; }
    // cwd 는 "어느 대화 세션인가"를 구분하는 유일한 단서다(goose session 의 cmdline 에는
    // session id 가 없다). 게이트웨이가 띄운 세션은 ~/.config/goose/gateway/... 에서 실행된다.
    let cwd = '';
    try { cwd = readlinkSync(`/proc/${id}/cwd`); } catch { cwd = ''; }
    return Object.freeze({ ...stat, cmdline, cwd, alive: stat.state !== 'Z' });
  } catch {
    return null;
  }
}

/** 살아 있는(좀비 제외) 프로세스 전체. */
export function listProcesses() {
  const out = [];
  let names = [];
  try { names = readdirSync('/proc'); } catch { return out; }
  for (const name of names) {
    if (!/^\d+$/u.test(name)) continue;
    const entry = readProcEntry(Number(name));
    if (entry) out.push(entry);
  }
  return out;
}

/**
 * pid 생존 확인 + pid 재사용 방지.
 * expectedStartTime 이 있으면 커널 starttime 이 일치해야 "같은 프로세스"로 본다.
 * 일치하지 않으면 그 pid 는 이미 다른 프로세스가 재사용한 것이다.
 */
export function isSameProcess(pid, expectedStartTime = null) {
  const entry = readProcEntry(pid);
  if (!entry || !entry.alive) return { alive: false, reused: false, entry };
  if (expectedStartTime === null || expectedStartTime === undefined) return { alive: true, reused: false, entry };
  const reused = Number(entry.starttime) !== Number(expectedStartTime);
  return { alive: !reused, reused, entry };
}

/**
 * 루트 pid 집합의 모든 자손(자식의 자식 포함)을 수집한다.
 * 반환: [{pid, ppid, starttime, depth, comm, pgid, cmdline}]
 */
export function collectTree(roots = [], processes = null) {
  const table = processes ?? listProcesses();
  const byParent = new Map();
  for (const entry of table) {
    if (!byParent.has(entry.ppid)) byParent.set(entry.ppid, []);
    byParent.get(entry.ppid).push(entry);
  }
  const seen = new Set();
  const out = [];
  const queue = roots.map((pid) => ({ pid: Number(pid), depth: 0 }));
  while (queue.length > 0) {
    const { pid, depth } = queue.shift();
    if (!Number.isSafeInteger(pid) || pid <= 0 || seen.has(pid)) continue;
    seen.add(pid);
    const entry = table.find((item) => item.pid === pid) ?? readProcEntry(pid);
    if (!entry) continue;
    out.push({
      pid: entry.pid, ppid: entry.ppid, pgid: entry.pgid, starttime: entry.starttime,
      comm: entry.comm, cmdline: entry.cmdline, depth, alive: entry.alive !== false,
    });
    for (const child of byParent.get(pid) ?? []) queue.push({ pid: child.pid, depth: depth + 1 });
  }
  return out;
}

/** 사람이 읽는 한 줄 요약(텔레그램 /status 용). */
export function describeProcess(entry) {
  if (!entry) return 'pid 없음';
  const cmd = String(entry.cmdline ?? '').replace(/\s+/gu, ' ').trim();
  const short = cmd.length > 90 ? `${cmd.slice(0, 90)}…` : cmd;
  return `pid ${entry.pid}${entry.pgid ? ` (pgid ${entry.pgid})` : ''}${short ? ` · ${short}` : ''}`;
}

export function clockTicksPerSecond() {
  try {
    const out = readFileSync('/proc/stat', 'utf8');
    return CLOCK_TICKS_FALLBACK;
  } catch { return CLOCK_TICKS_FALLBACK; }
}
