/**
 * 코인선물 거미줄 매매 텔레그램 알림(모의 + 실거래).
 *
 * - 모의 진입(open/add)·청산(close)은 "모의매매 · 실주문 없음", 실거래 체결은 "실거래 체결"로 구분해 보낸다.
 * - 토큰/방 ID 는 환경변수에서 읽는다. 기본 방은 자동매매 방(t.me/c/4468062565, -1004468062565)이다.
 * - 전송 실패가 매매 루프를 멈추지 않는다(호출자가 로그만 남김).
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import type { WebGridTickEvent } from './futures-web-grid-runtime.service';

/** 대표 지정 자동매매 방: https://t.me/c/4468062565 (내부 슈퍼그룹 ID는 -100 접두사) — 실거래 알림 전용 */
export const WEB_GRID_TELEGRAM_CHAT_ID_FALLBACK = '-1004468062565';
/** 대표 지정 모의매매 방: https://t.me/c/4426070567 (내부 슈퍼그룹 ID는 -100 접두사) — 모의매매 알림 전용 */
export const WEB_GRID_PAPER_TELEGRAM_CHAT_ID_FALLBACK = '-1004426070567';

/** 실거래 알림 방 — 자동매매 방(TELEGRAM_AUTO_TRADING_CHAT_ID) 우선. */
export function resolveWebGridTelegramChatId(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.TELEGRAM_AUTO_TRADING_CHAT_ID?.trim()
    || env.TELEGRAM_FUTURES_WEB_GRID_CHAT_ID?.trim()
    || env.FUTURES_WEB_GRID_CHAT_ID?.trim()
    || WEB_GRID_TELEGRAM_CHAT_ID_FALLBACK;
  return raw || null;
}

/**
 * 모의매매 알림 방(대표 지시 2026-12-20) — 모의매매는 지정 방(t.me/c/4426070567)에만 보낸다.
 * 자동매매 방(TELEGRAM_AUTO_TRADING_CHAT_ID)으로는 절대 보내지 않는다.
 */
export function resolveWebGridPaperTelegramChatId(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.TELEGRAM_FUTURES_WEB_GRID_CHAT_ID?.trim()
    || env.TELEGRAM_WEB_GRID_PAPER_CHAT_ID?.trim()
    || WEB_GRID_PAPER_TELEGRAM_CHAT_ID_FALLBACK;
  return raw || null;
}

function kstStamp(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return new Date(ms + 9 * 60 * 60_000).toISOString().slice(0, 16).replace('T', ' ');
}

function fmtPrice(value: number): string {
  if (!Number.isFinite(value)) return '—';
  return value >= 100 ? value.toLocaleString('en-US', { maximumFractionDigits: 2 }) : value.toFixed(6);
}

export function formatWebGridPaperTradeMessage(event: WebGridTickEvent, atIso: string): string {
  const live = event.mode === 'live';
  const sideLabel = event.side === 'long' ? '롱' : '숏';
  const actionLabel = event.action === 'open' ? '진입' : event.action === 'add' ? `추가칸 진입(${event.slot}칸)` : '청산';
  const lines = [
    live
      ? `[거미줄 실거래] ${event.symbol} ${sideLabel} ${actionLabel}`
      : `[거미줄 모의매매] ${event.symbol} ${sideLabel} ${actionLabel}`,
    `${kstStamp(atIso)} KST · 가격 ${fmtPrice(event.price)} · ${event.leverage}배 · 수량 ${event.quantity} · 증거금 ${event.marginUsdt.toFixed(2)} USDT`,
  ];
  if (event.action === 'close' && event.pnlUsdt != null) {
    lines.push(`결과 ${event.pnlUsdt >= 0 ? '+' : ''}${event.pnlUsdt.toFixed(2)} USDT${event.reason ? ` (${event.reason})` : ''}`);
  } else if (event.reason) {
    lines.push(`근거 ${event.reason.slice(0, 120)}`);
  }
  lines.push(live ? '실거래 체결 · 자동매매' : '모의매매 · 실주문 없음 · 주문 지시 아님');
  return lines.join('\n');
}

