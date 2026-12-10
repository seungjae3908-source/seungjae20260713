import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ArrowLeft, CheckCircle2, Coins, KeyRound, Loader2, RefreshCw, Wallet, X } from 'lucide-react';
import { authorizedFetch } from '@/lib/auth-fetch';
import { useAuth } from '@/lib/auth';
import {
  closeAccountLinkModal,
  selectAccountLinkKind,
  useAccountLinkModal,
  type AccountLinkKind,
} from '@/lib/account-link-modal';

type Provider = 'kiwoom' | 'toss' | 'upbit' | 'bitget';
type FieldDef = { key: string; label: string; placeholder: string };
type AccountDef = {
  kind: AccountLinkKind;
  title: string;
  subtitle: string;
  providers: Provider[];
};

const FIELD_SETS: Record<Provider, FieldDef[]> = {
  toss: [
    { key: 'clientId', label: 'Client ID', placeholder: '토스 client id' },
    { key: 'clientSecret', label: 'Client Secret', placeholder: '토스 client secret' },
  ],
  kiwoom: [
    { key: 'appKey', label: 'App Key', placeholder: '키움 앱키' },
    { key: 'appSecret', label: 'App Secret', placeholder: '키움 시크릿' },
  ],
  upbit: [
    { key: 'accessKey', label: 'Access Key', placeholder: '업비트 액세스 키' },
    { key: 'secretKey', label: 'Secret Key', placeholder: '업비트 시크릿 키' },
  ],
  bitget: [
    { key: 'apiKey', label: 'API Key', placeholder: '비트겟 API 키' },
    { key: 'secretKey', label: 'Secret Key', placeholder: '비트겟 시크릿' },
    { key: 'passphrase', label: 'Passphrase', placeholder: '비트겟 패스프레이즈' },
  ],
};

const PROVIDER_LABEL: Record<Provider, string> = {
  toss: '토스', kiwoom: '키움', upbit: '업비트', bitget: '비트겟',
};

const ACCOUNTS: AccountDef[] = [
  { kind: 'KR', title: '국내주식', subtitle: '키움·토스 · 잔고·보유종목 조회', providers: ['kiwoom', 'toss'] },
  { kind: 'US', title: '해외주식', subtitle: '키움·토스 · 잔고·보유종목 조회', providers: ['kiwoom', 'toss'] },
  { kind: 'SPOT', title: '코인현물', subtitle: '업비트 · 잔고·보유코인 조회', providers: ['upbit'] },
  { kind: 'FUTURES', title: '코인선물', subtitle: '비트겟 · 잔고·포지션 조회', providers: ['bitget'] },
];

type Balance = { currency: string; total: number | null; available: number | null; estimatedKrwValue?: number | null };
type Position = {
  market?: string | null; symbol: string; side?: string | null; quantity: number | null;
  availableQuantity?: number | null; averageEntryPrice: number | null; currentPrice: number | null;
  marketValue: number | null; unrealizedPnl: number | null; leverage?: number | null;
  unrealizedPnlPercent?: number | null; unimplemented?: unknown;
};
type Account = { market?: string | null; currency: string | null; buyingPower: number | null };
type Snapshot = {
  provider: string; connected: boolean; status: string; stale?: boolean;
  balances?: Balance[] | null; positions?: Position[] | null; accounts?: Account[] | null;
  errorCode?: string | null; checkedAt?: string;
};

/** 소수점은 반올림하지 않고 버린다(사용자 요청). */
function trunc(value: number | null | undefined) {
  if (value == null || !Number.isFinite(Number(value))) return null;
  return Math.trunc(Number(value));
}

function fmtInt(value: number | null | undefined) {
  const truncated = trunc(value);
  return truncated == null ? '미확인' : truncated.toLocaleString('ko-KR');
}

/** 코인 단가처럼 1보다 작은 값은 0으로 잘리면 의미가 없으므로 소수 4자리까지 유지한다. */
function fmtPrice(value: number | null | undefined) {
  if (value == null || !Number.isFinite(Number(value))) return '미확인';
  const number = Number(value);
  if (Math.abs(number) >= 1) return Math.trunc(number).toLocaleString('ko-KR');
  return number.toLocaleString('ko-KR', { maximumFractionDigits: 4 });
}

