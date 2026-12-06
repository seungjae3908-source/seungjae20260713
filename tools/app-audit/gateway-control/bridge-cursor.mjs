/**
 * bridge-cursor.mjs — Goose 봇 세션 읽기 위치(cursor)를 "세션별"로 관리한다.
 *
 * 실제 사고(2026-12-06): 기존 브리지는 cursor 를 **전역 max(id)** 하나로 저장하면서
 * messages 는 **활성 세션 하나만** 읽었다. 그래서
 *   - 다른 세션(또는 같은 세션의 toolResponse) 행이 cursor 를 전진시키고,
 *   - 세션이 회전한 뒤 새 세션에 도착한 실제 텔레그램 메시지가 "이미 지나간 id"가 되어
 *     영원히 처리되지 않았다(사용자: "말을 걸어도 답이 없다").
 *   - offset 파일이 원자적 교체 찰나에 사라지면 cursor===0 → global max 로 점프해
 *     밀린 명령을 통째로 건너뛰었다.
 *
 * 새 규칙:
 *   1) cursor 는 session_id 별로 따로 저장한다. 다른 세션의 행은 이 세션의 cursor 를 움직이지 않는다.
 *   2) lastHandledId 는 "실제로 처리한 사람 발화"의 최대 id 다. 새 세션을 처음 볼 때의 시작점으로 쓴다.
 *      → 회전 직후 새 세션에 이미 쌓여 있던 메시지(id > lastHandledId)를 놓치지 않는다.
 *   3) 파일이 없거나 깨졌을 때를 대비해 .bak 사본을 함께 쓴다.
 *   4) 정말로 파일이 모두 사라졌을 때만 bootstrap(현재 global max)으로 시작하고, 그 사실을 기록한다.
 *      (과거 명령을 재실행하는 것이 더 위험하므로 replay 는 하지 않는다)
 */

export const BRIDGE_CURSOR_CONTRACT = 'goose-gateway-bridge-cursor/v2';
const MAX_SESSIONS = 100;

export function emptyCursorDoc() {
  return {
    contract: BRIDGE_CURSOR_CONTRACT,
    version: 2,
    lastHandledId: 0,
    sessions: {},
    updatedAtIso: null,
  };
}

/** 기존 {offset:N} 문서를 새 문서로 마이그레이션한다(값 보존, replay 없음). */
export function migrateLegacyCursor(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.sessions && typeof raw.sessions === 'object') return normalizeCursorDoc(raw);
  const legacy = Number(raw.offset);
  if (!Number.isFinite(legacy) || legacy < 0) return null;
  return { ...emptyCursorDoc(), lastHandledId: Math.floor(legacy), migratedFrom: 'legacy-offset' };
}

export function normalizeCursorDoc(raw) {
  const doc = emptyCursorDoc();
  if (!raw || typeof raw !== 'object') return doc;
  doc.lastHandledId = Math.max(0, Number(raw.lastHandledId ?? 0) || 0);
  const sessions = raw.sessions && typeof raw.sessions === 'object' ? raw.sessions : {};
  for (const [sessionId, value] of Object.entries(sessions)) {
    const cursor = Number(value);
    if (!sessionId || !Number.isFinite(cursor) || cursor < 0) continue;
    doc.sessions[String(sessionId)] = Math.floor(cursor);
  }
  doc.updatedAtIso = raw.updatedAtIso ?? null;
  return doc;
}

/**
 * 이 세션에서 다음에 읽을 id.
 *
 * 한 번이라도 본 세션은 **그 세션의 커서만** 쓴다 — lastHandledId(다른 세션의 처리 결과가
 * 섞인 값)를 max 로 끌어올리면 "다른 세션 행이 이 세션의 메시지를 건너뛰게" 만드는 원래 버그가
 * 그대로 재현된다. lastHandledId 는 **처음 보는 세션의 시작점**으로만 쓴다.
 */
export function sessionCursor(doc, sessionId) {
  const own = doc?.sessions?.[String(sessionId ?? '')];
  const ownNumber = Number(own);
  if (own !== undefined && own !== null && Number.isFinite(ownNumber) && ownNumber >= 0) return Math.floor(ownNumber);
  return Math.max(0, Number(doc?.lastHandledId ?? 0) || 0);
}

/** 이 세션에서 row 를 "검토했다"고 기록한다(처리/스킵 모두). */
export function advanceSession(doc, sessionId, id) {
  const key = String(sessionId ?? '');
  const next = Number(id);
  if (!key || !Number.isFinite(next) || next < 0) return doc;
  const own = Number(doc.sessions[key] ?? 0) || 0;
  if (next > own) doc.sessions[key] = Math.floor(next);
  // 세션 맵이 무한정 커지지 않게 최근 100개만 유지한다.
  const keys = Object.keys(doc.sessions);
  if (keys.length > MAX_SESSIONS) {
    for (const stale of keys.slice(0, keys.length - MAX_SESSIONS)) delete doc.sessions[stale];
  }
  return doc;
}

/** 실제로 처리한 사람 발화 id 를 기록한다(새 세션 시작점). */
export function markHandled(doc, id, sessionId = null) {
  const next = Number(id);
  if (!Number.isFinite(next) || next < 0) return doc;
  if (next > Number(doc.lastHandledId ?? 0)) doc.lastHandledId = Math.floor(next);
  if (sessionId) advanceSession(doc, sessionId, next);
  return doc;
}

/** 첫 실행/파일 유실 시: 현재 global max 로 시작한다(과거 재실행 방지). */
export function bootstrapCursor(doc, globalMaxId) {
  const base = Math.max(0, Number(globalMaxId ?? 0) || 0);
  doc.lastHandledId = Math.max(Number(doc.lastHandledId ?? 0) || 0, base);
  return doc;
}

/** 테스트/로그용 요약(값 자체는 작다). */
export function describeCursor(doc) {
  return {
    contract: doc?.contract ?? BRIDGE_CURSOR_CONTRACT,
    lastHandledId: Number(doc?.lastHandledId ?? 0) || 0,
    sessions: Object.keys(doc?.sessions ?? {}).length,
  };
}
