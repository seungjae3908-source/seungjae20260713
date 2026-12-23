/**
 * 계정 찾기 · 비밀번호 재설정 (로그아웃 상태에서 쓰는 공개 경로).
 *
 * - 계정 찾기: 아이디(로그인명)가 등록돼 있는지 '존재 여부'만 알려준다. 그 밖의 정보는 주지 않는다.
 * - 비밀번호 재설정: 6자리 코드를 만들어 그 회원의 텔레그램 방으로 보내고, 코드가 맞을 때만 비밀번호를 바꾼다.
 *   코드는 해시로만 저장하고 10분 뒤 만료된다. 텔레그램 방이 없으면 발송할 수 없으므로 그 사실을 그대로 알린다.
 */
import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { Router, type IRouter } from 'express';
import { getSupabase, hasSupabaseServerKey } from '../lib/supabase';
import { listTelegramRooms } from '../features/user-broker-telegram/telegram-rooms.repository';
import { sendTelegramAlertWithReceipt } from '../services/telegram-notification.service';

const CODE_TTL_MS = 10 * 60 * 1000;
const RESET_EMAIL_DOMAIN = 'accounts.seungjae-stock.com';

function loginEmail(login: string) {
  const normalized = login.normalize('NFKC').trim().toLowerCase();
  if (!normalized) return null;
  const local = createHash('sha256').update(`seungjae-stock-account:${normalized}`).digest('hex').slice(0, 40);
  return `${local}@${RESET_EMAIL_DOMAIN}`;
}

function codeHash(memberId: string, code: string) {
  return createHash('sha256').update(`${memberId}:${code}`).digest('hex');
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** 회원이 가입할 때 적어 둔 '실제 수신 이메일'. 없으면 null(합성 로그인 이메일은 수신 불가). */
function recoveryEmailOf(user: { email?: string | null; user_metadata?: Record<string, unknown> | null }): string | null {
  const meta = user.user_metadata ?? {};
  for (const key of ['recovery_email', 'email', 'contact_email']) {
    const raw = typeof meta[key] === 'string' ? String(meta[key]).trim().toLowerCase() : '';
    if (raw && EMAIL_PATTERN.test(raw) && !raw.endsWith(`@${RESET_EMAIL_DOMAIN}`)) return raw;
  }
  const loginMail = String(user.email ?? '').trim().toLowerCase();
  if (loginMail && EMAIL_PATTERN.test(loginMail) && !loginMail.endsWith(`@${RESET_EMAIL_DOMAIN}`)) return loginMail;
  return null;
}

type MemberLookup = { id: string; recoveryEmail: string | null };

async function findMemberByEmail(email: string): Promise<MemberLookup | null> {
  if (!hasSupabaseServerKey()) return null;
  const client = getSupabase();
  // 관리자 API 로 한 쪽씩 넘겨 찾는다(회원 수가 많지 않은 단일 앱).
  for (let page = 1; page <= 20; page += 1) {
    const { data, error } = await client.auth.admin.listUsers({ page, perPage: 200 });
    if (error) return null;
    const users = data?.users ?? [];
    const hit = users.find((user) => (user.email ?? '').toLowerCase() === email);
    if (hit?.id) return { id: hit.id, recoveryEmail: recoveryEmailOf(hit) };
    if (users.length < 200) return null;
  }
  return null;
}

/** Resend API 로 6자리 인증번호 메일을 보낸다. 성공하면 true. */
async function sendResetCodeEmail(to: string, code: string): Promise<{ ok: boolean; error?: string }> {
  // 비밀키는 환경변수로만 주입한다(저장소 하드코딩 금지).
  const apiKey = String(process.env.RESEND_API_KEY ?? '').trim();
  if (!apiKey) return { ok: false, error: 'EMAIL_NOT_CONFIGURED' };
  const from = String(process.env.RESEND_FROM_EMAIL ?? '').trim() || 'Trading AI <onboarding@resend.dev>';
  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        from,
        to: [to],
        subject: `[Trading AI] 비밀번호 재설정 인증번호 ${code}`,
        text: `Trading AI 비밀번호 재설정 인증번호입니다.\n\n인증번호: ${code}\n\n10분 안에 앱에 입력해 주세요. 본인이 요청하지 않았다면 이 메일을 무시하세요.`,
      }),
    });
    if (response.ok) return { ok: true };
    const payload = await response.json().catch(() => ({})) as { message?: string; name?: string };
    return { ok: false, error: payload.message ?? payload.name ?? `HTTP_${response.status}` };
  } catch (cause) {
    return { ok: false, error: cause instanceof Error ? cause.message : 'FETCH_FAILED' };
  }
}

