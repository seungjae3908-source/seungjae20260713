/**
 * 코인선물 거미줄 모의매매 텔레그램 알림.
 *
 * - 모의 진입(open/add)·청산(close) 결과만 보낸다. 실주문 결과도 사람이 구분할 수 있게 같게 적는다.
 * - 첫 줄에 "모의매매 · 실주문 없음"을 둔다(실거래 주문으로 오해 금지).
 * - 토큰/방 ID 는 환경변수에서 읽는다. 방 ID 미설정 시 대표 지정 방(t.me/c/4426070567)을 쓴다.
 * - 전송 실패가 매매 루프를 멈추지 않는다(호출자가 로그만 남김).
 */
import type { WebGridTickEvent } from './futures-web-grid-runtime.service';

/** 대표 지정 방: https://t.me/c/4426070567 (내부 슈퍼그룹 ID는 -100 접두사) */
export const WEB_GRID_TELEGRAM_CHAT_ID_FALLBACK = '-1004426070567';

export function resolveWebGridTelegramChatId(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.TELEGRAM_FUTURES_WEB_GRID_CHAT_ID?.trim()
    || env.FUTURES_WEB_GRID_CHAT_ID?.trim()
    || WEB_GRID_TELEGRAM_CHAT_ID_FALLBACK;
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
  const sideLabel = event.side === 'long' ? '롱' : '숏';
  const actionLabel = event.action === 'open' ? '진입' : event.action === 'add' ? `추가칸 진입(${event.slot}칸)` : '청산';
  const lines = [
    `[거미줄 모의매매] ${event.symbol} ${sideLabel} ${actionLabel}`,
    `${kstStamp(atIso)} KST · 가격 ${fmtPrice(event.price)} · ${event.leverage}배 · 수량 ${event.quantity} · 증거금 ${event.marginUsdt.toFixed(2)} USDT`,
  ];
  if (event.action === 'close' && event.pnlUsdt != null) {
    lines.push(`결과 ${event.pnlUsdt >= 0 ? '+' : ''}${event.pnlUsdt.toFixed(2)} USDT${event.reason ? ` (${event.reason})` : ''}`);
  } else if (event.reason) {
    lines.push(`근거 ${event.reason.slice(0, 120)}`);
  }
  lines.push('모의매매 · 실주문 없음 · 주문 지시 아님');
  return lines.join('\n');
}

export async function sendWebGridPaperTradeTelegram(
  events: readonly WebGridTickEvent[],
  input: { atIso?: string; env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch } = {},
): Promise<{ ok: boolean; sent: number; skipped: 'NO_EVENTS' | 'TOKEN_MISSING' | 'CHAT_ID_MISSING' | null; failed: number; error: string | null }> {
  const env = input.env ?? process.env;
  const paperEvents = events.filter((event) => event.mode === 'paper');
  if (paperEvents.length === 0) return { ok: true, sent: 0, skipped: 'NO_EVENTS', failed: 0, error: null };
  const token = env.TELEGRAM_BOT_TOKEN?.trim() ?? '';
  if (!token) return { ok: false, sent: 0, skipped: 'TOKEN_MISSING', failed: paperEvents.length, error: 'TELEGRAM_BOT_TOKEN_MISSING' };
  const chatId = resolveWebGridTelegramChatId(env);
  if (!chatId) return { ok: false, sent: 0, skipped: 'CHAT_ID_MISSING', failed: paperEvents.length, error: 'WEB_GRID_CHAT_ID_MISSING' };
  const doFetch = input.fetchImpl ?? fetch;
  const atIso = input.atIso ?? new Date().toISOString();
  let sent = 0;
  let failed = 0;
  let lastError: string | null = null;
  for (const event of paperEvents) {
    const text = formatWebGridPaperTradeMessage(event, atIso);
    try {
      const response = await doFetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
      });
      const payload = await response.json().catch(() => null) as { ok?: boolean; description?: string } | null;
      if (response.ok && payload?.ok) {
        sent += 1;
      } else {
        failed += 1;
        lastError = payload?.description ?? `HTTP_${response.status}`;
      }
    } catch (error) {
      failed += 1;
      lastError = error instanceof Error ? error.message.slice(0, 160) : 'NETWORK_ERROR';
    }
  }
  return { ok: failed === 0, sent, skipped: null, failed, error: lastError };
}
