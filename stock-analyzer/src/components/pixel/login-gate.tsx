/**
 * 첫 화면 로그인 게이트 — 로그인하지 않았을 때 환경설정 대신 보여준다.
 *
 * - 아이디·비밀번호 입력 후 바로 로그인.
 * - 계정 찾기: 그 아이디로 계정이 있는지 '존재 여부'만 확인한다(그 밖의 정보는 주지 않는다).
 * - 비밀번호 찾기: 텔레그램 방으로 6자리 인증번호를 받아 새 비밀번호를 정한다.
 */
import { useState } from 'react';
import { PIXEL, PIXEL_MONO, PIXEL_SANS } from '@/lib/pixel-floor';
import { useAuth } from '@/lib/auth';
import { authorizedFetch } from '@/lib/auth-fetch';
import { PixelButton } from './ui';

type Mode = 'login' | 'find' | 'reset';

const ERROR_TEXT: Record<string, string> = {
  LOGIN_REQUIRED: '아이디를 입력해 주세요.',
  RESET_INPUT_INVALID: '아이디와 6자리 인증번호를 확인해 주세요.',
  RESET_CODE_INVALID: '인증번호가 맞지 않습니다.',
  RESET_CODE_EXPIRED: '인증번호가 만료되었습니다. 다시 받아 주세요.',
  PASSWORD_TOO_SHORT: '새 비밀번호는 8자 이상이어야 합니다.',
  TELEGRAM_ROOM_REQUIRED: '이 계정에 등록된 텔레그램 방이 없어 인증번호를 보낼 수 없습니다. 대표에게 문의해 주세요.',
  RESET_CHANNEL_UNAVAILABLE: '이 계정에 등록된 이메일이나 텔레그램이 없어 인증번호를 보낼 수 없습니다.',
  RESET_EMAIL_SEND_FAILED: '이메일 발송에 실패했습니다. 잠시 후 다시 시도해 주세요.',
  PASSWORD_RESET_STORAGE_UNAVAILABLE: '지금은 재설정을 처리할 수 없습니다. 잠시 후 다시 시도해 주세요.',
  PASSWORD_UPDATE_FAILED: '비밀번호를 바꾸지 못했습니다. 잠시 후 다시 시도해 주세요.',
  ACCOUNT_LOOKUP_UNAVAILABLE: '계정 확인이 지금은 불가능합니다. 잠시 후 다시 시도해 주세요.',
};

function errorText(code: string | undefined) {
  if (!code) return '요청을 처리하지 못했습니다.';
  return ERROR_TEXT[code] ?? code;
}

const inputStyle = {
  width: '100%',
  height: 38,
  padding: '0 10px',
  background: PIXEL.bg,
  color: PIXEL.text,
  border: `1px solid ${PIXEL.line}`,
  fontFamily: PIXEL_MONO,
  fontSize: 12.5,
  outline: 'none',
} as const;

