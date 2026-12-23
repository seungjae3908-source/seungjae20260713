/**
 * session-resolver.mjs — "지금 사용자가 실제로 말하고 있는 goose 세션"을 찾는다.
 *
 * 왜 필요한가(실측 결함 2026-12-06):
 *   bridge 는 `--session-id 20261126_1` 기본값으로 messages 를 읽었다. 그런데 게이트웨이가
 *   턴 상한/재시작으로 세션을 회전하면(예: 20261206_1) 새 대화는 다른 session_id 로 쌓인다.
 *   그 순간부터 bridge 는 사용자의 /stop·질문을 **하나도 보지 못한다**. 사용자 눈에는
 *   "멈춰라고 했는데 계속 하고, 말을 걸어도 대답이 없다"로 보인다.
 *
 * 해결:
 *   세션 ID 를 하드코딩하지 않고, "사람이 마지막으로 말한 세션"을 매 회차 다시 계산한다.
 *   - toolResponse(도구 실행 결과)는 사람 발화가 아니다 → 제외.
 *   - 후보 세션들의 마지막 사람 발화 id 를 비교해 가장 최근 것을 고른다.
 *   - 아무 것도 못 찾으면 설정된 fallback 세션을 그대로 쓴다(하위 호환).
 *
 * 이 모듈은 읽기 전용이다(sessions.db 를 readOnly 로 연다).
 */
export const SESSION_RESOLVER_CONTRACT = 'goose-gateway-session-resolver/v1';

/*
 * 왜 "최신 사람 발화 세션"만으로는 부족한가(실측 2026-12-06):
 *   사용자가 터미널에서 직접 연 세션이 텔레그램 세션보다 더 최근 사람 발화를 갖는 순간이 있다.
 *   그때 무조건 최신 세션을 고르면 bridge 가 터미널 세션을 감시하게 되어, 텔레그램 명령을 놓치고
 *   /stop 은 엉뚱한 세션을 본다. 그래서 "텔레그램으로 주입된 발화"를 먼저 찾고, 그것이 없을 때만
 *   최신 사람 발화 세션으로 폴백한다.
 */
/**
 * metadata 로 "사람이 텔레그램에서 보낸 말"만 고른다.
 *
 * 함정(2026-12-06 실측): agentVisible 값은 goose 버전/주입 경로에 따라 다르다.
 *   - 게이트웨이가 세션에 주입한 발화: agentVisible:true  (실측 예: /new, "기존작업 이어서해")
 *   - 하네스가 기록한 발화          : agentVisible:false
 * 둘 다 **사용자가 실제로 보낸 말**이다. agentVisible 로 거르면 한쪽을 통째로 놓쳐
 * "bridge 가 엉뚱한 세션을 감시"하게 된다(증상: 말을 걸어도 답이 없다).
 * 그래서 agentVisible 은 보지 않고, 대신 다음을 확실히 배제한다.
 *   - turnContext / compactionSummary (내부 주입)
 *   - toolResponse (도구 실행 결과 — 사람 발화가 아니다)
 *   - text 파트가 없는 행
 */

/**
 * sessions 테이블 컬럼은 goose 버전에 따라 다르다(session_type 이 없을 수 있다).
 * 테스트/구버전 DB 에서도 동작하도록 가능한 컬럼 집합을 순서대로 시도한다.
 */
function readSessionRows(db, limit) {
  const attempts = [
    'select id, updated_at, created_at, session_type, working_dir from sessions order by updated_at desc limit ?',
    'select id, updated_at, created_at, session_type from sessions order by updated_at desc limit ?',
    'select id, updated_at, created_at from sessions order by updated_at desc limit ?',
    'select id, updated_at from sessions order by updated_at desc limit ?',
  ];
  for (const sql of attempts) {
    try { return db.prepare(sql).all(limit); } catch { /* 다음 형태 시도 */ }
  }
  return null;
}

function readOneSessionRow(db, sessionId) {
  const attempts = [
    'select id, updated_at, created_at, session_type, working_dir from sessions where id = ?',
    'select id, updated_at, created_at, session_type from sessions where id = ?',
    'select id, updated_at, created_at from sessions where id = ?',
    'select id, updated_at from sessions where id = ?',
  ];
  for (const sql of attempts) {
    try { return db.prepare(sql).get(sessionId) ?? null; } catch { /* 다음 형태 시도 */ }
  }
  return null;
}

