/**
 * AI_DEV_LOOP_TASK_VERIFIABILITY_V1 — "이 작업을 실행하면 통과/실패를 판정할 수 있는가" 판정기(순수).
 *
 * ROUND 91 실측 문제: 실행 가능(approvalRequired=false) OPEN 항목 6건 전부 runCommand 가 없었다.
 * 그래서 실행기는 유료 DeepSeek 패치를 만든 뒤 테스트 단계에서 TEST_COMMAND_NOT_CONFIGURED 로 실패하고,
 * 시도 횟수만 소모한 채 작업을 격리했다(연속 실행이 "돌지만 성과가 없는" 상태).
 *
 * 해결: 검증 명령이 없거나 허용 목록 밖이면 AI 호출 전에 후보에서 제외한다.
 * 작업 자체를 BLOCKED 로 바꾸지는 않는다(백로그 보존) — 대신 실행 사유를 기록하고
 * 큐에 검증 명령을 추가하면 다음 사이클에서 자동으로 실행된다.
 */
import { resolveAllowedTestCommandV1 } from './patch-executor.mjs';

export const TASK_VERIFIABILITY_CONTRACT_V1 = 'ai-dev-loop-task-verifiability/v1';

export function verifiableCommandOf(item) {
  const raw = item?.runCommand;
  const list = Array.isArray(raw) ? raw : (typeof raw === 'string' && raw.trim() ? [raw] : []);
  if (list.length === 0) return Object.freeze({ contract: TASK_VERIFIABILITY_CONTRACT_V1, ok: false, reason: 'RUN_COMMAND_MISSING', commands: Object.freeze([]) });
  const rejected = list
    .map((command) => ({ command: String(command), resolved: resolveAllowedTestCommandV1(command) }))
    .filter((entry) => !entry.resolved.allowed);
  if (rejected.length > 0) {
    return Object.freeze({ contract: TASK_VERIFIABILITY_CONTRACT_V1, ok: false, reason: `RUN_COMMAND_NOT_ALLOWED:${rejected[0].resolved.reason}`, commands: Object.freeze([]) });
  }
  return Object.freeze({ contract: TASK_VERIFIABILITY_CONTRACT_V1, ok: true, reason: 'VERIFIABLE', commands: Object.freeze(list.map(String)) });
}

/** 후보 목록을 { runnable, unverifiable } 로 나눈다(우선순위/상태 판정은 호출자가 한다). */
export function splitVerifiableV1(items = []) {
  const runnable = [];
  const unverifiable = [];
  for (const item of items) {
    const check = verifiableCommandOf(item);
    if (check.ok) runnable.push(item);
    else unverifiable.push({ id: item?.id ?? 'UNKNOWN', reason: check.reason });
  }
  return Object.freeze({ runnable: Object.freeze(runnable), unverifiable: Object.freeze(unverifiable) });
}