export function LoginGate() {
  const auth = useAuth();
  const [mode, setMode] = useState<Mode>('login');
  const [login, setLogin] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  const submitLogin = async () => {
    setBusy(true);
    setNote(null);
    try {
      await auth.signIn(login.trim(), password);
      setPassword('');
    } catch (error) {
      setNote({ kind: 'error', text: error instanceof Error ? error.message : '로그인하지 못했습니다.' });
    } finally {
      setBusy(false);
    }
  };

  const submitFind = async () => {
    setBusy(true);
    setNote(null);
    try {
      const response = await authorizedFetch('/api/account/find', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ login: login.trim() }),
      });
      const payload = (await response.json().catch(() => ({}))) as { ok?: boolean; exists?: boolean; error?: string };
      if (!response.ok) {
        setNote({ kind: 'error', text: errorText(payload.error) });
        return;
      }
      setNote({
        kind: 'ok',
        text: payload.exists
          ? '이 아이디로 등록된 계정이 있습니다. 비밀번호를 잊었다면 비밀번호 찾기를 이용해 주세요.'
          : '이 아이디로 등록된 계정이 없습니다. 아이디 철자를 확인해 주세요.',
      });
    } catch {
      setNote({ kind: 'error', text: '계정 확인 요청이 실패했습니다.' });
    } finally {
      setBusy(false);
    }
  };

  const requestCode = async () => {
    setBusy(true);
    setNote(null);
    try {
      const response = await authorizedFetch('/api/account/password-reset/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ login: login.trim() }),
      });
      const payload = (await response.json().catch(() => ({}))) as { ok?: boolean; sent?: boolean; channels?: number; channel?: string; error?: string };
      if (!response.ok) {
        setNote({ kind: 'error', text: errorText(payload.error) });
        return;
      }
      setNote({
        kind: 'ok',
        text: payload.sent
          ? (payload.channel === 'email'
            ? '등록하신 이메일로 인증번호를 보냈습니다. 10분 안에 입력해 주세요.'
            : `등록된 텔레그램 방 ${payload.channels ?? 0}곳으로 인증번호를 보냈습니다. 10분 안에 입력해 주세요.`)
          : '인증번호를 보낼 수 있는 이메일이나 텔레그램이 없습니다.',
      });
    } catch {
      setNote({ kind: 'error', text: '인증번호 요청이 실패했습니다.' });
    } finally {
      setBusy(false);
    }
  };

  const confirmReset = async () => {
    setBusy(true);
    setNote(null);
    try {
      const response = await authorizedFetch('/api/account/password-reset/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ login: login.trim(), code: code.trim(), newPassword }),
      });
      const payload = (await response.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!response.ok || payload.ok !== true) {
        setNote({ kind: 'error', text: errorText(payload.error) });
        return;
      }
      setNote({ kind: 'ok', text: '비밀번호를 바꿨습니다. 새 비밀번호로 로그인해 주세요.' });
      setCode('');
      setNewPassword('');
      setMode('login');
    } catch {
      setNote({ kind: 'error', text: '비밀번호 변경 요청이 실패했습니다.' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      data-testid="login-gate"
      style={{
        maxWidth: 460,
        width: '100%',
        margin: '0 auto',
        border: `1px solid ${PIXEL.line}`,
        background: PIXEL.panel,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '7px 10px', borderBottom: `1px solid ${PIXEL.line}`, background: PIXEL.shell }}>
        <span style={{ fontFamily: PIXEL_SANS, fontSize: 12, color: PIXEL.text }}>
          {mode === 'login' ? '로그인' : mode === 'find' ? '계정 찾기' : '비밀번호 찾기'}
        </span>
        <span style={{ fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>
          {auth.loading ? '확인 중' : '로그인 필요'}
        </span>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: 2 }}>
        <label style={{ display: 'block' }}>
          <span style={{ fontFamily: PIXEL_SANS, fontSize: 11.5, color: PIXEL.textMuted }}>아이디</span>
          <input
            type="text"
            value={login}
            autoComplete="username"
            onChange={(event) => { setLogin(event.currentTarget.value); setNote(null); }}
            onKeyDown={(event) => { if (event.key === 'Enter' && mode === 'login') void submitLogin(); }}
            data-testid="login-gate-id"
            style={{ ...inputStyle, marginTop: 3 }}
          />
        </label>

        {mode === 'login' ? (
          <label style={{ display: 'block' }}>
            <span style={{ fontFamily: PIXEL_SANS, fontSize: 11.5, color: PIXEL.textMuted }}>비밀번호</span>
            <input
              type="password"
              value={password}
              autoComplete="current-password"
              onChange={(event) => { setPassword(event.currentTarget.value); setNote(null); }}
              onKeyDown={(event) => { if (event.key === 'Enter') void submitLogin(); }}
              data-testid="login-gate-pw"
              style={{ ...inputStyle, marginTop: 3 }}
            />
          </label>
        ) : null}

        {mode === 'reset' ? (
          <>
            <div style={{ display: 'flex', gap: 6 }}>
              <button
                type="button"
                disabled={busy}
                onClick={() => void requestCode()}
                data-testid="login-gate-send-code"
                style={{ flex: 1, minHeight: 34, background: PIXEL.panelAlt, color: PIXEL.text, border: `1px solid ${PIXEL.line}`, fontFamily: PIXEL_SANS, fontSize: 11.5, cursor: 'pointer' }}
              >
                등록한 이메일로 인증번호 받기
              </button>
            </div>
            <label style={{ display: 'block' }}>
              <span style={{ fontFamily: PIXEL_SANS, fontSize: 11.5, color: PIXEL.textMuted }}>인증번호 6자리</span>
              <input
                type="text"
                inputMode="numeric"
                value={code}
                onChange={(event) => { setCode(event.currentTarget.value); setNote(null); }}
                data-testid="login-gate-code"
                style={{ ...inputStyle, marginTop: 3 }}
              />
            </label>
            <label style={{ display: 'block' }}>
              <span style={{ fontFamily: PIXEL_SANS, fontSize: 11.5, color: PIXEL.textMuted }}>새 비밀번호 (8자 이상)</span>
              <input
                type="password"
                value={newPassword}
                autoComplete="new-password"
                onChange={(event) => { setNewPassword(event.currentTarget.value); setNote(null); }}
                data-testid="login-gate-new-pw"
                style={{ ...inputStyle, marginTop: 3 }}
              />
            </label>
          </>
        ) : null}

        {note ? (
          <p
            style={{
              margin: 0,
              padding: '6px 8px',
              fontFamily: PIXEL_MONO,
              fontSize: 10.5,
              lineHeight: 1.6,
              color: note.kind === 'ok' ? PIXEL.green : PIXEL.red,
              border: `1px solid ${note.kind === 'ok' ? PIXEL.green : PIXEL.red}`,
            }}
            data-testid="login-gate-note"
          >
            {note.text}
          </p>
        ) : null}

        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {mode === 'login' ? (
            <span style={{ flex: 1, display: 'flex' }} data-testid="login-gate-submit">
              <PixelButton tone="gold" onClick={() => void submitLogin()} disabled={busy} full>
                {busy ? '확인 중…' : '로그인'}
              </PixelButton>
            </span>
          ) : null}
          {mode === 'find' ? (
            <span style={{ flex: 1, display: 'flex' }} data-testid="login-gate-find-submit">
              <PixelButton tone="gold" onClick={() => void submitFind()} disabled={busy} full>
                계정 확인
              </PixelButton>
            </span>
          ) : null}
          {mode === 'reset' ? (
            <span style={{ flex: 1, display: 'flex' }} data-testid="login-gate-reset-submit">
              <PixelButton tone="gold" onClick={() => void confirmReset()} disabled={busy} full>
                비밀번호 변경
              </PixelButton>
            </span>
          ) : null}
        </div>

        <div style={{ display: 'flex', gap: 10, justifyContent: 'center', flexWrap: 'wrap', paddingTop: 2 }}>
          {mode !== 'login' ? (
            <button type="button" onClick={() => { setMode('login'); setNote(null); }} style={{ background: 'none', border: 'none', padding: 0, color: PIXEL.textMuted, fontFamily: PIXEL_SANS, fontSize: 11, cursor: 'pointer' }}>
              ← 로그인으로
            </button>
          ) : null}
          {mode !== 'find' ? (
            <button type="button" onClick={() => { setMode('find'); setNote(null); }} data-testid="login-gate-find" style={{ background: 'none', border: 'none', padding: 0, color: PIXEL.blue, fontFamily: PIXEL_SANS, fontSize: 11, cursor: 'pointer' }}>
              계정찾기
            </button>
          ) : null}
          {mode !== 'reset' ? (
            <button type="button" onClick={() => { setMode('reset'); setNote(null); }} data-testid="login-gate-reset" style={{ background: 'none', border: 'none', padding: 0, color: PIXEL.blue, fontFamily: PIXEL_SANS, fontSize: 11, cursor: 'pointer' }}>
              비밀번호찾기
            </button>
          ) : null}
        </div>
      </div>
    </section>
  );
}

export default LoginGate;