/** "2026-12-06 04:03:18" (UTC) → epoch ms. 파싱 실패 시 null. */
export function parseSessionCreatedAt(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u.test(text) ? `${text.replace(' ', 'T')}Z` : text;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * 세션이 "게이트웨이가 구동하는 세션"인지 판별한다.
 *
 * metadata 의 agentVisible 값은 goose 버전/주입 경로에 따라 달라 신뢰할 수 없다(실측).
 * 대신 세션 자체의 표식을 쓴다.
 *   - session_type = 'gateway'                 (실측: 20261126_1)
 *   - working_dir 이 ~/.config/goose/gateway/… (게이트웨이가 세션을 띄우는 디렉터리)
 */
export function isGatewaySession(row) {
  if (!row) return false;
  if (String(row.session_type ?? '').toLowerCase() === 'gateway') return true;
  return /[\\/]\.config[\\/]goose[\\/]gateway[\\/]/u.test(String(row.working_dir ?? ''));
}

/** toolResponse 행은 "사람이 한 말"이 아니다. SQL LIKE 로 걸러낸다. */
const HUMAN_USER_SQL = `
  select max(id) as id
    from messages
   where session_id = ?
     and role = 'user'
     and content_json not like '%"type":"toolResponse"%'
     and content_json like '%"type":"text"%'
     and (metadata_json is null or metadata_json not like '%"turnContext":true%')
     and (metadata_json is null or metadata_json not like '%"compactionSummary":true%')
     and (metadata_json is null or metadata_json not like '%"userVisible":false%')
`;

/** 전역에서 가장 최근 "사람이 쓴 글" 행(세션 후보 목록 제한과 무관). */
const LATEST_HUMAN_SQL = `
  select id, session_id
    from messages
   where role = 'user'
     and content_json not like '%"type":"toolResponse"%'
     and content_json like '%"type":"text"%'
     and (metadata_json is null or metadata_json not like '%"turnContext":true%')
     and (metadata_json is null or metadata_json not like '%"compactionSummary":true%')
     and (metadata_json is null or metadata_json not like '%"userVisible":false%')
   order by id desc
   limit 1
`;

/**
 * 활성 세션을 계산한다.
 * @param {object} db node:sqlite DatabaseSync (readOnly)
 * @param {{fallbackSessionId?: string|null, maxCandidates?: number}} [options]
 * @returns {{sessionId: string|null, lastUserMessageId: number, updatedAt: string|null, reason: string, candidates: Array<object>}}
 */
export function resolveActiveSession(db, { fallbackSessionId = null, maxCandidates = 20 } = {}) {
  if (!db || typeof db.prepare !== 'function') {
    return { contract: SESSION_RESOLVER_CONTRACT, sessionId: fallbackSessionId ?? null, lastUserMessageId: 0, updatedAt: null, reason: 'NO_DB', candidates: [] };
  }
  const sessions = readSessionRows(db, Number(maxCandidates) || 20);
  if (!sessions) {
    return { contract: SESSION_RESOLVER_CONTRACT, sessionId: fallbackSessionId ?? null, lastUserMessageId: 0, updatedAt: null, reason: 'SESSIONS_QUERY_FAILED', candidates: [] };
  }
  const stmt = db.prepare(HUMAN_USER_SQL);

  // 1) 전역에서 가장 최근 사람 발화가 어느 세션에 있는지 본다(후보 20개 제한과 무관).
  let latest = null;
  try {
    const row = db.prepare(LATEST_HUMAN_SQL).get();
    if (row?.session_id) latest = { sessionId: String(row.session_id), messageId: Number(row.id) || 0 };
  } catch { latest = null; }
  const latestSessionRow = latest ? readOneSessionRow(db, latest.sessionId) : null;
  const latestIsGateway = isGatewaySession(latestSessionRow);

  // 2) 최근 세션 후보 목록(사람 발화가 있는 세션만).
  const candidates = [];
  const seen = new Set();
  const pushCandidate = (session) => {
    if (!session || seen.has(String(session.id))) return;
    seen.add(String(session.id));
    let lastUserMessageId = 0;
    try {
      const row = stmt.get(session.id);
      lastUserMessageId = Number(row?.id ?? 0) || 0;
    } catch { lastUserMessageId = 0; }
    if (lastUserMessageId <= 0) return;
    candidates.push({
      sessionId: String(session.id),
      lastUserMessageId,
      updatedAt: session.updated_at ?? null,
      createdAt: session.created_at ?? null,
      sessionType: session.session_type ?? null,
      workingDir: session.working_dir ?? null,
      gateway: isGatewaySession(session),
    });
  };
  for (const session of sessions) pushCandidate(session);
  // 최신 발화 세션이 최근 20개 밖이어도 후보에 포함한다(장시간 유휴 후 회전 대비).
  if (latest && !seen.has(latest.sessionId)) pushCandidate(latestSessionRow);

  /**
   * 게이트웨이 세션이 있으면 그것이 정답이다(세션 표식 기반).
   *
   * 이유: 텔레그램으로 온 발화는 게이트웨이 세션에만 들어간다. 터미널에서 직접 연 세션이
   * 더 최근일 수 있지만, 그 대화를 텔레그램으로 답하면 사용자가 보지도 않은 답이 날아간다
   * (그리고 진짜 텔레그램 명령은 하나도 처리되지 않는다 — 원래 사고).
   * 여러 개면 마지막 사람 발화가 가장 최근인 게이트웨이 세션을 쓴다.
   */
  const gatewayBest = candidates
    .filter((candidate) => candidate.gateway)
    .sort((a, b) => b.lastUserMessageId - a.lastUserMessageId)[0] ?? null;
  if (gatewayBest) {
    return {
      contract: SESSION_RESOLVER_CONTRACT,
      sessionId: gatewayBest.sessionId,
      lastUserMessageId: gatewayBest.lastUserMessageId,
      updatedAt: gatewayBest.updatedAt,
      createdAt: gatewayBest.createdAt,
      createdAtMs: parseSessionCreatedAt(gatewayBest.createdAt),
      sessionType: gatewayBest.sessionType,
      reason: 'GATEWAY_SESSION',
      gatewaySessionId: gatewayBest.sessionId,
      candidates,
    };
  }

  const bestByHuman = candidates.slice().sort((a, b) => b.lastUserMessageId - a.lastUserMessageId)[0] ?? null;
  const best = bestByHuman;
  if (best) {
    const reason = fallbackSessionId && best.sessionId !== fallbackSessionId ? 'ROTATED_SESSION' : 'LATEST_HUMAN_MESSAGE';
    return {
      contract: SESSION_RESOLVER_CONTRACT,
      sessionId: best.sessionId,
      lastUserMessageId: best.lastUserMessageId,
      updatedAt: best.updatedAt,
      createdAt: best.createdAt ?? null,
      createdAtMs: parseSessionCreatedAt(best.createdAt ?? null),
      sessionType: best.sessionType ?? null,
      reason,
      gatewaySessionId: null,
      candidates,
    };
  }
  return {
    contract: SESSION_RESOLVER_CONTRACT,
    sessionId: fallbackSessionId ?? null,
    lastUserMessageId: 0,
    updatedAt: null,
    createdAt: null,
    createdAtMs: null,
    sessionType: null,
    reason: fallbackSessionId ? 'FALLBACK_NO_HUMAN_MESSAGE' : 'NO_HUMAN_MESSAGE',
    gatewaySessionId: null,
    candidates,
  };
}

/**
 * 세션 회전 후에도 메시지를 잃지 않도록, "세션과 무관하게" 새 사람 발화를 읽는 질의.
 * id 는 DB 전역 단조 증가이므로 cursor 하나로 안전하게 따라잡을 수 있다.
 */
export function selectHumanUserMessages(db, { cursor = 0, limit = 50 } = {}) {
  if (!db || typeof db.prepare !== 'function') return [];
  const stmt = db.prepare(`
    select id, session_id, role, content_json, metadata_json
      from messages
     where role = 'user'
       and id > ?
       and content_json not like '%"type":"toolResponse"%'
     order by id asc
     limit ?
  `);
  return stmt.all(Number(cursor) || 0, Number(limit) || 50);
}
