/**
 * telegram-peek.mjs — "긴 작업 중에도 멈춰/이어서 해 가 즉시 먹히게" 하는 긴급 제어 레인.
 *
 * 왜 필요한가(실측 2026-12-06):
 *   Goose 게이트웨이는 **턴을 직렬화**한다. 즉 에이전트가 긴 작업(도구 호출)을 실행하는 동안에는
 *   새 Telegram 메시지를 getUpdates 로 읽지 않는다. 그래서 사용자의 "멈춰"는 게이트웨이가
 *   그 턴을 끝낼 때까지 Telegram 서버 큐에 그대로 남고, `sessions.db` 에도 나타나지 않는다.
 *   브리지는 sessions.db 만 읽으므로 → 중단 명령을 **영원히 보지 못한다**(= "멈춰 해도 계속함").
 *
 * 해결:
 *   - 게이트웨이가 턴을 실행하는 동안(폴링하지 않는 동안) `getUpdates` 를 **offset 없이**(= 소비하지 않고)
 *     한 번 엿본다. Telegram 은 offset 없는 getUpdates 로는 업데이트를 삭제하지 않는다.
 *   - 그 안에서 **중단/재개/순서변경**만 골라 즉시 실행한다(작업 지시·질문은 절대 가로채지 않는다).
 *   - 소비(offset 전진)는 하지 않는다 → 게이트웨이가 나중에 같은 메시지를 정상적으로 받는다.
 *     (중단은 멱등이라 두 번 실행해도 안전하다)
 *
 * 안전:
 *   - 다른 폴러가 롱폴 중이면 409 Conflict 가 난다 → 즉시 중단하고 backoff(기본 30초) 한다.
 *     (게이트웨이가 죽는 사고를 만들지 않기 위해 재시도 폭주를 금지한다)
 *   - 이미 처리한 update_id 는 상태 파일에 남겨 재실행하지 않는다.
 *   - 발신자는 **userId 허용목록**만 인정한다(채팅방은 신원이 아니다).
 */
import { readFileSync, writeFileSync } from 'node:fs';

export const PEEK_CONTRACT = 'goose-gateway-peek-control/v1';
export const PEEK_STATE_FILE = 'goose-bot-peek.json';
const MAX_HANDLED_IDS = 200;

/** 업데이트에서 사용자 발화를 꺼낸다(메시지/편집 메시지). */
export function extractPeekMessage(update) {
  const message = update?.message ?? update?.edited_message ?? null;
  if (!message) return null;
  const text = String(message.text ?? message.caption ?? '').trim();
  if (!text) return null;
  const userId = message.from?.id !== undefined ? String(message.from.id) : null;
  const chatId = message.chat?.id !== undefined ? String(message.chat.id) : null;
  if (!userId || !chatId) return null;
  return { updateId: Number(update.update_id), messageId: Number(message.message_id), text, userId, chatId };
}

/** 발신자 허용 판정 — peek 는 상태를 바꾸므로 userId 만 인정한다. */
export function isAllowedPeekSender(message, { allowedUserIds = [] } = {}) {
  if (!message) return false;
  const users = allowedUserIds.map((value) => String(value ?? '').trim()).filter(Boolean);
  if (users.length === 0) return false;
  return users.includes(String(message.userId ?? ''));
}

/**
 * 제어 발화만 고른다. `classify(text)` 는 'stop' | 'resume' | 'reorder' | null 을 돌려준다.
 * 이미 처리한 updateId 는 제외하고, 오래된 것부터 정렬한다.
 */
export function selectControlUpdates(updates, { allowedUserIds = [], classify, handled = new Set() } = {}) {
  const out = [];
  for (const update of Array.isArray(updates) ? updates : []) {
    const message = extractPeekMessage(update);
    if (!message) continue;
    const updateId = Number(message.updateId);
    if (!Number.isFinite(updateId)) continue;
    if (handled.has(updateId)) continue;
    if (!isAllowedPeekSender(message, { allowedUserIds })) { out.push({ ...message, ignored: 'SENDER_NOT_ALLOWED', kind: null }); continue; }
    let kind = null;
    try { kind = classify?.(message.text) ?? null; } catch { kind = null; }
    if (!kind) continue; // 작업 지시·질문은 가로채지 않는다(게이트웨이가 처리)
    out.push({ ...message, kind });
  }
  return out.sort((a, b) => Number(a.updateId) - Number(b.updateId));
}

/** offset 을 넘기지 않는 getUpdates = 비파괴 엿보기. */
export async function peekUpdates({ token, fetchImpl = globalThis.fetch, timeoutMs = 0, limit = 10, signal = null } = {}) {
  if (!token) return { contract: PEEK_CONTRACT, ok: false, conflict: false, updates: [], error: 'TOKEN_MISSING' };
  const url = `https://api.telegram.org/bot${token}/getUpdates?timeout=${Math.max(0, Number(timeoutMs) || 0)}&limit=${Math.max(1, Math.min(100, Number(limit) || 10))}`;
  try {
    const response = await fetchImpl(url, signal ? { signal } : undefined);
    const body = await response.json();
    if (body?.ok === true) return { contract: PEEK_CONTRACT, ok: true, conflict: false, updates: Array.isArray(body.result) ? body.result : [], error: null };
    const conflict = Number(body?.error_code) === 409;
    return { contract: PEEK_CONTRACT, ok: false, conflict, updates: [], error: String(body?.description ?? 'PEEK_FAILED').slice(0, 120), errorCode: Number(body?.error_code ?? 0) };
  } catch (error) {
    return { contract: PEEK_CONTRACT, ok: false, conflict: false, updates: [], error: String(error?.code ?? error?.message ?? 'PEEK_NETWORK_ERROR').slice(0, 120) };
  }
}

