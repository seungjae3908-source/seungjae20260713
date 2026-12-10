/**
 * directive-inbox.mjs — 사용자 지시를 "작업 실행 흐름"에 전달하는 우편함.
 *
 * 대화 처리 흐름(즉시 응답)과 작업 실행 흐름(백그라운드)은 서로 다른 프로세스다.
 * 그래서 사용자가 말한 방향 변경/우선순위를 파일로 남기고, 작업 흐름이 사이클 경계에서
 * 읽어 반영한다. 두 흐름이 같은 상태를 동시에 덮어쓰지 않도록 append-only + ack 방식만 쓴다.
 */
import { appendFileSync, existsSync, readFileSync, chmodSync } from 'node:fs';
import { ensureControlDir, controlPath, readJson, writeJsonAtomic } from './state-store.mjs';

export const DIRECTIVE_CONTRACT = 'goose-gateway-directives/v1';
export const DIRECTIVE_KINDS = Object.freeze(['note', 'priority', 'new-goal', 'stop']);

export function directivesPath(stateRoot) { return controlPath(stateRoot, 'directives.jsonl'); }
function ackPath(stateRoot) { return controlPath(stateRoot, 'directives-ack.json'); }

export function appendDirective(stateRoot, { kind = 'note', text = '', by = 'telegram', meta = null, nowMs = Date.now() } = {}) {
  ensureControlDir(stateRoot);
  const id = `D-${nowMs}-${Math.random().toString(36).slice(2, 8)}`;
  // 1000자 조용한 절단은 장문 지시를 일부만 실행하게 만든다 → 4000자 + 절단 사실 기록.
  const MAX_DIRECTIVE_CHARS = 4000;
  const body = String(text ?? '');
  const entry = {
    contract: DIRECTIVE_CONTRACT, id, kind: DIRECTIVE_KINDS.includes(kind) ? kind : 'note',
    text: body.slice(0, MAX_DIRECTIVE_CHARS), by, meta,
    truncated: body.length > MAX_DIRECTIVE_CHARS, originalLength: body.length,
    atIso: new Date(nowMs).toISOString(),
  };
  const path = directivesPath(stateRoot);
  appendFileSync(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  try { chmodSync(path, 0o600); } catch { /* ignore */ }
  return entry;
}

export function readAllDirectives(stateRoot) {
  const path = directivesPath(stateRoot);
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split(/\r?\n/u).filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

export function readAcked(stateRoot) {
  const doc = readJson(ackPath(stateRoot));
  return new Set(Array.isArray(doc?.ids) ? doc.ids.map(String) : []);
}

/** 아직 작업 흐름이 확인하지 않은 지시들. */
export function readPendingDirectives(stateRoot) {
  const acked = readAcked(stateRoot);
  return readAllDirectives(stateRoot).filter((entry) => !acked.has(String(entry.id)));
}

export function acknowledgeDirectives(stateRoot, ids = []) {
  const acked = readAcked(stateRoot);
  for (const id of ids) acked.add(String(id));
  writeJsonAtomic(ackPath(stateRoot), { contract: DIRECTIVE_CONTRACT, ids: [...acked].slice(-500), updatedAtIso: new Date().toISOString() });
  return { acknowledged: ids.length, total: acked.size };
}

/**
 * 우선순위 지시를 실제 작업 선택에 반영하기 위한 순위표.
 * (작업 큐 문서를 직접 건드리지 않는다 — 보호된 큐/동결 검사를 우회하지 않기 위함)
 */
export function priorityOverrides(stateRoot) {
  const overrides = new Map();
  for (const entry of readAllDirectives(stateRoot)) {
    if (entry.kind !== 'priority') continue;
    const taskId = String(entry.meta?.taskId ?? '').trim();
    if (!taskId) continue;
    overrides.set(taskId, Number(entry.meta?.rank ?? 0));
  }
  return overrides;
}

/** 대기 중 지시 중 작업 전환을 요구하는 것이 있는가. */
export function pendingNewGoal(stateRoot) {
  return readPendingDirectives(stateRoot).filter((entry) => entry.kind === 'new-goal').slice(-1)[0] ?? null;
}
