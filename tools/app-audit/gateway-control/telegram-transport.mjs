/**
 * telegram-transport.mjs — 기존 텔레그램 봇으로 명령을 받고 응답한다(새 봇 생성 금지).
 *
 * 두 개의 "기존" 경로를 지원한다.
 *   1) app-bot   : api-server/.env 의 TELEGRAM_BOT_TOKEN (기존 @jisik_signal_bot).
 *                  webhook 이 설정되어 있지 않고(getWebhookInfo 확인), 아무도 getUpdates 를
 *                  소비하지 않으므로 long-poll 을 추가해도 기존 기능(발신 알림)이 깨지지 않는다.
 *   2) goose-bot : Goose Gateway 가 실제로 대화하는 봇. 이 봇의 getUpdates 는 Gateway 가
 *                  이미 소비하고 있으므로 절대 건드리지 않는다(409 Conflict = Gateway 정지).
 *                  대신 Gateway 가 스스로 기록하는 sessions.db 에서 사용자 메시지를 읽고,
 *                  같은 봇 토큰의 sendMessage 로만 응답한다(수신 소비자 교체 없음).
 */
import { existsSync, readFileSync, openSync, closeSync, writeFileSync, unlinkSync, chmodSync } from 'node:fs';
import { resolve } from 'node:path';
import { readJson, writeJsonAtomic, ensureControlDir, controlPath } from './state-store.mjs';

export function parseEnvFile(path) {
  if (!existsSync(path)) return {};
  const out = {};
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/u)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/u.exec(line);
    if (match) out[match[1]] = match[2].replace(/^["']|["']$/gu, '').trim();
  }
  return out;
}

export function loadAppBotConfig(repoRoot) {
  const env = parseEnvFile(resolve(repoRoot, 'api-server/.env'));
  return {
    token: String(env.TELEGRAM_BOT_TOKEN ?? '').trim(),
    chatId: String(env.TELEGRAM_CHAT_ID ?? '').trim(),
    source: 'api-server/.env',
  };
}

export function loadGooseBotConfig() {
  const env = parseEnvFile('/root/.config/goose/telegram.env');
  return { token: String(env.TELEGRAM_BOT_TOKEN ?? '').trim(), source: '/root/.config/goose/telegram.env' };
}

async function botApi(token, method, payload = null, { timeoutMs = 35_000 } = {}) {
  const url = `https://api.telegram.org/bot${token}/${method}`;
  const options = { signal: AbortSignal.timeout(timeoutMs) };
  if (payload) {
    options.method = 'POST';
    options.headers = { 'content-type': 'application/json' };
    options.body = JSON.stringify(payload);
  }
  const response = await fetch(url, options);
  const json = await response.json().catch(() => null);
  return { ok: response.ok && json?.ok === true, status: response.status, json };
}

/**
 * 텔레그램 발송. 429(Too Many Requests)는 retry_after 만큼 기다렸다가 1회 재시도한다.
 * (접수 응답이 rate limit 때문에 유실되면 이번 버그가 그대로 재발한다.)
 * retry_after 가 너무 길면(>maxRetryWaitMs) 재시도하지 않고 실패로 반환한다 — 수신 루프를 붙잡지 않는다.
 */
export async function sendTelegramMessage(token, chatId, text, { threadId = null, timeoutMs = 20_000, maxRetryWaitMs = 6_000 } = {}) {
  const body = { chat_id: chatId, text: String(text).slice(0, 4000), disable_web_page_preview: true };
  if (threadId) body.message_thread_id = Number(threadId);
  let result = await botApi(token, 'sendMessage', body, { timeoutMs });
  if (!result.ok && /thread|topic/iu.test(String(result.json?.description ?? ''))) {
    delete body.message_thread_id;
    result = await botApi(token, 'sendMessage', body, { timeoutMs });
  }
  if (!result.ok && Number(result.status) === 429) {
    const retryAfterSec = Number(result.json?.parameters?.retry_after ?? /retry after (\d+)/iu.exec(String(result.json?.description ?? ''))?.[1] ?? 0);
    const waitMs = Math.max(0, Math.min(Number(retryAfterSec) * 1000, maxRetryWaitMs));
    if (waitMs > 0) {
      await new Promise((done) => setTimeout(done, waitMs));
      const retried = await botApi(token, 'sendMessage', body, { timeoutMs });
      return { ok: retried.ok, status: retried.status, description: String(retried.json?.description ?? '').slice(0, 160), retriedAfterMs: waitMs };
    }
  }
  return { ok: result.ok, status: result.status, description: String(result.json?.description ?? '').slice(0, 160) };
}

/** getUpdates offset 영속화(재시작 시 같은 명령을 두 번 실행하지 않는다). */
function offsetFile(stateRoot, name) {
  ensureControlDir(stateRoot);
  return controlPath(stateRoot, `${name}-offset.json`);
}
export function readOffset(stateRoot, name) {
  const doc = readJson(offsetFile(stateRoot, name));
  return Number(doc?.offset ?? 0) || 0;
}
export function writeOffset(stateRoot, name, offset) {
  const path = offsetFile(stateRoot, name);
  writeJsonAtomic(path, { offset: Number(offset) || 0, updatedAtIso: new Date().toISOString() });
  try { chmodSync(path, 0o600); } catch { /* ignore */ }
}

/** 중복 폴러 방지(같은 봇을 두 프로세스가 long-poll 하면 409 Conflict). */
export function acquirePollerLock(stateRoot, name) {
  ensureControlDir(stateRoot);
  const path = controlPath(stateRoot, `${name}-poller.lock`);
  const existing = readJson(path);
  if (existing?.pid) {
    let alive = false;
    try { process.kill(Number(existing.pid), 0); alive = true; } catch (error) { alive = error?.code === 'EPERM'; }
    if (alive && Number(existing.pid) !== process.pid) return { acquired: false, reason: 'POLLER_ALREADY_RUNNING', holder: existing.pid };
    try { unlinkSync(path); } catch { /* stale */ }
  }
  try {
    writeFileSync(path, `${JSON.stringify({ pid: process.pid, atIso: new Date().toISOString() })}\n`, { mode: 0o600, flag: 'wx' });
  } catch { return { acquired: false, reason: 'POLLER_LOCK_RACE' }; }
  return { acquired: true, path };
}

export function releasePollerLock(path) {
  if (!path) return;
  try { unlinkSync(path); } catch { /* ignore */ }
}

/** 텔레그램 update → {messageId, chatId, userId, text} 정규화(명령 텍스트만). */
export function normalizeUpdate(update) {
  const message = update?.message ?? update?.edited_message ?? null;
  if (!message) return null;
  const text = typeof message.text === 'string' ? message.text : '';
  if (!text.trim()) return null;
  return {
    updateId: Number(update?.update_id ?? 0),
    messageId: message.message_id ?? null,
    chatId: String(message.chat?.id ?? ''),
    chatType: String(message.chat?.type ?? ''),
    userId: String(message.from?.id ?? ''),
    text,
  };
}
