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
  // 텍스트 상한: 예전 1000자는 장문 지시(코드/로그 포함)를 **조용히** 잘라 실행했다
  //   (사용자는 온전히 전달됐다고 믿는다). 4000자로 올리고, 잘린 사실을 항목에 남긴다.
  const MAX_INSTRUCTION_CHARS = 4000;
  const truncated = body.length > MAX_INSTRUCTION_CHARS;
  const storedBody = truncated ? body.slice(0, MAX_INSTRUCTION_CHARS) : body;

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
    text: storedBody,
    dedupeKey: key,
    status: 'PENDING',
    by,
    transport,
    meta,
    priority: Number(meta?.priority ?? 0) || 0,
    truncated,
    originalLength: body.length,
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

function priorityOf(item) { return Number(item?.priority ?? 0) || 0; }

/** 대기 항목 정렬(priority desc, seq asc). */
export function pendingSorted(items = []) {
  return items
    .filter((item) => item.status === 'PENDING')
    .sort((a, b) => (priorityOf(b) - priorityOf(a)) || (Number(a.seq) - Number(b.seq)));
}

function summaryOf(item) {
  return { id: item.id, seq: item.seq, kind: item.kind, priority: priorityOf(item), text: String(item.text ?? '').slice(0, 160) };
}

/** 대기열 표시용 순번(1부터). */
export function pendingOrder(stateRoot) {
  return pendingSorted(readInstructionDoc(stateRoot).items)
    .map((item, index) => ({ position: index + 1, id: item.id, seq: item.seq, kind: item.kind, priority: priorityOf(item), text: String(item.text ?? '').slice(0, 160) }));
}

/**
 * 대기 항목을 맨 앞으로 올린다("2번 먼저 해", "이거 먼저" 등).
 *
 * 매칭 우선순위: id → seq → position(1부터, 현재 정렬 기준) → 텍스트 부분일치.
 * priority 를 최댓값+1 로 올려 "맨 앞"을 만든다(동률이면 seq 로 다시 정렬되므로 확실히 앞선다).
 */
export function promoteInstruction(stateRoot, { id = null, seq = null, position = null, text = null, by = 'telegram', nowMs = Date.now() } = {}) {
  const doc = readInstructionDoc(stateRoot);
  const pending = pendingSorted(doc.items);
  if (pending.length === 0) return { ok: false, reason: 'NO_PENDING', moved: 0, pending: [] };

  let target = null;
  if (id) target = pending.find((item) => item.id === id) ?? null;
  if (!target && seq !== null && seq !== undefined) target = pending.find((item) => Number(item.seq) === Number(seq)) ?? null;
  if (!target && position !== null && position !== undefined) {
    const index = Number(position) - 1;
    if (Number.isInteger(index) && index >= 0 && index < pending.length) target = pending[index];
  }
  if (!target && text) {
    const needle = normalizeInstructionText(text);
    if (needle) {
      const exact = pending.filter((item) => normalizeInstructionText(item.text) === needle);
      const partial = pending.filter((item) => normalizeInstructionText(item.text).includes(needle) || needle.includes(normalizeInstructionText(item.text)));
      target = exact[0] ?? (partial.length === 1 ? partial[0] : null);
    }
  }
  if (!target) return { ok: false, reason: 'TARGET_NOT_FOUND', moved: 0, pending: pending.map(summaryOf) };

  const from = pending.findIndex((item) => item.id === target.id) + 1;
  if (from === 1) return { ok: true, moved: 0, from, to: 1, item: summaryOf(target), pending: pending.map(summaryOf), reason: 'ALREADY_FIRST' };

  const maxPriority = pending.reduce((max, item) => Math.max(max, priorityOf(item)), 0);
  const items = doc.items.map((item) => (item.id === target.id
    ? { ...item, priority: maxPriority + 1, promotedBy: by, promotedAtIso: new Date(nowMs).toISOString() }
    : item));
  writeJsonAtomic(instructionsPath(stateRoot), { ...doc, items, updatedAtIso: new Date(nowMs).toISOString() });
  const after = pendingSorted(items);
  return { ok: true, moved: 1, from, to: 1, item: summaryOf(target), reason: 'PROMOTED', pending: after.map(summaryOf) };
}

