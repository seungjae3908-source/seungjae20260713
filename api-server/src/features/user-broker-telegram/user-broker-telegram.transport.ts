import type { TelegramTransport, TelegramTransportResult } from './user-broker-telegram.types';
import { listRoomsForChat } from './telegram-rooms.repository';
import { normalizeTelegramReadableText } from '../../services/telegram-readable-format.service';

const TELEGRAM_API_BASE_URL = 'https://api.telegram.org';
const REQUEST_TIMEOUT_MS = 5_000;

export class HttpUserTelegramTransport implements TelegramTransport {
  constructor(private readonly botToken: string) {
    if (!botToken.trim()) throw new Error('TELEGRAM_BOT_TOKEN_NOT_CONFIGURED');
  }

  async send(chatId: string, text: string): Promise<TelegramTransportResult> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(`${TELEGRAM_API_BASE_URL}/bot${encodeURIComponent(this.botToken)}/sendMessage`, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: normalizeTelegramReadableText(text),
          disable_web_page_preview: true,
          protect_content: true,
        }),
        signal: controller.signal,
      });
      // A 5xx/transport failure can occur after Telegram accepted POST.
      // Retrying an unknown result can produce an unintended second message.
      if (!response.ok) return { ok: false, errorCode: response.status >= 500
        ? 'TELEGRAM_SEND_OUTCOME_UNCONFIRMED' : `TELEGRAM_HTTP_${response.status}` };
      const payload = await response.json() as {
        ok?: unknown; result?: { message_id?: unknown };
      };
      const id = payload?.result?.message_id;
      return payload?.ok === true && typeof id === 'number'
        && Number.isSafeInteger(id) && id > 0
        ? { ok: true }
        : { ok: false, errorCode: payload?.ok === true
          ? 'TELEGRAM_SEND_OUTCOME_UNCONFIRMED' : 'TELEGRAM_API_REJECTED' };
    } catch {
      return { ok: false, errorCode: 'TELEGRAM_SEND_OUTCOME_UNCONFIRMED' };
    } finally {
      clearTimeout(timeout);
    }
  }
}


/**
 * 다중 방 발송 — 대표 chat_id 로 발송할 때 사용자가 추가한 방에도 함께 보낸다.
 * 방마다 봇 토큰이 저장되어 있으면 그 봇으로, 없으면 공용 봇으로 보낸다.
 * 대표 발송 결과를 그대로 반환하고, 추가 방 실패는 알림 흐름을 막지 않는다.
 */
export class RoomFanoutTelegramTransport implements TelegramTransport {
  constructor(
    private readonly sharedToken: string,
    private readonly primary?: TelegramTransport,
  ) {}

  async send(chatId: string, text: string): Promise<TelegramTransportResult> {
    const primary = this.primary ?? new HttpUserTelegramTransport(this.sharedToken);
    const result = await primary.send(chatId, text);
    let targets: Array<{ chatId: string; botToken: string | null }> = [];
    try {
      targets = await listRoomsForChat(chatId);
    } catch {
      targets = [];
    }
    for (const target of targets) {
      if (target.chatId === chatId) continue;
      try {
        const transport = target.botToken
          ? new HttpUserTelegramTransport(target.botToken)
          : primary;
        await transport.send(target.chatId, text);
      } catch {
        // 추가 방 실패는 대표 발송 결과를 바꾸지 않는다.
      }
    }
    return result;
  }
}
