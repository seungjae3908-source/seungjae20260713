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

/** DeepSeek(개발) 작업 채팅의 기본값 — Goose Gateway 가 실제로 대화하는 사용자 채팅. */
export const DEFAULT_WORK_CHAT_ID = '6174128992';

/** 자동매매방 — 개발 메시지가 절대 도달하면 안 되는 채팅(운영에서 실제로 쓰는 값). */
export const FORBIDDEN_WORK_CHAT_ID = '-1004468062565';

/**
 * 요구 4: 모든 개발 작업 보고/제어 응답의 목적지를 하나로 고정한다.
 *
 * 실제 사고: 그룹 채팅(-1001234567890)에서 보낸 명령의 응답이 그룹으로 되돌아갔고,
 * 자동매매방 chat id 도 "요청한 chat id" 라는 이유로 목적지가 될 수 있었다.
 * 이제 허용 목적지는 DeepSeek 전용 채팅 하나뿐이다. 그 외 값(그룹/자동매매방/미허용 id)은
 * 전부 전용 채팅으로 강제하고, 강제 사실을 로그·응답 메타로 남긴다.
 */
export function resolveWorkTarget(requestedChatId = null, { workChatId = DEFAULT_WORK_CHAT_ID, autoTradingChatId = null, forbiddenChatIds = [] } = {}) {
  const forbidden = new Set(
    [FORBIDDEN_WORK_CHAT_ID, autoTradingChatId, ...forbiddenChatIds]
      .map((value) => String(value ?? '').trim())
      .filter(Boolean),
  );
  const requested = String(requestedChatId ?? '').trim();
  const preferred = String(workChatId ?? '').trim();
  // 전용 채팅 자체가 금지 목록에 들어 있으면 기본 전용 채팅으로 되돌린다(설정 오염 방어).
  const work = preferred && !forbidden.has(preferred) ? preferred : DEFAULT_WORK_CHAT_ID;
  if (!requested) return { chatId: work, forced: false, reason: 'DEFAULT_WORK_CHAT' };
  if (requested === work) return { chatId: work, forced: false, reason: 'WORK_CHAT' };
  const reason = forbidden.has(requested)
    ? (requested === String(autoTradingChatId ?? '').trim() ? 'AUTO_TRADING_ROOM_FORCED' : 'FORBIDDEN_CHAT_FORCED')
    : 'NOT_ALLOWED_CHAT_FORCED';
  return { chatId: work, forced: true, reason, requestedChatId: requested };
}

/**
 * 작업 보고 전용 라우팅.
 *
 * 사고 원인: `loadAppBotConfig().chatId` 는 api-server/.env 의 TELEGRAM_CHAT_ID 를 그대로 쓴다.
 * 운영에서는 그 값이 TELEGRAM_AUTO_TRADING_CHAT_ID 와 **같은 자동매매방**이다. 그래서
 * 시작/진행/완료/오류 보고와 /status·/stop·/resume 응답이 전부 자동매매방으로 갔다.
 *
 * 원칙:
 *   1) 작업 보고는 DeepSeek 전용 봇(Goose 봇) 토큰으로 보낸다.
 *   2) 목적지는 사용자와의 전용 채팅이며, 자동매매방 chat id 와 절대 같을 수 없다.
 *   3) 자동매매방(시세·매매 신호)은 기존 api-server 경로가 그대로 담당한다 — 여기서 건드리지 않는다.
 */
export function loadWorkReportConfig(repoRoot, { env = process.env } = {}) {
  const goose = loadGooseBotConfig();
  const app = loadAppBotConfig(repoRoot);
  const autoRoom = String(env.TELEGRAM_AUTO_TRADING_CHAT_ID ?? app.chatId ?? '').trim();
  const explicit = String(env.DEEPSEEK_WORK_CHAT_ID ?? env.GOOSE_WORK_CHAT_ID ?? '').trim();
  const requested = explicit || DEFAULT_WORK_CHAT_ID;
  const redirect = autoRoom && requested === autoRoom;
  const chatId = redirect ? DEFAULT_WORK_CHAT_ID : requested;
  return {
    token: goose.token,
    chatId,
    bot: 'goose',
    source: explicit ? 'env:DEEPSEEK_WORK_CHAT_ID' : `default:${DEFAULT_WORK_CHAT_ID}`,
    autoTradingChatId: autoRoom || null,
    redirectedFromAutoTradingRoom: redirect === true,
  };
}

/** 작업 보고 채널로만 발송한다(자동매매방·그룹·미허용 id 로는 절대 보내지 않는다). */
export async function sendWorkReport(repoRoot, text, { env = process.env, timeoutMs = 20_000, chatId = null } = {}) {
  const cfg = loadWorkReportConfig(repoRoot, { env });
  const routing = resolveWorkTarget(chatId, { workChatId: cfg.chatId, autoTradingChatId: cfg.autoTradingChatId });
  const target = routing.chatId;
  if (!cfg.token) return { ok: false, status: 0, description: 'WORK_BOT_TOKEN_MISSING', chatId: target, routing };
  const sent = await sendTelegramMessage(cfg.token, target, text, { timeoutMs });
  return { ...sent, chatId: target, bot: cfg.bot, routing, redirectedFromAutoTradingRoom: cfg.redirectedFromAutoTradingRoom || routing.forced === true };
}

/**
 * "입력 중…" 표시(sendChatAction). 메시지를 남기지 않고 방 이름 아래 상태만 바꾼다.
 * 미러 데몬이 **서버(쉘) 작업 중**을 알리기 위해 쓴다(사용자 요구: 어느 채널에서 하든 하나의 상태).
 */
export async function sendWorkChatAction(repoRoot, action = 'typing', { env = process.env, chatId = null, timeoutMs = 8_000 } = {}) {
  const cfg = loadWorkReportConfig(repoRoot, { env });
  const routing = resolveWorkTarget(chatId, { workChatId: cfg.chatId, autoTradingChatId: cfg.autoTradingChatId });
  if (!cfg.token) return { ok: false, status: 0, description: 'WORK_BOT_TOKEN_MISSING', chatId: routing.chatId };
  const result = await botApi(cfg.token, 'sendChatAction', { chat_id: routing.chatId, action: String(action || 'typing') }, { timeoutMs });
  return { ok: result.ok, status: result.status, description: String(result.json?.description ?? '').slice(0, 120), chatId: routing.chatId };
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
