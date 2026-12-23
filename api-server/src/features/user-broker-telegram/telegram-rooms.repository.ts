import { getSupabase, hasSupabaseServerKey } from '../../lib/supabase';
import { decryptTradingCredentials, encryptTradingCredentials } from '../../services/trade-credential-vault.service';
import { sendTelegramAlertWithReceipt } from '../../services/telegram-notification.service';

/**
 * 사용자별 텔레그램 방(다중 연결).
 *
 * - 방마다 chat_id 를 저장하고, 사용자가 자기 봇을 쓰는 경우 bot token 을 암호화해 보관한다.
 * - 봇 토큰이 없는 방은 서버 공용 봇(TELEGRAM_BOT_TOKEN)으로 발송한다(그 봇이 방에 들어가 있어야 한다).
 * - 토큰 원문은 절대 화면으로 돌려주지 않는다. 저장 여부만 알려준다.
 */
export type TelegramRoom = {
  id: string;
  label: string;
  chatId: string;
  chatIdMasked: string;
  hasBotToken: boolean;
  enabled: boolean;
  lastVerifiedAt: string | null;
  createdAt: string;
};

type RoomRow = Record<string, unknown>;

function client() {
  if (!hasSupabaseServerKey()) throw new Error('TELEGRAM_ROOM_STORAGE_UNAVAILABLE');
  return getSupabase();
}

export function maskChatId(chatId: string) {
  const value = chatId.trim();
  if (!value) return '';
  if (value.length <= 4) return '*'.repeat(value.length);
  return `${value.slice(0, 3)}${'*'.repeat(Math.max(3, value.length - 6))}${value.slice(-3)}`;
}

function toRoom(row: RoomRow): TelegramRoom {
  const chatId = String(row.chat_id ?? '');
  return {
    id: String(row.id),
    label: String(row.label ?? ''),
    chatId,
    chatIdMasked: maskChatId(chatId),
    hasBotToken: Boolean(row.bot_token_cipher),
    enabled: row.enabled !== false,
    lastVerifiedAt: row.last_verified_at ? String(row.last_verified_at) : null,
    createdAt: String(row.created_at),
  };
}

export async function listTelegramRooms(memberId: string): Promise<TelegramRoom[]> {
  const { data, error } = await client()
    .from('telegram_rooms')
    .select('*')
    .eq('member_id', memberId)
    .order('created_at', { ascending: true });
  if (error) throw new Error('TELEGRAM_ROOM_STORAGE_UNAVAILABLE');
  return (data ?? []).map((row) => toRoom(row as RoomRow));
}

/** 저장된 방의 봇 토큰(없으면 null → 공용 봇으로 발송). */
export async function readTelegramRoomToken(memberId: string, roomId: string): Promise<string | null> {
  const { data, error } = await client()
    .from('telegram_rooms')
    .select('bot_token_cipher')
    .eq('member_id', memberId)
    .eq('id', roomId)
    .maybeSingle();
  if (error) throw new Error('TELEGRAM_ROOM_STORAGE_UNAVAILABLE');
  const cipher = data?.bot_token_cipher ? String(data.bot_token_cipher) : '';
  if (!cipher) return null;
  try {
    const decoded = decryptTradingCredentials(cipher) as { botToken?: string };
    return typeof decoded.botToken === 'string' && decoded.botToken.trim() ? decoded.botToken.trim() : null;
  } catch {
    return null;
  }
}

/** 실제 발송으로 chat_id·토큰을 검증한다(검증 없이 저장하지 않는다). */
export async function verifyTelegramRoom(chatId: string, botToken: string | null) {
  const result = await sendTelegramAlertWithReceipt({
    type: 'intelligence_report',
    details: '텔레그램 방 연결 확인 메시지입니다. 이 방으로 알림이 전송됩니다.',
    timestamp: new Date().toISOString(),
    destinationChatId: chatId,
    dedupeKey: `telegram-room-verify:${Date.now()}`,
    duplicateWindowMs: 0,
    cooldownMs: 0,
    linkPreview: false,
  }, botToken ? { botToken } : undefined);
  const failure = result as { ok: false; errorCode?: string; skipped?: string };
  return {
    ok: result.ok === true,
    errorCode: result.ok ? null : (failure.errorCode ?? failure.skipped ?? 'TELEGRAM_SEND_FAILED'),
  };
}

export async function insertTelegramRoom(input: {
  memberId: string; label: string; chatId: string; botToken: string | null;
}): Promise<TelegramRoom> {
  const now = new Date().toISOString();
  const { data, error } = await client().from('telegram_rooms').insert({
    member_id: input.memberId,
    label: input.label,
    chat_id: input.chatId,
    bot_token_cipher: input.botToken
      ? encryptTradingCredentials({ botToken: input.botToken })
      : null,
    enabled: true,
    last_verified_at: now,
    created_at: now,
    updated_at: now,
  }).select('*').maybeSingle();
  if (error) {
    if (String(error.code ?? '') === '23505') throw new Error('TELEGRAM_ROOM_ALREADY_EXISTS');
    throw new Error('TELEGRAM_ROOM_STORAGE_UNAVAILABLE');
  }
  if (!data) throw new Error('TELEGRAM_ROOM_STORAGE_UNAVAILABLE');
  return toRoom(data as RoomRow);
}

export async function deleteTelegramRoom(memberId: string, roomId: string): Promise<boolean> {
  const { data, error } = await client()
    .from('telegram_rooms')
    .delete()
    .eq('member_id', memberId)
    .eq('id', roomId)
    .select('id')
    .maybeSingle();
  if (error) throw new Error('TELEGRAM_ROOM_STORAGE_UNAVAILABLE');
  return Boolean(data?.id);
}

/** 알림 발송용 — 대표 chat_id 로 사용자와 방 목록을 찾는다. */
export async function listRoomsForChat(chatId: string): Promise<Array<{ chatId: string; botToken: string | null }>> {
  const { data: connection, error: connectionError } = await client()
    .from('telegram_connections')
    .select('user_id')
    .eq('telegram_chat_id', chatId)
    .maybeSingle();
  if (connectionError) return [];
  const userId = connection?.user_id ? String(connection.user_id) : '';
  if (!userId) return [];
  const { data: rooms, error } = await client()
    .from('telegram_rooms')
    .select('id, chat_id, bot_token_cipher, enabled')
    .eq('member_id', userId)
    .eq('enabled', true);
  if (error) return [];
  const targets: Array<{ chatId: string; botToken: string | null }> = [{ chatId, botToken: null }];
  for (const row of rooms ?? []) {
    const roomChatId = String((row as RoomRow).chat_id ?? '').trim();
    if (!roomChatId || roomChatId === chatId) continue;
    const cipher = (row as RoomRow).bot_token_cipher ? String((row as RoomRow).bot_token_cipher) : '';
    let botToken: string | null = null;
    if (cipher) {
      try {
        const decoded = decryptTradingCredentials(cipher) as { botToken?: string };
        botToken = typeof decoded.botToken === 'string' && decoded.botToken.trim() ? decoded.botToken.trim() : null;
      } catch {
        botToken = null;
      }
    }
    targets.push({ chatId: roomChatId, botToken });
  }
  return targets;
}
