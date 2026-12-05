/**
 * instruction-queue.mjs — 사용자 지시의 영속 FIFO 대기열.
 *
 * 요구(8): 작업 중 추가 명령을 무시/누락하지 말고, 접수 응답을 즉시 보내고,
 * 현재 작업은 중단하지 않으며, 앞선 작업이 끝난 뒤 **보낸 순서대로** 처리한다.
 * 서버/Gateway 재시작 후에도 대기열과 순서가 복원되어야 한다.
 *
 * 설계:
 *   - 파일 하나(control/instructions.json)에 원자적으로 저장한다(tmp→fsync→rename).
 *   - seq 는 단조 증가. 처리 순서는 seq 오름차순(FIFO)이다.
 *   - 상태: PENDING → PROCESSING → DONE | BLOCKED | SUPERSEDED.
 *   - 중복 방지: 정규화 텍스트 해시가 같고 상태가 PENDING/PROCESSING 이면 새로 넣지 않는다.
 *     (같은 문장을 두 번 보내도 큐에는 한 번만 들어가고 두 번 실행되지 않는다)
 *   - 크래시 복구: PROCESSING 으로 남은 항목은 시작 시 PENDING 으로 되돌린다(유실 금지).
 */
import { ensureControlDir, controlPath, readJson, writeJsonAtomic } from './state-store.mjs';

export const INSTRUCTION_CONTRACT = 'goose-gateway-instruction-queue/v1';
export const INSTRUCTION_STATUSES = Object.freeze(['PENDING', 'PROCESSING', 'DONE', 'BLOCKED', 'SUPERSEDED']);
const MAX_KEEP = 200;

export function instructionsPath(stateRoot) { return controlPath(stateRoot, 'instructions.json'); }

function emptyDoc() {
  return { schemaVersion: 1, contract: INSTRUCTION_CONTRACT, seq: 0, updatedAtIso: new Date().toISOString(), items: [] };
}

export function readInstructionDoc(stateRoot) {
  const doc = readJson(instructionsPath(stateRoot));
  if (!doc || doc.contract !== INSTRUCTION_CONTRACT) return emptyDoc();
  return { ...emptyDoc(), ...doc, items: Array.isArray(doc.items) ? doc.items : [] };
}

export function normalizeInstructionText(text) {
  return String(text ?? '').trim().replace(/\s+/gu, ' ').toLowerCase();
}

/** 같은 지시인지 판별하는 키(종류 + 정규화 문장). */
export function dedupeKeyOf({ kind = 'chat', text = '' } = {}) {
  return `${kind}|${normalizeInstructionText(text)}`;
}

/**
 * 지시 접수. 중복이면 새로 만들지 않고 기존 항목을 duplicate=true 로 돌려준다.
 * 반환: {ok, item, duplicate, position, pendingCount}
 */
export function enqueueInstruction(stateRoot, { text = '', kind = 'chat', by = 'telegram', transport = 'unknown', meta = null, nowMs = Date.now() } = {}) {
  const body = String(text ?? '').trim();
  if (!body) return { ok: false, reason: 'EMPTY_TEXT', item: null, duplicate: false, position: 0, pendingCount: 0 };
  ensureControlDir(stateRoot);
  const doc = readInstructionDoc(stateRoot);
  const key = dedupeKeyOf({ kind, text: body });

  const duplicate = doc.items.find((item) => item.dedupeKey === key && (item.status === 'PENDING' || item.status === 'PROCESSING'));
  if (duplicate) {
    return {
      ok: true, duplicate: true, item: duplicate,
      position: doc.items.filter((item) => item.status === 'PENDING').findIndex((item) => item.id === duplicate.id) + 1,
      pendingCount: doc.items.filter((item) => item.status === 'PENDING').length,
    };
  }

  const seq = Number(doc.seq ?? 0) + 1;
  const item = {
    id: `I-${seq}-${nowMs}`,
    seq,
    kind,
    text: body.slice(0, 1000),
    dedupeKey: key,
    status: 'PENDING',
    by,
    transport,
    meta,
    receivedAtIso: new Date(nowMs).toISOString(),
    startedAtIso: null,
    finishedAtIso: null,
    result: null,
    attempts: 0,
  };
  const items = [...doc.items, item].slice(-MAX_KEEP);
  writeJsonAtomic(instructionsPath(stateRoot), { ...doc, seq, items, updatedAtIso: new Date(nowMs).toISOString() });
  const pending = items.filter((entry) => entry.status === 'PENDING');
  return { ok: true, duplicate: false, item, position: pending.length, pendingCount: pending.length };
}