export function loadPeekState(path) {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    const handled = Array.isArray(raw?.handled) ? raw.handled.map(Number).filter((value) => Number.isFinite(value)) : [];
    return { contract: PEEK_CONTRACT, lastUpdateId: Number(raw?.lastUpdateId ?? 0) || 0, handled };
  } catch {
    return { contract: PEEK_CONTRACT, lastUpdateId: 0, handled: [] };
  }
}

export function savePeekState(path, state) {
  try {
    const handled = [...new Set((state?.handled ?? []).map(Number).filter((value) => Number.isFinite(value)))].slice(-MAX_HANDLED_IDS);
    writeFileSync(path, `${JSON.stringify({ contract: PEEK_CONTRACT, lastUpdateId: Number(state?.lastUpdateId ?? 0) || 0, handled, updatedAtIso: new Date().toISOString() })}\n`, { mode: 0o600 });
    return true;
  } catch { return false; }
}

/**
 * 엿보기 제어기.
 *
 * @param {object} options
 * @param {string} options.token             Goose 봇 토큰
 * @param {string} options.statePath         처리 이력(update_id) 파일
 * @param {(text:string)=>('stop'|'resume'|'reorder'|null)} options.classify
 * @param {(item:object)=>Promise<any>} options.handle   실제 실행(수신 파이프라인 재사용)
 * @param {Function} [options.fetchImpl]
 * @param {string[]} [options.allowedUserIds]
 * @param {number} [options.minIntervalMs=2500]
 * @param {number} [options.conflictBackoffMs=30000]
 */
export function createPeekControl({
  token,
  statePath,
  classify,
  handle,
  fetchImpl = globalThis.fetch,
  allowedUserIds = [],
  minIntervalMs = 2_500,
  conflictBackoffMs = 30_000,
  httpTimeoutMs = 5_000,
  log = null,
  now = () => Date.now(),
} = {}) {
  let state = loadPeekState(statePath);
  let lastRunMs = 0;
  let conflictUntilMs = 0;
  let conflictLogged = false;

  async function runOnce({ force = false } = {}) {
    const at = now();
    if (!force && (at - lastRunMs) < minIntervalMs) return { ok: true, skipped: 'THROTTLED', handled: [] };
    if (!force && at < conflictUntilMs) return { ok: true, skipped: 'CONFLICT_BACKOFF', handled: [] };
    lastRunMs = at;
    // HTTP 자체가 매달리면 수신 루프가 멈춘다 → 반드시 짧은 타임아웃을 건다.
    let signal = null;
    try { signal = AbortSignal.timeout(httpTimeoutMs); } catch { signal = null; }
    const peeked = await peekUpdates({ token, fetchImpl, signal });
    if (!peeked.ok) {
      if (peeked.conflict) {
        conflictUntilMs = at + conflictBackoffMs;
        if (!conflictLogged) {
          conflictLogged = true;
          try { await log?.({ event: 'PEEK_CONFLICT_BACKOFF', transport: 'goose-bot', source: 'peek', backoffMs: conflictBackoffMs, detail: peeked.error }); } catch { /* ignore */ }
        }
        return { ok: false, skipped: 'PEEK_CONFLICT', handled: [] };
      }
      try { await log?.({ event: 'PEEK_ERROR', transport: 'goose-bot', source: 'peek', error: peeked.error }); } catch { /* ignore */ }
      return { ok: false, error: peeked.error, handled: [] };
    }
    conflictUntilMs = 0;
    conflictLogged = false;
    const handled = new Set(state.handled);
    const items = selectControlUpdates(peeked.updates, { allowedUserIds, classify, handled });
    const results = [];
    for (const item of items) {
      if (item.ignored) {
        try { await log?.({ event: 'PEEK_IGNORED_SENDER', transport: 'goose-bot', source: 'peek', updateId: item.updateId, userId: item.userId, chatId: item.chatId }); } catch { /* ignore */ }
        continue;
      }
      let ok = true;
      let error = null;
      try {
        await handle(item);
      } catch (thrown) {
        ok = false;
        error = String(thrown?.code ?? thrown?.message ?? 'PEEK_HANDLE_FAILED').slice(0, 120);
      }
      results.push({ updateId: item.updateId, kind: item.kind, ok, error });
      // 실패해도 무한 재시도를 막기 위해 기록한다(중단은 다음 사이클에 sessions.db 경로로도 온다).
      state.handled.push(Number(item.updateId));
      state.lastUpdateId = Math.max(Number(state.lastUpdateId) || 0, Number(item.updateId) || 0);
      try { await log?.({ event: 'PEEK_CONTROL_HANDLED', transport: 'goose-bot', source: 'peek', updateId: item.updateId, kind: item.kind, ok, error, text: String(item.text).slice(0, 120) }); } catch { /* ignore */ }
    }
    if (results.length > 0) savePeekState(statePath, state);
    return { ok: true, handled: results, peekedCount: peeked.updates.length };
  }

  return {
    contract: PEEK_CONTRACT,
    runOnce,
    state: () => ({ ...state }),
    /** 테스트/복구용: 처리 이력 초기화(같은 메시지를 다시 처리). */
    reset: () => { state = { contract: PEEK_CONTRACT, lastUpdateId: 0, handled: [] }; savePeekState(statePath, state); },
  };
}