function sumKnown(values: Array<number | null | undefined>) {
  const known = values.filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
  return known.length ? known.reduce((sum, value) => sum + value, 0) : null;
}

function principalOf(positions: Position[]) {
  return sumKnown(positions.map((row) =>
    typeof row.averageEntryPrice === 'number' && typeof row.quantity === 'number'
      ? row.averageEntryPrice * row.quantity
      : null));
}

/** 선물은 평단×수량이 '명목가치'라 원금(증거금)이 아니다. 증거금 = 명목가치 ÷ 레버리지. */
function futuresMarginOf(positions: Position[]) {
  return sumKnown(positions.map((row) => {
    if (typeof row.averageEntryPrice !== 'number' || typeof row.quantity !== 'number') return null;
    const notional = Math.abs(row.averageEntryPrice * row.quantity);
    const leverage = typeof row.leverage === 'number' && row.leverage > 1 ? row.leverage : 1;
    return notional / leverage;
  }));
}

/** 선물 평가금액 = 증거금 + 미실현손익(없으면 가격비율로 환산). 100달러가 -20%면 80달러. */
function futuresValueOf(positions: Position[]) {
  return sumKnown(positions.map((row) => {
    if (typeof row.averageEntryPrice !== 'number' || typeof row.quantity !== 'number') return null;
    const notional = Math.abs(row.averageEntryPrice * row.quantity);
    const leverage = typeof row.leverage === 'number' && row.leverage > 1 ? row.leverage : 1;
    const margin = notional / leverage;
    if (typeof row.unrealizedPnl === 'number' && Number.isFinite(row.unrealizedPnl)) {
      return margin + row.unrealizedPnl;
    }
    if (typeof row.currentPrice === 'number' && row.averageEntryPrice > 0) {
      return margin * (row.currentPrice / row.averageEntryPrice);
    }
    return margin;
  }));
}

const STATUS_LABEL: Record<string, string> = {
  CONNECTED: '연결됨', CONFIGURED_UNVERIFIED: '키 저장됨', NOT_CONFIGURED: '키 없음',
  AUTH_FAILED: '키 인증 실패', RATE_LIMITED: '요청 한도', UNAVAILABLE: '공급자 응답 없음', STALE: '이전 값',
};

const ERROR_HINT: Record<string, string> = {
  ACCOUNT_NOT_CONFIGURED: '저장된 키가 없습니다. 키를 입력하고 저장을 먼저 눌러 주세요.',
  TOSS_TOKEN_AUTH_FAILED: '토스가 이 API 키를 거절했습니다(삭제되었거나 아직 승인 전). 토스 개발자 콘솔에서 키를 다시 발급해 저장해 주세요. 국내·해외주식은 아래에서 "키움"을 선택하면 지금 바로 조회됩니다.',
  TOSS_AUTH_FAILED: '토스 키 인증에 실패했습니다. 토스 개발자 콘솔에서 키를 다시 발급해 주세요.',
  TOSS_IP_NOT_ALLOWED: '토스에 등록된 IP와 서버 IP가 다릅니다. 토스 콘솔 IP 허용 목록에 서버 IP를 추가해 주세요.',
  BITGET_AUTH_FAILED: '비트겟이 이 API 키를 거절했습니다(삭제·만료). 비트겟에서 조회 권한 키를 새로 발급해 저장해 주세요.',
  BITGET_IP_NOT_ALLOWED: '비트겟 키의 IP 허용 목록에 서버 IP가 없습니다.',
  BITGET_PERMISSION_DENIED: '비트겟 키에 조회 권한이 없습니다. 읽기 권한을 켜 주세요.',
  BITGET_NOT_UTA: '비트겟 통합계좌(UTA) 계정이 아닙니다.',
  BITGET_TIMESTAMP_REJECTED: '서버 시각이 비트겟 기준과 어긋났습니다. 잠시 후 다시 조회해 주세요.',
  KIWOOM_REQUEST_REJECTED: '키움 요청이 거절되었습니다. 키와 계좌 상태를 확인해 주세요.',
  RATE_LIMITED: '거래소 요청 한도에 걸렸습니다. 1분 뒤 다시 조회해 주세요.',
  PROVIDER_UNAVAILABLE: '거래소 응답이 지연되고 있습니다. 잠시 후 다시 조회해 주세요.',
};