/** FIFO 순서로 다음 대기 항목을 가져가 PROCESSING 으로 표시한다. */
export function takeNextInstruction(stateRoot, { nowMs = Date.now() } = {}) {
  const doc = readInstructionDoc(stateRoot);
  const next = doc.items.filter((item) => item.status === 'PENDING').sort((a, b) => a.seq - b.seq)[0];
  if (!next) return null;
  const items = doc.items.map((item) => (item.id === next.id
    ? { ...item, status: 'PROCESSING', startedAtIso: new Date(nowMs).toISOString(), attempts: Number(item.attempts ?? 0) + 1 }
    : item));
  writeJsonAtomic(instructionsPath(stateRoot), { ...doc, items, updatedAtIso: new Date(nowMs).toISOString() });
  return items.find((item) => item.id === next.id);
}

export function finishInstruction(stateRoot, id, { status = 'DONE', result = null, nowMs = Date.now() } = {}) {
  const doc = readInstructionDoc(stateRoot);
  const allowed = INSTRUCTION_STATUSES.includes(status) ? status : 'DONE';
  let updated = null;
  const items = doc.items.map((item) => {
    if (item.id !== id) return item;
    updated = { ...item, status: allowed, result: result === null ? item.result : String(result).slice(0, 2000), finishedAtIso: new Date(nowMs).toISOString() };
    return updated;
  });
  writeJsonAtomic(instructionsPath(stateRoot), { ...doc, items, updatedAtIso: new Date(nowMs).toISOString() });
  return updated;
}

/** 크래시 복구: PROCESSING 은 PENDING 으로 되돌린다(접수한 지시를 잃지 않는다). */
export function recoverInstructions(stateRoot, { nowMs = Date.now() } = {}) {
  const doc = readInstructionDoc(stateRoot);
  const stuck = doc.items.filter((item) => item.status === 'PROCESSING');
  if (stuck.length === 0) return { recovered: 0, ids: [] };
  const items = doc.items.map((item) => (item.status === 'PROCESSING'
    ? { ...item, status: 'PENDING', startedAtIso: null, result: item.result ?? 'RESTART_RECOVERED' }
    : item));
  writeJsonAtomic(instructionsPath(stateRoot), { ...doc, items, updatedAtIso: new Date(nowMs).toISOString() });
  return { recovered: stuck.length, ids: stuck.map((item) => item.id) };
}

/** 같은 문장이 이미 접수되어 있으면 중복 실행으로 표시(대기열 정리용, 삭제는 하지 않는다). */
export function markSupersededDuplicates(stateRoot, { nowMs = Date.now() } = {}) {
  const doc = readInstructionDoc(stateRoot);
  const seen = new Set();
  let changed = 0;
  const items = doc.items.map((item) => {
    if (item.status !== 'PENDING') return item;
    if (seen.has(item.dedupeKey)) { changed += 1; return { ...item, status: 'SUPERSEDED', finishedAtIso: new Date(nowMs).toISOString() }; }
    seen.add(item.dedupeKey);
    return item;
  });
  if (changed > 0) writeJsonAtomic(instructionsPath(stateRoot), { ...doc, items, updatedAtIso: new Date(nowMs).toISOString() });
  return { superseded: changed };
}

export function instructionStats(stateRoot) {
  const doc = readInstructionDoc(stateRoot);
  const by = { PENDING: 0, PROCESSING: 0, DONE: 0, BLOCKED: 0, SUPERSEDED: 0 };
  for (const item of doc.items) by[item.status] = (by[item.status] ?? 0) + 1;
  return {
    seq: doc.seq,
    total: doc.items.length,
    ...by,
    pendingList: doc.items.filter((item) => item.status === 'PENDING').sort((a, b) => a.seq - b.seq).map((item) => ({ id: item.id, seq: item.seq, kind: item.kind, text: item.text.slice(0, 80), receivedAtIso: item.receivedAtIso })),
    recentDone: doc.items.filter((item) => item.status === 'DONE').slice(-5).map((item) => ({ id: item.id, seq: item.seq, kind: item.kind, text: item.text.slice(0, 80), finishedAtIso: item.finishedAtIso })),
    processing: doc.items.filter((item) => item.status === 'PROCESSING').map((item) => ({ id: item.id, seq: item.seq, text: item.text.slice(0, 80) })),
  };
}