/** 일시 네트워크 오류(fetch failed, 5xx, 429) 재시도 간격 — 총 3회 시도. */
export const WEB_GRID_TELEGRAM_RETRY_DELAYS_MS = Object.freeze([500, 1500]);

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function sendWebGridPaperTradeTelegram(
  events: readonly WebGridTickEvent[],
  input: { atIso?: string; env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; retryDelaysMs?: readonly number[] } = {},
): Promise<{ ok: boolean; sent: number; skipped: 'NO_EVENTS' | 'TOKEN_MISSING' | 'CHAT_ID_MISSING' | null; failed: number; error: string | null; undelivered: WebGridTickEvent[] }> {
  const env = input.env ?? process.env;
  // 모의·실거래 체결 모두 보낸다(실거래는 '실거래' 라벨로 구분).
  const targetEvents = events.filter((event) => event.mode === 'paper' || event.mode === 'live');
  if (targetEvents.length === 0) return { ok: true, sent: 0, skipped: 'NO_EVENTS', failed: 0, error: null, undelivered: [] };
  const token = env.TELEGRAM_BOT_TOKEN?.trim() ?? '';
  if (!token) return { ok: false, sent: 0, skipped: 'TOKEN_MISSING', failed: targetEvents.length, error: 'TELEGRAM_BOT_TOKEN_MISSING', undelivered: [...targetEvents] };
  // 모의매매는 모의매매 방, 실거래는 자동매매 방으로 분리 전송한다.
  const liveChatId = resolveWebGridTelegramChatId(env);
  const paperChatId = resolveWebGridPaperTelegramChatId(env);
  if (!liveChatId && !paperChatId) return { ok: false, sent: 0, skipped: 'CHAT_ID_MISSING', failed: targetEvents.length, error: 'WEB_GRID_CHAT_ID_MISSING', undelivered: [...targetEvents] };
  const doFetch = input.fetchImpl ?? fetch;
  const retryDelays = input.retryDelaysMs ?? WEB_GRID_TELEGRAM_RETRY_DELAYS_MS;
  const atIso = input.atIso ?? new Date().toISOString();
  let sent = 0;
  let failed = 0;
  let lastError: string | null = null;
  const undelivered: WebGridTickEvent[] = [];
  for (const event of targetEvents) {
    const chatId = event.mode === 'live' ? liveChatId : paperChatId;
    if (!chatId) {
      failed += 1;
      lastError = 'WEB_GRID_CHAT_ID_MISSING';
      undelivered.push(event);
      continue;
    }
    const text = formatWebGridPaperTradeMessage(event, atIso);
    let delivered = false;
    // 텔레그램 일시 오류('fetch failed', 5xx, 429)로 체결 알림이 유실되지 않도록 짧게 재시도한다.
    for (let attempt = 0; attempt <= retryDelays.length && !delivered; attempt += 1) {
      let retryable = false;
      try {
        const response = await doFetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
          // 응답이 멈춰도 재시도가 진행되도록 10초 상한을 둔다.
          signal: AbortSignal.timeout(10_000),
        });
        const payload = await response.json().catch(() => null) as { ok?: boolean; description?: string } | null;
        if (response.ok && payload?.ok) {
          sent += 1;
          delivered = true;
          break;
        }
        lastError = payload?.description ?? `HTTP_${response.status}`;
        retryable = response.status >= 500 || response.status === 429 || response.status === 408;
      } catch (error) {
        lastError = error instanceof Error ? error.message.slice(0, 160) : 'NETWORK_ERROR';
        retryable = true;
      }
      if (!retryable) break;
      const delay = retryDelays[attempt];
      if (attempt < retryDelays.length && delay != null && delay >= 0) await sleepMs(delay);
    }
    if (!delivered) {
      failed += 1;
      undelivered.push(event);
    }
  }
  return { ok: failed === 0, sent, skipped: null, failed, error: lastError, undelivered };
}

