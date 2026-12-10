import { useState, type FormEvent } from 'react';
import { useLocation } from 'wouter';
import { ArrowLeft, Clock3, LogIn, LogOut, ShieldCheck, UserPlus } from 'lucide-react';
import { BottomNav } from '@/components/bottom-nav';
import { BrokerageAccountConnections } from '@/components/brokerage-account-connections';
import { TradeExecutionConnections } from '@/components/trade-execution-connections';
import { CenteredPageHeader } from '@/components/centered-page-header';
import { UserBrokerTelegramPanel } from '@/components/user-broker-telegram-panel';
import { useAuth } from '@/lib/auth';
import { openSettingsModal } from '@/lib/settings-modal';
import { missingSupabaseEnv } from '@/lib/supabase';
import { MEMBER_TIER_LABELS } from '../../../packages/member-access/src/index.js';

export default function AccountPage() {
  const [, navigate] = useLocation();
  const auth = useAuth();
  const [register, setRegister] = useState(false);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newPasswordConfirm, setNewPasswordConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [recovery, setRecovery] = useState<'find' | 'reset' | null>(null);
  const [recoveryId, setRecoveryId] = useState('');
  const [recoveryCode, setRecoveryCode] = useState('');
  const [recoveryPw, setRecoveryPw] = useState('');
  const [recoveryPw2, setRecoveryPw2] = useState('');
  const [recoveryMsg, setRecoveryMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  async function submit(event: FormEvent) {
    event.preventDefault(); setError(''); setNotice('');
    if (register && password !== confirm) { setError('비밀번호 확인이 일치하지 않습니다.'); return; }
    setBusy(true);
    try {
      if (register) {
        await auth.signUp(name, password);
        setNotice('가입 신청이 완료되었습니다. 관리자 승인 후 이용할 수 있습니다.');
        setPassword('');
        setConfirm('');
      } else {
        await auth.signIn(name, password);
        setNotice('로그인되었습니다.');
        setPassword('');
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '계정 처리에 실패했습니다.');
    } finally { setBusy(false); }
  }

  async function postRecovery(path: string, body: Record<string, unknown>) {
    const response = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const payload = await response.json().catch(() => ({})) as { ok?: boolean; exists?: boolean; sent?: boolean; error?: string };
    return { ok: response.ok, payload };
  }

  const RECOVERY_ERROR: Record<string, string> = {
    RESET_CODE_INVALID: '인증번호가 맞지 않습니다.',
    RESET_CODE_EXPIRED: '인증번호가 만료되었습니다. 다시 받아 주세요.',
    RESET_INPUT_INVALID: '아이디와 6자리 인증번호를 확인해 주세요.',
    PASSWORD_TOO_SHORT: '새 비밀번호는 8자 이상이어야 합니다.',
    TELEGRAM_ROOM_REQUIRED: '인증번호를 보낼 텔레그램 방이 없습니다. 대표에게 문의해 주세요.',
  };

  async function findLogin() {
    if (recoveryId.trim().length < 2) { setRecoveryMsg({ kind: 'error', text: '아이디를 2자 이상 입력해 주세요.' }); return; }
    setRecoveryBusy(true); setRecoveryMsg(null);
    try {
      const { payload } = await postRecovery('/api/account/find', { login: recoveryId.trim() });
      setRecoveryMsg(payload.exists
        ? { kind: 'ok', text: '등록된 아이디입니다. 비밀번호를 잊었다면 [비밀번호 찾기]를 눌러 주세요.' }
        : { kind: 'error', text: '등록되지 않은 아이디입니다.' });
    } catch {
      setRecoveryMsg({ kind: 'error', text: '확인에 실패했습니다. 잠시 뒤 다시 시도해 주세요.' });
    } finally { setRecoveryBusy(false); }
  }

  async function requestResetCode() {
    if (recoveryId.trim().length < 2) { setRecoveryMsg({ kind: 'error', text: '아이디를 먼저 입력해 주세요.' }); return; }
    setRecoveryBusy(true); setRecoveryMsg(null);
    try {
      const { payload } = await postRecovery('/api/account/password-reset/request', { login: recoveryId.trim() });
      if (payload.ok && payload.sent) setRecoveryMsg({ kind: 'ok', text: '등록된 텔레그램으로 6자리 인증번호를 보냈습니다. 10분 안에 입력해 주세요.' });
      else if (payload.ok) setRecoveryMsg({ kind: 'error', text: '이 아이디로는 인증번호를 보낼 수 없습니다.' });
      else setRecoveryMsg({ kind: 'error', text: RECOVERY_ERROR[payload.error ?? ''] ?? '인증번호 발송에 실패했습니다.' });
    } catch {
      setRecoveryMsg({ kind: 'error', text: '요청에 실패했습니다. 잠시 뒤 다시 시도해 주세요.' });
    } finally { setRecoveryBusy(false); }
  }

  async function confirmReset() {
    if (!/^\d{6}$/.test(recoveryCode.trim())) { setRecoveryMsg({ kind: 'error', text: '6자리 인증번호를 입력해 주세요.' }); return; }
    if (recoveryPw.length < 8) { setRecoveryMsg({ kind: 'error', text: '새 비밀번호는 8자 이상이어야 합니다.' }); return; }
    if (recoveryPw !== recoveryPw2) { setRecoveryMsg({ kind: 'error', text: '새 비밀번호 확인이 일치하지 않습니다.' }); return; }
    setRecoveryBusy(true); setRecoveryMsg(null);
    try {
      const { ok, payload } = await postRecovery('/api/account/password-reset/confirm', {
        login: recoveryId.trim(), code: recoveryCode.trim(), newPassword: recoveryPw,
      });
      if (ok) {
        setRecoveryMsg({ kind: 'ok', text: '비밀번호를 바꿨습니다. 새 비밀번호로 로그인해 주세요.' });
        setRecoveryCode(''); setRecoveryPw(''); setRecoveryPw2('');
      } else {
        setRecoveryMsg({ kind: 'error', text: RECOVERY_ERROR[payload.error ?? ''] ?? '비밀번호 변경에 실패했습니다.' });
      }
    } catch {
      setRecoveryMsg({ kind: 'error', text: '요청에 실패했습니다. 잠시 뒤 다시 시도해 주세요.' });
    } finally { setRecoveryBusy(false); }
  }

  const membershipExpiry = auth.profile?.membership_expires_at ?? null;
  const membershipExpiryMs = membershipExpiry ? Date.parse(membershipExpiry) : null;
  const membershipExpired = membershipExpiryMs != null
    && (!Number.isFinite(membershipExpiryMs) || membershipExpiryMs <= Date.now());
  const stateMessage = auth.bootstrapError ? ''
    : auth.profile?.status === 'withdrawn' ? '탈퇴 처리된 계정입니다.'
    : auth.profile?.status === 'revoked' ? '이용 권한이 회수된 계정입니다.'
    : auth.profile?.status === 'disabled' || auth.profile?.status === 'inactive' ? '이용이 중지된 계정입니다.'
    : auth.profile?.status === 'rejected' ? '가입 신청이 반려되었습니다.'
    // A pending application is normally is_active=false until approval.
    // Give the explicit status precedence, never grant approved capabilities here.
    : auth.profile?.status === 'pending' ? '관리자 승인 대기 중입니다.'
    : auth.profile?.status === 'suspended' || auth.profile?.is_active === false ? '이용이 정지된 계정입니다.'
    : membershipExpired ? '회원 이용 기간이 만료되었습니다.' : '';

  async function logout() {
    setError(''); setNotice('');
    try {
      await auth.signOut();
    } catch {
      setError('로그아웃에 실패했습니다. 연결 상태를 확인한 뒤 다시 시도해 주세요.');
    }
  }

  async function changePassword() {
    setError(''); setNotice('');
    if (newPassword !== newPasswordConfirm) { setError('새 비밀번호 확인이 일치하지 않습니다.'); return; }
    setBusy(true);
    try {
      await auth.changePassword(newPassword);
      setNewPassword('');
      setNewPasswordConfirm('');
      setNotice('비밀번호를 변경했습니다.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '비밀번호 변경에 실패했습니다.');
    } finally {
      setBusy(false);
    }
  }

  const backButton = auth.isApproved ? (
    <button type="button" aria-label="뒤로 가기" onClick={() => navigate('/settings')} className="flex h-11 w-11 items-center justify-center rounded-xl border border-card-border bg-card">
      <ArrowLeft className="h-5 w-5" />
    </button>
  ) : undefined;

  return <div className="flex h-full min-h-0 flex-col overflow-y-auto bg-background">
    <CenteredPageHeader
      title="계정"
      leading={backButton}
      infoTitle="계정 안내"
      infoItems={[
        '회원가입, 승인 상태와 로그인 정보를 관리합니다.',
        '실계좌 조회 연결과 실주문 거래 연결은 서로 다른 권한으로 분리됩니다.',
        '거래키 저장만으로 실주문이 활성화되지는 않습니다.',
      ]}
    />
    <main className="mx-auto w-full max-w-3xl min-w-0 flex-1 px-3 pb-28 pt-4 sm:px-5 sm:pt-5">
      {auth.bootstrapError && <section role="alert" data-testid="account-bootstrap-error" className="mb-4 rounded-2xl border border-warning/30 bg-warning/10 p-4">
        <p className="text-sm font-bold text-warning">계정 상태를 불러오지 못했습니다.</p>
        <p className="mt-1 text-sm leading-6 text-muted-foreground">{auth.bootstrapError}</p>
        {auth.user ? <p className="mt-1 text-xs leading-5 text-muted-foreground">로그인은 유지되어 있습니다. 아래 계정 카드에서 로그아웃·비밀번호 변경을 할 수 있으며, 승인 상태는 다시 확인 후 표시됩니다.</p> : null}
        <button type="button" onClick={() => auth.retryBootstrap()} className="mt-3 min-h-11 rounded-xl border border-warning/40 px-4 text-sm font-semibold text-warning">다시 확인</button>
      </section>}
      {!auth.configured && <Card>
        <section data-testid="account-storage-not-configured" aria-labelledby="account-storage-title">
          <p id="account-storage-title" className="text-center font-bold text-destructive">계정 저장소 설정이 필요합니다.</p>
          {null}
          {missingSupabaseEnv.length > 0 && (
            <div className="mt-3 rounded-xl bg-muted/40 p-3 text-left">
              <p className="text-xs font-semibold text-muted-foreground">비어 있는 설정 항목(이름만 표시)</p>
              <ul className="mt-1 space-y-1" data-testid="account-storage-missing-keys">
                {missingSupabaseEnv.map((key) => (
                  <li key={key} className="break-all"><code className="text-xs">{key}</code></li>
                ))}
              </ul>
              <p className="mt-2 text-[11px] leading-5 text-muted-foreground">보안을 위해 값은 화면에 표시하지 않습니다. 서버 환경변수로 등록한 뒤 아래 버튼으로 새로 고칩니다.</p>
            </div>
          )}
          <button
            type="button"
            onClick={() => window.location.reload()}
            className="mt-3 min-h-11 w-full rounded-xl border border-card-border px-4 text-sm font-semibold"
          >
            설정 반영 후 새로 고침
          </button>
        </section>
      </Card>}
      {auth.loading && <Card><p className="text-center text-sm font-medium">계정 상태를 확인하고 있습니다.</p></Card>}
      {!auth.loading && auth.user ? <Card>
        <div className="text-center">
          <span className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-primary/10 text-primary"><ShieldCheck className="h-6 w-6" /></span>
          <p className="mt-3 text-xs font-medium text-muted-foreground">로그인 중</p>
          <p className="mt-1 truncate text-xl font-bold">{auth.displayName ?? '사용자'}</p>
          {auth.bootstrapError && !auth.profile
            ? <span data-testid="membership-label" className="mt-2 inline-flex rounded-full bg-warning/10 px-3 py-1 text-xs font-semibold text-warning">회원 등급 확인 실패</span>
            : <span data-testid="membership-label" className="mt-2 inline-flex rounded-full bg-secondary px-3 py-1 text-xs font-semibold">{MEMBER_TIER_LABELS[auth.membershipLevel]}</span>}
        </div>
        {stateMessage && <div className="mt-4 flex items-center justify-center gap-2 rounded-2xl bg-warning/10 p-4 text-center text-sm font-semibold text-warning"><Clock3 className="h-5 w-5 shrink-0" /><span className="min-w-0 break-words">{stateMessage}</span></div>}
        {auth.isApproved && <p className="mt-4 rounded-2xl bg-positive/10 p-4 text-center text-sm font-semibold text-positive">현재 등급에 허용된 기능을 사용할 수 있습니다.</p>}
        {auth.isAdmin && <button type="button" onClick={() => navigate('/admin')} className="mt-4 min-h-11 w-full rounded-2xl bg-primary px-4 py-3 text-sm font-semibold text-primary-foreground">회원 관리</button>}
        <div className="mt-4 space-y-3 rounded-2xl border border-card-border bg-background p-3">
          <p className="text-sm font-semibold">비밀번호 변경</p>
          <Field label="새 비밀번호"><input type="password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} minLength={8} maxLength={72} autoComplete="new-password" className="input" placeholder="8자 이상" /></Field>
          <Field label="새 비밀번호 확인"><input type="password" value={newPasswordConfirm} onChange={(e) => setNewPasswordConfirm(e.target.value)} minLength={8} maxLength={72} autoComplete="new-password" className="input" placeholder="비밀번호 다시 입력" /></Field>
          <button type="button" disabled={busy || newPassword.length < 8 || newPasswordConfirm.length < 8} onClick={() => void changePassword()} className="min-h-11 w-full rounded-xl border border-primary px-3 py-2 text-sm font-semibold text-primary disabled:opacity-40">비밀번호 변경</button>
        </div>
        <button type="button" onClick={() => void logout()} className="mt-3 flex min-h-11 w-full items-center justify-center gap-2 rounded-2xl border border-card-border px-4 py-3 text-sm font-semibold"><LogOut className="h-4 w-4" />로그아웃</button>
      </Card> : !auth.loading && auth.configured && !auth.user && <Card>
        <div className="flex rounded-2xl bg-secondary p-1"><button type="button" aria-label="로그인 탭" aria-pressed={!register} onClick={() => setRegister(false)} className={`min-h-11 flex-1 rounded-xl px-3 text-sm font-semibold ${!register ? 'bg-card shadow' : ''}`}>로그인</button><button type="button" aria-label="회원가입 탭" aria-pressed={register} onClick={() => setRegister(true)} className={`min-h-11 flex-1 rounded-xl px-3 text-sm font-semibold ${register ? 'bg-card shadow' : ''}`}>회원가입</button></div>
        <form onSubmit={submit} className="mt-5 space-y-4">
          <Field label="아이디"><input value={name} onChange={(e) => setName(e.target.value)} minLength={2} maxLength={20} required autoComplete="username" className="input" placeholder="한글·영문·숫자 2~20자" /></Field>
          <Field label="비밀번호"><input type="password" value={password} onChange={(e) => setPassword(e.target.value)} minLength={8} maxLength={72} required autoComplete={register ? 'new-password' : 'current-password'} className="input" placeholder="8자 이상" /></Field>
          {register && <Field label="비밀번호 확인"><input type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} minLength={8} required className="input" placeholder="비밀번호 다시 입력" /></Field>}
          <button type="submit" disabled={busy} className="flex min-h-12 w-full items-center justify-center gap-2 rounded-2xl bg-primary px-4 py-3.5 text-sm font-semibold text-primary-foreground disabled:opacity-50">{register ? <UserPlus className="h-4 w-4" /> : <LogIn className="h-4 w-4" />}{busy ? '처리 중...' : register ? '가입 신청' : '로그인'}</button>
        </form>
        {!register && (
          <div className="mt-3 grid grid-cols-2 gap-2" data-testid="account-recovery-row">
            <button
              type="button"
              data-testid="account-find-id"
              aria-pressed={recovery === 'find'}
              onClick={() => { setRecovery(recovery === 'find' ? null : 'find'); setRecoveryMsg(null); }}
              className={`min-h-11 rounded-2xl border px-3 text-sm font-semibold transition ${recovery === 'find' ? 'border-primary bg-primary/10 text-primary' : 'border-card-border text-foreground'}`}
            >
              아이디 찾기
            </button>
            <button
              type="button"
              data-testid="account-find-pw"
              aria-pressed={recovery === 'reset'}
              onClick={() => { setRecovery(recovery === 'reset' ? null : 'reset'); setRecoveryMsg(null); }}
              className={`min-h-11 rounded-2xl border px-3 text-sm font-semibold transition ${recovery === 'reset' ? 'border-primary bg-primary/10 text-primary' : 'border-card-border text-foreground'}`}
            >
              비밀번호 찾기
            </button>
          </div>
        )}
        {recovery ? (
          <div className="mt-3 space-y-3 rounded-2xl border border-card-border p-3" data-testid="account-recovery-panel">
            <Field label="아이디">
              <input value={recoveryId} onChange={(e) => setRecoveryId(e.target.value)} minLength={2} maxLength={20} autoComplete="username" className="input" placeholder="가입할 때 쓴 아이디" />
            </Field>
            {recovery === 'find' ? (
              <button type="button" onClick={() => void findLogin()} disabled={recoveryBusy} className="min-h-11 w-full rounded-2xl border border-primary px-3 py-2 text-sm font-semibold text-primary disabled:opacity-40">
                {recoveryBusy ? '확인 중…' : '아이디 확인'}
              </button>
            ) : (
              <>
                <button type="button" onClick={() => void requestResetCode()} disabled={recoveryBusy} className="min-h-11 w-full rounded-2xl border border-primary px-3 py-2 text-sm font-semibold text-primary disabled:opacity-40">
                  {recoveryBusy ? '보내는 중…' : '텔레그램으로 인증번호 받기'}
                </button>
                <Field label="인증번호 6자리">
                  <input value={recoveryCode} onChange={(e) => setRecoveryCode(e.target.value.replace(/\D/g, '').slice(0, 6))} inputMode="numeric" maxLength={6} className="input" placeholder="000000" />
                </Field>
                <Field label="새 비밀번호">
                  <input type="password" value={recoveryPw} onChange={(e) => setRecoveryPw(e.target.value)} minLength={8} maxLength={72} autoComplete="new-password" className="input" placeholder="8자 이상" />
                </Field>
                <Field label="새 비밀번호 확인">
                  <input type="password" value={recoveryPw2} onChange={(e) => setRecoveryPw2(e.target.value)} minLength={8} maxLength={72} autoComplete="new-password" className="input" placeholder="비밀번호 다시 입력" />
                </Field>
                <button type="button" onClick={() => void confirmReset()} disabled={recoveryBusy} className="min-h-11 w-full rounded-2xl bg-primary px-3 py-2 text-sm font-semibold text-primary-foreground disabled:opacity-40">
                  {recoveryBusy ? '처리 중…' : '비밀번호 변경'}
                </button>
              </>
            )}
            {recoveryMsg ? (
              <p role={recoveryMsg.kind === 'error' ? 'alert' : 'status'} className={`text-center text-xs font-semibold ${recoveryMsg.kind === 'error' ? 'text-destructive' : 'text-positive'}`}>
                {recoveryMsg.text}
              </p>
            ) : null}
          </div>
        ) : null}
      </Card>}
      {!auth.loading && auth.user && auth.can('canAccessBasicInfo') ? <>
        <BrokerageAccountConnections canAccessSpot={auth.can('canAccessSpot')} canAccessFutures={auth.can('canAccessFutures')} />
        {auth.can('canPlaceOrders') ? <TradeExecutionConnections canAccessSpot={auth.can('canAccessSpot')} canAccessFutures={auth.can('canAccessFutures')} /> : null}
      </> : null}
      {!auth.loading && auth.user && auth.can('canConnectPersonalTelegram') ? <div className="mt-4"><UserBrokerTelegramPanel /></div> : null}
      {(notice || error) && <p role={error ? 'alert' : 'status'} className={`mt-3 break-words rounded-2xl p-4 text-center text-sm font-semibold ${error ? 'bg-destructive/10 text-destructive' : 'bg-positive/10 text-positive'}`}>{error || notice}</p>}
    </main>{auth.isApproved && <BottomNav />}
  </div>;
}

function Card({ children }: { children: React.ReactNode }) { return <section className="min-w-0 rounded-2xl border border-card-border bg-card p-4 shadow-sm sm:p-5">{children}</section>; }
function Field({ label, children }: { label: string; children: React.ReactNode }) { return <label className="block min-w-0"><span className="text-xs font-semibold text-muted-foreground">{label}</span><div className="mt-2 min-w-0 [&_.input]:h-12 [&_.input]:w-full [&_.input]:min-w-0 [&_.input]:rounded-2xl [&_.input]:border [&_.input]:border-card-border [&_.input]:bg-background [&_.input]:px-4 [&_.input]:text-sm [&_.input]:font-medium [&_.input]:outline-none [&_.input]:focus:border-primary">{children}</div></label>; }