/** 우선순위를 내린다("이건 나중에"). */
export function demoteInstruction(stateRoot, { id = null, seq = null, position = null, text = null, by = 'telegram', nowMs = Date.now() } = {}) {
  const doc = readInstructionDoc(stateRoot);
  const pending = pendingSorted(doc.items);
  if (pending.length === 0) return { ok: false, reason: 'NO_PENDING', pending: [] };
  let target = null;
  if (id) target = pending.find((item) => item.id === id) ?? null;
  if (!target && seq !== null && seq !== undefined) target = pending.find((item) => Number(item.seq) === Number(seq)) ?? null;
  if (!target && position !== null && position !== undefined) target = pending[Number(position) - 1] ?? null;
  if (!target && text) {
    const needle = normalizeInstructionText(text);
    const hits = pending.filter((item) => needle && normalizeInstructionText(item.text).includes(needle));
    target = hits.length === 1 ? hits[0] : null;
  }
  if (!target) return { ok: false, reason: 'TARGET_NOT_FOUND', pending: pending.map(summaryOf) };
  const minPriority = pending.reduce((min, item) => Math.min(min, priorityOf(item)), 0);
  const items = doc.items.map((item) => (item.id === target.id
    ? { ...item, priority: minPriority - 1, demotedBy: by, demotedAtIso: new Date(nowMs).toISOString() }
    : item));
  writeJsonAtomic(instructionsPath(stateRoot), { ...doc, items, updatedAtIso: new Date(nowMs).toISOString() });
  return { ok: true, moved: 1, item: summaryOf(target), reason: 'DEMOTED', pending: pendingSorted(items).map(summaryOf) };
}

/** 대기 항목 하나를 취소한다(실행하지 않고 SUPERSEDED). */
export function cancelInstruction(stateRoot, { id = null, seq = null, position = null, text = null, by = 'telegram', nowMs = Date.now() } = {}) {
  const doc = readInstructionDoc(stateRoot);
  const pending = pendingSorted(doc.items);
  let target = null;
  if (id) target = pending.find((item) => item.id === id) ?? null;
  if (!target && seq !== null && seq !== undefined) target = pending.find((item) => Number(item.seq) === Number(seq)) ?? null;
  if (!target && position !== null && position !== undefined) target = pending[Number(position) - 1] ?? null;
  if (!target && text) {
    const needle = normalizeInstructionText(text);
    const hits = pending.filter((item) => needle && normalizeInstructionText(item.text).includes(needle));
    target = hits.length === 1 ? hits[0] : null;
  }
  if (!target) return { ok: false, reason: 'TARGET_NOT_FOUND', pending: pending.map(summaryOf) };
  const items = doc.items.map((item) => (item.id === target.id
    ? { ...item, status: 'SUPERSEDED', result: `CANCELLED_BY:${by}`, finishedAtIso: new Date(nowMs).toISOString() }
    : item));
  writeJsonAtomic(instructionsPath(stateRoot), { ...doc, items, updatedAtIso: new Date(nowMs).toISOString() });
  return { ok: true, cancelled: 1, item: summaryOf(target), pending: pendingSorted(items).map(summaryOf) };
}

/** 다음 대기 항목을 가져가 PROCESSING 으로 표시한다(priority desc → seq asc). */
export function takeNextInstruction(stateRoot, { nowMs = Date.now() } = {}) {
  const doc = readInstructionDoc(stateRoot);
  const next = pendingSorted(doc.items)[0];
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
    pendingList: pendingSorted(doc.items).map((item, index) => ({ id: item.id, seq: item.seq, position: index + 1, kind: item.kind, priority: priorityOf(item), text: item.text.slice(0, 80), receivedAtIso: item.receivedAtIso })),
    recentDone: doc.items.filter((item) => item.status === 'DONE').slice(-5).map((item) => ({ id: item.id, seq: item.seq, kind: item.kind, text: item.text.slice(0, 80), finishedAtIso: item.finishedAtIso })),
    processing: doc.items.filter((item) => item.status === 'PROCESSING').map((item) => ({ id: item.id, seq: item.seq, text: item.text.slice(0, 80) })),
  };
}