const accountRecoveryRouter: IRouter = Router();
{
  const router = accountRecoveryRouter;

  router.post('/find', async (req, res) => {
    const login = String((req.body as { login?: unknown })?.login ?? '');
    const email = loginEmail(login);
    if (!email) {
      res.status(400).json({ ok: false, error: 'LOGIN_REQUIRED' });
      return;
    }
    try {
      const member = await findMemberByEmail(email);
      res.json({ ok: true, exists: Boolean(member) });
    } catch {
      res.status(503).json({ ok: false, error: 'ACCOUNT_LOOKUP_UNAVAILABLE' });
    }
  });

  router.post('/password-reset/request', async (req, res) => {
    const login = String((req.body as { login?: unknown })?.login ?? '');
    const email = loginEmail(login);
    if (!email) {
      res.status(400).json({ ok: false, error: 'LOGIN_REQUIRED' });
      return;
    }
    try {
      const member = await findMemberByEmail(email);
      if (!member) {
        // 계정이 없어도 같은 응답을 준다(가입 여부 노출 방지).
        res.json({ ok: true, sent: false, channels: 0 });
        return;
      }
      const memberId = member.id;
      const rooms = await listTelegramRooms(memberId);
      const fallbackChatId = String(process.env.TELEGRAM_CHAT_ID ?? '').trim();
      // 방을 아직 등록하지 않은 회원도 재설정할 수 있어야 하므로, 등록된 방이 없으면 대표(운영) 텔레그램으로 보낸다.
      const targets = rooms.length
        ? rooms.slice(0, 5).map((room) => ({ id: room.id as string, chatId: room.chatId }))
        : fallbackChatId
          ? [{ id: 'fallback', chatId: fallbackChatId }]
          : [];
      const emailTarget = member.recoveryEmail;
      if (!emailTarget && !targets.length) {
        res.status(409).json({ ok: false, error: 'RESET_CHANNEL_UNAVAILABLE' });
        return;
      }
      const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
      const now = new Date();
      const { error } = await getSupabase().from('password_reset_codes').insert({
        member_id: memberId,
        code_hash: codeHash(memberId, code),
        expires_at: new Date(now.getTime() + CODE_TTL_MS).toISOString(),
        created_at: now.toISOString(),
      });
      if (error) {
        res.status(503).json({ ok: false, error: 'PASSWORD_RESET_STORAGE_UNAVAILABLE' });
        return;
      }
      // 1순위: 회원이 등록한 실제 이메일로 Resend 발송. 2순위: 기존 텔레그램 방.
      if (emailTarget) {
        const mail = await sendResetCodeEmail(emailTarget, code);
        if (mail.ok) {
          res.json({ ok: true, sent: true, channels: 1, channel: 'email' });
          return;
        }
        console.warn('[account-recovery] resend email failed', { reason: mail.error });
      }
      let sent = 0;
      for (const room of targets) {
        const result = await sendTelegramAlertWithReceipt({
          type: 'intelligence_report',
          details: `비밀번호 재설정 인증번호: ${code}\n10분 안에 앱에 입력해 주세요. 본인이 요청하지 않았다면 무시하세요.`,
          timestamp: now.toISOString(),
          destinationChatId: room.chatId,
          dedupeKey: `password-reset:${memberId}:${now.getTime()}:${room.id}`,
          duplicateWindowMs: 0,
          cooldownMs: 0,
          linkPreview: false,
        }).catch(() => ({ ok: false as const }));
        if (result.ok === true) sent += 1;
      }
      if (sent === 0 && emailTarget) {
        res.status(502).json({ ok: false, error: 'RESET_EMAIL_SEND_FAILED' });
        return;
      }
      res.json({ ok: true, sent: sent > 0, channels: sent, channel: sent > 0 ? 'telegram' : null });
    } catch {
      res.status(503).json({ ok: false, error: 'PASSWORD_RESET_UNAVAILABLE' });
    }
  });

  router.post('/password-reset/confirm', async (req, res) => {
    const body = (req.body ?? {}) as { login?: unknown; code?: unknown; newPassword?: unknown };
    const email = loginEmail(String(body.login ?? ''));
    const code = String(body.code ?? '').trim();
    const newPassword = String(body.newPassword ?? '');
    if (!email || !/^\d{6}$/.test(code)) {
      res.status(400).json({ ok: false, error: 'RESET_INPUT_INVALID' });
      return;
    }
    if (newPassword.length < 8) {
      res.status(400).json({ ok: false, error: 'PASSWORD_TOO_SHORT' });
      return;
    }
    try {
      const member = await findMemberByEmail(email);
      if (!member) {
        res.status(400).json({ ok: false, error: 'RESET_CODE_INVALID' });
        return;
      }
      const memberId = member.id;
      const now = new Date();
      const { data: rows, error: readError } = await getSupabase()
        .from('password_reset_codes')
        .select('id, code_hash, expires_at, used_at')
        .eq('member_id', memberId)
        .is('used_at', null)
        .order('created_at', { ascending: false })
        .limit(1);
      if (readError) {
        res.status(503).json({ ok: false, error: 'PASSWORD_RESET_STORAGE_UNAVAILABLE' });
        return;
      }
      const row = rows?.[0];
      if (!row) {
        res.status(400).json({ ok: false, error: 'RESET_CODE_INVALID' });
        return;
      }
      if (new Date(String(row.expires_at)).getTime() <= now.getTime()) {
        res.status(400).json({ ok: false, error: 'RESET_CODE_EXPIRED' });
        return;
      }
      const expected = Buffer.from(String(row.code_hash), 'utf8');
      const actual = Buffer.from(codeHash(memberId, code), 'utf8');
      const matches = expected.length === actual.length && timingSafeEqual(expected, actual);
      if (!matches) {
        res.status(400).json({ ok: false, error: 'RESET_CODE_INVALID' });
        return;
      }
      const { error: updateError } = await getSupabase().auth.admin.updateUserById(memberId, { password: newPassword });
      if (updateError) {
        res.status(503).json({ ok: false, error: 'PASSWORD_UPDATE_FAILED' });
        return;
      }
      await getSupabase().from('password_reset_codes')
        .update({ used_at: now.toISOString() })
        .eq('id', String(row.id));
      res.json({ ok: true });
    } catch {
      res.status(503).json({ ok: false, error: 'PASSWORD_RESET_UNAVAILABLE' });
    }
  });

}

export default accountRecoveryRouter;
