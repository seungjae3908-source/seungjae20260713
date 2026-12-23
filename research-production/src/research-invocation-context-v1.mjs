// INVOCATION_CONTEXT_V1 — 실행 출처(스케줄러 vs 수동)를 실제 관측으로 기록한다.
//
// 문제: 기존 두 워커는 `RESEARCH_*_INVOCATION_MODE=SYSTEMD_TIMER` 문자열만 보고
// 나머지는 전부 MANUAL 로 기록했다. 실제 운영은 cron(42줄)이 15분/3시간 주기로
// 워커를 띄우므로, 산출물의 invocationMode 는 사실과 어긋난 값이었다.
//
// 원칙:
//   1) 부모 프로세스 계보(/proc)에서 scheduler(cron/crond/systemd/anacron/atd)를 실제로
//      관측했을 때만 scheduledInvocationObserved=true 로 기록한다.
//   2) env 로 선언된 모드(RESEARCH_AI_INVOCATION_MODE 등)는 "선언"일 뿐 관측이 아니므로
//      invocationMode 는 반영하되 scheduledInvocationObserved 는 false 로 남긴다.
//   3) /proc 을 읽을 수 없는 환경(비Linux/권한)에서는 MANUAL + source UNAVAILABLE 로
//      fail-closed 기록한다. 추정으로 스케줄 실행을 주장하지 않는다.
import { readFileSync } from 'node:fs';

export const RESEARCH_INVOCATION_CONTRACT_V1 = 'RESEARCH_INVOCATION_CONTEXT_V1';
export const INVOCATION_MODES = Object.freeze(['SYSTEMD_TIMER', 'CRON', 'MANUAL']);

const SCHEDULER_COMMS = Object.freeze(new Map([
  ['systemd', 'SYSTEMD_TIMER'],
  ['cron', 'CRON'],
  ['crond', 'CRON'],
  ['anacron', 'CRON'],
  ['atd', 'CRON'],
]));

const DEFAULT_ANCESTOR_LIMIT = 8;

export function normalizeInvocationMode(value) {
  const raw = String(value ?? '').trim().toUpperCase();
  return INVOCATION_MODES.includes(raw) ? raw : null;
}

// /proc/<pid>/stat 에서 부모 pid 를 읽는다. comm 에 공백/괄호가 있을 수 있으므로
// 마지막 ')' 뒤부터 파싱한다.
function parentPidOf(statText) {
  const close = statText.lastIndexOf(')');
  if (close < 0) return 0;
  const fields = statText.slice(close + 2).trim().split(/\s+/u);
  const ppid = Number(fields[1]);
  return Number.isInteger(ppid) && ppid > 0 ? ppid : 0;
}

export function readAncestorComms({
  limit = DEFAULT_ANCESTOR_LIMIT,
  ppid = process.ppid,
  readFile = (path) => readFileSync(path, 'utf8'),
} = {}) {
  const comms = [];
  let pid = Number(ppid);
  for (let depth = 0; depth < limit && Number.isInteger(pid) && pid > 1; depth += 1) {
    try {
      comms.push(String(readFile(`/proc/${pid}/comm`)).trim().toLowerCase());
      pid = parentPidOf(String(readFile(`/proc/${pid}/stat`)));
    } catch {
      break;
    }
  }
  return comms;
}

export function resolveInvocationContext({
  env = process.env,
  ancestorComms = undefined,
  limit = DEFAULT_ANCESTOR_LIMIT,
} = {}) {
  const declared = normalizeInvocationMode(env.RESEARCH_AI_INVOCATION_MODE ?? env.RESEARCH_VIDEO_INVOCATION_MODE);
  if (declared) {
    return Object.freeze({
      mode: declared,
      scheduledInvocationObserved: false,
      invocationDetectionSource: 'ENV_DECLARED',
    });
  }
  const comms = Array.isArray(ancestorComms) ? ancestorComms.map((name) => String(name).trim().toLowerCase()) : readAncestorComms({ limit });
  for (const comm of comms) {
    const mode = SCHEDULER_COMMS.get(comm);
    if (mode) {
      return Object.freeze({
        mode,
        scheduledInvocationObserved: true,
        invocationDetectionSource: 'PROCESS_ANCESTRY',
      });
    }
  }
  return Object.freeze({
    mode: 'MANUAL',
    scheduledInvocationObserved: false,
    invocationDetectionSource: comms.length > 0 ? 'PROCESS_ANCESTRY' : 'UNAVAILABLE',
  });
}