/** 전송 실패 알림 보관 큐 — 텔레그램 일시 장애로 체결 알림이 유실되지 않게 다음 틱에 다시 보낸다. */
export const WEB_GRID_TELEGRAM_PENDING_FILE = 'telegram_pending.json';
export const WEB_GRID_TELEGRAM_PENDING_MAX = 50;

export interface WebGridTelegramPendingEntry {
  event: WebGridTickEvent;
  atIso: string;
  attempts: number;
  firstFailedAt: string;
}

export function webGridTelegramPendingPath(env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.FUTURES_WEB_GRID_DIR?.trim() || '/opt/stock-app/data/futures-web-grid';
  return `${dir}/${WEB_GRID_TELEGRAM_PENDING_FILE}`;
}

export function readWebGridTelegramPending(path: string): WebGridTelegramPendingEntry[] {
  try {
    if (!existsSync(path)) return [];
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((row) => row && typeof row === 'object' && row.event && (row.event.mode === 'paper' || row.event.mode === 'live'))
      .map((row) => ({
        event: row.event as WebGridTickEvent,
        atIso: typeof row.atIso === 'string' ? row.atIso : new Date().toISOString(),
        attempts: Number.isFinite(Number(row.attempts)) ? Number(row.attempts) : 0,
        firstFailedAt: typeof row.firstFailedAt === 'string' ? row.firstFailedAt : new Date().toISOString(),
      }));
  } catch {
    return [];
  }
}

export function writeWebGridTelegramPending(path: string, entries: readonly WebGridTelegramPendingEntry[]): boolean {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp.${process.pid}`;
    writeFileSync(tmp, JSON.stringify(entries.slice(-WEB_GRID_TELEGRAM_PENDING_MAX)));
    renameSync(tmp, path);
    return true;
  } catch {
    return false;
  }
}

/**
 * 새 체결 알림과 이전에 실패해 보관한 알림을 함께 보낸다. 실패한 항목은 큐에 남아
 * 다음 틱에 원래 발생 시각(atIso) 그대로 재전송된다.
 */
export async function notifyWebGridTradesWithBacklog(
  events: readonly WebGridTickEvent[],
  input: { atIso?: string; env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; retryDelaysMs?: readonly number[]; pendingPath?: string } = {},
): Promise<{ ok: boolean; sent: number; failed: number; pending: number; flushedFromBacklog: number; error: string | null }> {
  const env = input.env ?? process.env;
  const path = input.pendingPath ?? webGridTelegramPendingPath(env);
  const backlog = readWebGridTelegramPending(path);
  const nowIso = input.atIso ?? new Date().toISOString();
  const fresh: WebGridTelegramPendingEntry[] = events
    .filter((event) => event.mode === 'paper' || event.mode === 'live')
    .map((event) => ({ event, atIso: nowIso, attempts: 0, firstFailedAt: nowIso }));
  if (backlog.length === 0 && fresh.length === 0) {
    return { ok: true, sent: 0, failed: 0, pending: 0, flushedFromBacklog: 0, error: null };
  }
  const total = [...backlog, ...fresh].slice(-WEB_GRID_TELEGRAM_PENDING_MAX);
  const backlogEvents = new Set(backlog.map((entry) => entry.event));
  const stillPending: WebGridTelegramPendingEntry[] = [];
  let sent = 0;
  let flushedFromBacklog = 0;
  let firstError: string | null = null;
  for (const entry of total) {
    const result = await sendWebGridPaperTradeTelegram([entry.event], {
      atIso: entry.atIso, env, fetchImpl: input.fetchImpl, retryDelaysMs: input.retryDelaysMs,
    });
    if (result.ok && result.sent > 0) {
      sent += 1;
      if (backlogEvents.has(entry.event)) flushedFromBacklog += 1;
    } else {
      if (!firstError) firstError = result.error ?? 'SEND_FAILED';
      stillPending.push({ ...entry, attempts: entry.attempts + 1 });
    }
  }
  writeWebGridTelegramPending(path, stillPending);
  return {
    ok: stillPending.length === 0, sent, failed: stillPending.length, pending: stillPending.length,
    flushedFromBacklog, error: firstError,
  };
}