function explainError(code: string | undefined, provider: Provider) {
  if (!code) return '조회에 실패했습니다.';
  if (/KIWOOM_AUTH_OR_IP/.test(code)) return '키움 키 인증 또는 IP 제한으로 거절되었습니다(오류 ' + code + ').';
  const hint = ERROR_HINT[code];
  return hint ? `${code} — ${hint}` : `${PROVIDER_LABEL[provider]} 조회 실패 (${code})`;
}

function SummaryCell({ label, children, note }: { label: string; children: React.ReactNode; note?: string }) {
  return (
    <div className="min-w-0 overflow-hidden rounded-xl bg-secondary p-2">
      <p className="truncate text-[10px] font-bold text-muted-foreground">{label}</p>
      <div className="mt-0.5 min-w-0 space-y-0.5">{children}</div>
      {note ? <p className="mt-0.5 truncate text-[10px] font-semibold text-muted-foreground/70">{note}</p> : null}
    </div>
  );
}

export function AccountLinkModalHost() {
  const modal = useAccountLinkModal();
  const def = useMemo(() => ACCOUNTS.find((item) => item.kind === modal.kind) ?? null, [modal.kind]);
  const [provider, setProvider] = useState<Provider>('toss');
  const [values, setValues] = useState<Record<string, string>>({});
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState<'save' | 'query' | null>(null);
  /** 저장된 키는 원문 대신 마스킹(••••••••)으로만 보여준다. */
  const [storedFields, setStoredFields] = useState<Record<string, string>>({});

  /**
   * 계좌연동 팝업은 앱 전역에 마운트되므로 로그인/세션 복원 전에 호출하면
   * 서버가 401 LOGIN_REQUIRED를 돌려준다(인증 헤더 누락). 세션이 준비된
   * 뒤에만 호출하고, 토큰을 명시적으로 실어 보낸다.
   */
  const { session, loading: authLoading } = useAuth();
  const accessToken = session?.access_token ?? null;
  const sessionReady = !authLoading && Boolean(accessToken);

  const loadStoredFields = useCallback(async (target: Provider, token: string | null) => {
    if (!token) {
      setStoredFields({});
      return;
    }
    try {
      const response = await authorizedFetch(
        `/api/accounts/read-only/credentials/${target}`,
        { headers: { accept: 'application/json' } },
        { accessToken: token },
      );
      const payload = (await response.json().catch(() => ({}))) as { fields?: Record<string, string> };
      setStoredFields(response.ok && payload.fields ? payload.fields : {});
    } catch {
      setStoredFields({});
    }
  }, []);

  useEffect(() => {
    if (!modal.open || !sessionReady) {
      setStoredFields({});
      return;
    }
    void loadStoredFields(provider, accessToken);
  }, [modal.open, sessionReady, accessToken, provider, loadStoredFields]);

  useEffect(() => {
    setProvider(def?.providers[0] ?? 'toss');
    setValues({});
    setSnapshot(null);
    setMessage('');
  }, [def]);

  const close = useCallback(() => {
    // 시장을 고른 상태에서 X → 시장 선택 화면으로 돌아간다. 선택 화면에서 X → 팝업을 닫는다.
    setMessage('');
    if (def) {
      setValues({});
      setSnapshot(null);
      selectAccountLinkKind(null);
      return;
    }
    setValues({});
    setSnapshot(null);
    closeAccountLinkModal();
  }, [def]);

  const query = useCallback(async (target: Provider) => {
    setBusy('query');
    setMessage('');
    try {
      const response = await authorizedFetch(`/api/accounts/read-only/${target}`, { headers: { accept: 'application/json' } });
      const payload = (await response.json().catch(() => ({}))) as Snapshot & { ok?: boolean; error?: string };
      setSnapshot(payload);
      if (!response.ok) setMessage(explainError(payload.error ?? 'REQUEST_FAILED', target));
    } catch {
      setMessage('조회 요청이 실패했습니다. 잠시 후 다시 시도해 주세요.');
    } finally {
      setBusy(null);
    }
  }, []);

  const save = useCallback(async () => {
    if (!def) return;
    const fields = FIELD_SETS[provider];
    const missing = fields.filter((field) => !(values[field.key] ?? '').trim());
    if (missing.length) {
      setMessage(`필수 입력: ${missing.map((field) => field.label).join(', ')}`);
      return;
    }
    setBusy('save');
    setMessage('');
    try {
      const credentials = Object.fromEntries(fields.map((field) => [field.key, (values[field.key] ?? '').trim()]));
      const response = await authorizedFetch(`/api/accounts/read-only/credentials/${provider}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ purpose: 'read_only', permissions: ['read'], credentials }),
      });
      const payload = (await response.json().catch(() => ({}))) as { ok?: boolean; configured?: boolean; error?: string };
      if (!response.ok || payload.configured !== true) {
        setMessage(`저장 실패: ${explainError(payload.error, provider)}`);
        return;
      }
      setValues({});
      setMessage(`${PROVIDER_LABEL[provider]} 키를 저장했습니다.`);
      await loadStoredFields(provider, accessToken);
      await query(provider);
    } catch {
      setMessage('저장 요청이 실패했습니다. 잠시 후 다시 시도해 주세요.');
    } finally {
      setBusy(null);
    }
  }, [def, provider, values, query, accessToken, loadStoredFields]);

  if (!modal.open) return null;

  const allPositions = Array.isArray(snapshot?.positions) ? snapshot!.positions! : [];
  const allBalances = Array.isArray(snapshot?.balances) ? snapshot!.balances! : [];
  const allAccounts = Array.isArray(snapshot?.accounts) ? snapshot!.accounts! : [];
  /** 국내주식 탭은 KR 종목만, 해외주식 탭은 US 종목만 보여준다(토스는 두 시장 보유를 한 번에 준다). */
  const scopedMarket = def?.kind === 'KR' ? 'KR' : def?.kind === 'US' ? 'US' : null;
  const byMarket = <T extends { market?: string | null }>(rows: T[]) => (
    scopedMarket
      ? rows.filter((row) => {
        const market = String(row.market ?? '').toUpperCase();
        return scopedMarket === 'KR'
          ? market === 'KR' || market === 'KOSPI' || market === 'KOSDAQ'
          : market === 'US' || market === 'NASDAQ' || market === 'NYSE' || market === 'AMEX';
      })
      : rows
  );
  const positions = byMarket(allPositions);
  const balances = byMarket(allBalances as Array<{ market?: string | null }>) as Balance[];
  const accounts = byMarket(allAccounts as Array<{ market?: string | null }>) as Account[];
  const futures = def?.kind === 'FUTURES' || provider === 'bitget';
  const principal = futures ? futuresMarginOf(positions) : principalOf(positions);
  const evaluated = futures
    ? futuresValueOf(positions)
    : sumKnown(positions.map((row) => {
      if (typeof row.marketValue === 'number' && Number.isFinite(row.marketValue) && row.marketValue > 0) return row.marketValue;
      if (typeof row.quantity === 'number' && typeof row.currentPrice === 'number') return row.quantity * row.currentPrice;
      return null;
    }));
  const principalCurrency = provider === 'bitget' ? 'USDT' : provider === 'upbit' ? 'KRW' : accounts[0]?.currency ?? null;
  const fields = FIELD_SETS[provider];

  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/45 p-3 backdrop-blur-[2px] sm:p-6"
      role="presentation"
      onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}
      data-testid="account-link-overlay"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="계좌연동"
        className="flex max-h-[90vh] w-full max-w-[420px] min-w-0 flex-col overflow-hidden rounded-[22px] border border-card-border bg-background shadow-[0_28px_80px_-18px_rgba(15,23,42,0.35)]"
        data-testid="account-link-modal"
      >
        <header className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-background px-3 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            {/* '계정찾기(계정)' 화면과 동일한 뒤로가기 버튼: 44px, rounded-xl, card 배경, ArrowLeft 20px */}
            <button
              type="button"
              onClick={() => { if (def) { selectAccountLinkKind(null); return; } close(); }}
              aria-label={def ? '계좌 선택으로 돌아가기' : '뒤로 가기'}
              className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-card-border bg-card"
              data-testid="account-link-back"
            >
              <ArrowLeft className="h-5 w-5" />
            </button>
            <div className="min-w-0">
              <p className="text-[10px] font-extrabold tracking-[0.22em] text-muted-foreground">ACCOUNTS</p>
              <h2 className="truncate text-lg font-black text-foreground">{def ? def.title : '계좌연동'}</h2>
            </div>
          </div>
          <button type="button" onClick={close} aria-label="닫기" className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-card-border bg-card text-foreground" data-testid="account-link-close">
            <X className="h-5 w-5" aria-hidden />
          </button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {!def ? (
            <div className="grid gap-2" data-testid="account-link-tiles">
              {ACCOUNTS.map((item) => (
                <button
                  key={item.kind}
                  type="button"
                  onClick={() => selectAccountLinkKind(item.kind)}
                  data-testid={`account-link-tile-${item.kind}`}
                  className="flex w-full items-center gap-3 rounded-2xl border border-card-border bg-card p-3 text-left transition hover:border-primary/40 hover:bg-secondary active:scale-[0.99]"
                >
                  <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-sky-400/30 bg-sky-400/10 text-sky-600">
                    {item.kind === 'SPOT' || item.kind === 'FUTURES' ? <Coins className="h-5 w-5" aria-hidden /> : <Wallet className="h-5 w-5" aria-hidden />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-sm font-black text-foreground">{item.title}</span>
                    <span className="mt-0.5 block truncate text-[11px] font-semibold text-muted-foreground">{item.subtitle}</span>
                  </span>
                </button>
              ))}
            </div>
          ) : (
            <div className="space-y-3" data-testid="account-link-form">
              {def.providers.length > 1 ? (
                <div className="grid grid-cols-2 gap-1 rounded-xl bg-secondary p-1" role="group" aria-label="증권사 선택">
                  {def.providers.map((candidate) => (
                    <button
                      key={candidate}
                      type="button"
                      onClick={() => { setProvider(candidate); setValues({}); setSnapshot(null); setMessage(''); }}
                      aria-pressed={provider === candidate}
                      data-testid={`account-link-broker-${candidate}`}
                      className={`min-h-9 rounded-lg text-xs font-black ${provider === candidate ? 'bg-primary text-primary-foreground' : 'text-foreground/50'}`}
                    >
                      {PROVIDER_LABEL[candidate]}
                    </button>
                  ))}
                </div>
              ) : null}

              {fields.map((field) => (
                <label key={field.key} className="block">
                  <span className="text-[11px] font-bold text-foreground/50">{field.label}</span>
                  <input
                    type="password"
                    autoComplete="off"
                    value={values[field.key] ?? ''}
                    onChange={(event) => setValues((current) => ({ ...current, [field.key]: event.target.value }))}
                    placeholder={storedFields[field.key] ?? field.placeholder}
                    className="mt-1 min-h-11 w-full rounded-xl border border-card-border bg-card px-3 text-sm font-semibold text-foreground placeholder:text-foreground/25"
                    data-testid={`account-link-input-${field.key}`}
                  />
                </label>
              ))}

              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => void save()}
                  disabled={busy !== null}
                  data-testid="account-link-save"
                  className="flex min-h-11 items-center justify-center gap-1.5 rounded-xl bg-primary px-3 text-sm font-black text-primary-foreground disabled:opacity-40"
                >
                  {busy === 'save' ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <KeyRound className="h-4 w-4" aria-hidden />}
                  저장
                </button>
                <button
                  type="button"
                  onClick={() => void query(provider)}
                  disabled={busy !== null}
                  data-testid="account-link-query"
                  className="flex min-h-11 items-center justify-center gap-1.5 rounded-xl border border-white/15 bg-card px-3 text-sm font-black text-foreground disabled:opacity-40"
                >
                  {busy === 'query' ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <RefreshCw className="h-4 w-4" aria-hidden />}
                  조회
                </button>
              </div>

              {message ? (
                <p className="rounded-xl bg-secondary p-2 text-[11px] font-bold text-foreground/80" data-testid="account-link-message">{message}</p>
              ) : null}

              {snapshot ? (
                <section className="space-y-2 rounded-2xl border border-card-border bg-background p-3" data-testid="account-link-summary">
                  <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-1.5 text-xs font-black text-foreground">
                      {snapshot.connected
                        ? <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" aria-hidden />
                        : <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" aria-hidden />}
                      <span className="truncate">
                        {PROVIDER_LABEL[snapshot.provider as Provider] ?? snapshot.provider} · {STATUS_LABEL[snapshot.status] ?? snapshot.status}
                        {snapshot.stale ? ' · 이전 값' : ''}
                      </span>
                    </span>
                    {snapshot.errorCode ? <span className="shrink-0 text-[10px] font-bold text-destructive">{snapshot.errorCode}</span> : null}
                  </div>

                  {/* 4시장 동일 구조: 현재잔액 / 원금 */}
                  <div className="grid grid-cols-2 gap-2">
                    <SummaryCell label="현재잔액">
                      {accounts.length ? accounts.map((row) => (
                        <p key={`${row.market}-${row.currency}`} className="truncate text-[13px] font-black leading-5 tabular-nums text-foreground">
                          {fmtInt(row.buyingPower)} {row.currency ?? ''}
                        </p>
                      )) : balances.length ? balances.slice(0, 3).map((row) => (
                        <p key={row.currency} className="truncate text-[13px] font-black leading-5 tabular-nums text-foreground">
                          {fmtInt(row.total)} {row.currency}
                        </p>
                      )) : (
                        <p className="text-[13px] font-black leading-5 text-muted-foreground">미확인</p>
                      )}
                    </SummaryCell>
                    <SummaryCell label={futures ? '원금(증거금)' : '원금(매입가)'} note={futures ? `보유 ${positions.length}포지션` : `보유 ${positions.length}종목`}>
                      <p className="truncate text-[13px] font-black leading-5 tabular-nums text-foreground">
                        {principal == null ? '미확인' : `${fmtInt(principal)} ${principalCurrency ?? ''}`}
                      </p>
                      <p className="truncate text-[11px] font-bold leading-4 tabular-nums text-foreground/50">
                        평가 {fmtInt(evaluated)}
                      </p>
                    </SummaryCell>
                  </div>

                  <div className="min-w-0">
                    <p className="mb-1 text-[11px] font-black text-foreground/80">보유종목</p>
                    {positions.length ? (
                      <ul className="space-y-1">
                        {positions.map((row, index) => (
                          <li key={`${row.symbol}-${index}`} className="rounded-lg bg-secondary px-2 py-1.5">
                            <div className="flex min-w-0 items-center justify-between gap-2">
                              <span className="min-w-0 truncate text-[11px] font-black text-foreground">
                                {row.symbol}{row.side ? ` · ${row.side}` : ''}
                              </span>
                              <span className="shrink-0 text-[11px] font-black tabular-nums text-foreground">
                                {fmtInt(row.quantity)}{provider === 'toss' || provider === 'kiwoom' ? '주' : ''}
                              </span>
                            </div>
                            <div className="mt-0.5 flex min-w-0 items-center justify-between gap-2 text-[10px] font-semibold tabular-nums text-muted-foreground">
                              <span className="min-w-0 truncate">평단 {fmtPrice(row.averageEntryPrice)}</span>
                              <span className="min-w-0 truncate text-right">현재 {fmtPrice(row.currentPrice)}</span>
                            </div>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="rounded-lg bg-secondary px-2 py-2 text-[11px] font-semibold text-muted-foreground">
                        {snapshot.connected ? '보유종목 없음' : '조회되면 여기에 표시됩니다.'}
                      </p>
                    )}
                  </div>
                </section>
              ) : null}

              <p className="text-[10px] leading-4 text-muted-foreground/70">
                키는 서버 암호화 저장소(Vault)에만 보관되고 화면에 다시 표시되지 않습니다. 조회 전용이며 주문·출금은 하지 않습니다.
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default AccountLinkModalHost;
