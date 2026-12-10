import { useCallback, useEffect, useMemo, useState } from 'react';
import { Activity, ArrowLeft, Coins, LineChart, Loader2, TrendingUp, Wallet, X } from 'lucide-react';
import { authorizedFetch } from '@/lib/auth-fetch';
import {
  closeAutoTradeModal,
  selectAutoTradeMarket,
  useAutoTradeModal,
  type AutoTradeMarket,
} from '@/lib/auto-trade-modal';

type MarketDef = {
  id: AutoTradeMarket;
  title: string;
  subtitle: string;
  capitalKey: string;
  icon: typeof Activity;
  /** 레버리지 입력은 코인선물에서만 허용한다. */
  leverage: boolean;
};

const MARKETS: MarketDef[] = [
  { id: 'KR_STOCK', title: '국내주식', subtitle: '투입자본 · 위험 · 규모', capitalKey: 'domestic_stock', icon: LineChart, leverage: false },
  { id: 'US_STOCK', title: '해외주식', subtitle: '투입자본 · 위험 · 규모', capitalKey: 'us_stock', icon: TrendingUp, leverage: false },
  { id: 'CRYPTO_SPOT', title: '코인현물', subtitle: '투입자본 · 위험 · 규모', capitalKey: 'crypto_spot', icon: Coins, leverage: false },
  { id: 'CRYPTO_FUTURES', title: '코인선물', subtitle: '투입자본 · 위험 · 규모 · 레버리지', capitalKey: 'crypto_futures', icon: Activity, leverage: true },
];

type Policy = {
  mode?: string;
  automaticEnabled?: boolean;
  emergencyStopped?: boolean;
  newEntriesStopped?: boolean;
  marketEnabled?: Record<string, boolean>;
  totalCapitalKrw?: number;
  maxOrderKrw?: number;
  dailyLossLimitPercent?: number;
  maxAssetPercent?: number;
  maxOpenPositions?: number;
  maxDailyOrders?: number;
  maxConsecutiveLosses?: number;
  bitgetLeverage?: number;
  maxAssetClassKrw?: Record<string, number>;
};

type Status = { policy?: Policy; maximumBitgetLeverage?: number };

type Draft = {
  capital: string;
  maxOrderKrw: string;
  dailyLossLimitPercent: string;
  maxAssetPercent: string;
  maxConsecutiveLosses: string;
  maxOpenPositions: string;
  maxDailyOrders: string;
  bitgetLeverage: string;
};

const EMPTY_DRAFT: Draft = {
  capital: '',
  maxOrderKrw: '',
  dailyLossLimitPercent: '',
  maxAssetPercent: '',
  maxConsecutiveLosses: '',
  maxOpenPositions: '',
  maxDailyOrders: '',
  bitgetLeverage: '',
};

const text = (value: number | undefined) => (typeof value === 'number' && Number.isFinite(value) ? String(value) : '');

function draftFrom(policy: Policy | null | undefined, market: MarketDef): Draft {
  if (!policy) return EMPTY_DRAFT;
  return {
    capital: text(policy.maxAssetClassKrw?.[market.capitalKey]),
    maxOrderKrw: text(policy.maxOrderKrw),
    dailyLossLimitPercent: text(policy.dailyLossLimitPercent),
    maxAssetPercent: text(policy.maxAssetPercent),
    maxConsecutiveLosses: text(policy.maxConsecutiveLosses),
    maxOpenPositions: text(policy.maxOpenPositions),
    maxDailyOrders: text(policy.maxDailyOrders),
    bitgetLeverage: text(policy.bitgetLeverage),
  };
}

function Row({
  label, hint, value, suffix, onChange, testId,
}: {
  label: string; hint?: string; value: string; suffix: string;
  onChange: (next: string) => void; testId: string;
}) {
  return (
    <label className="block" data-testid={testId}>
      <span className="flex items-baseline justify-between gap-1">
        <span className="truncate text-[11px] font-bold text-white/80">{label}</span>
        {hint ? <span className="shrink-0 text-[9px] font-extrabold text-white/35">{hint}</span> : null}
      </span>
      <span className="mt-0.5 flex items-center gap-1 rounded-xl border border-white/10 bg-[#12161F] px-2 focus-within:border-amber-400/60">
        <input
          type="text"
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          value={value}
          onChange={(event) => onChange(event.currentTarget.value)}
          className="h-9 min-w-0 flex-1 bg-transparent text-sm font-extrabold tabular-nums text-white outline-none"
        />
        <span className="shrink-0 text-[10px] font-extrabold text-white/40">{suffix}</span>
      </span>
    </label>
  );
}

export function AutoTradeModalHost() {
  const modal = useAutoTradeModal();
  const market = useMemo(() => MARKETS.find((row) => row.id === modal.market) ?? null, [modal.market]);
  const [status, setStatus] = useState<Status | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [busy, setBusy] = useState<'load' | 'save' | null>(null);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  // 저장이 '즉시정지'로 막혔을 때만 해제 버튼을 보여준다(사용자가 스스로 빠져나올 수 있게).
  const [needsResume, setNeedsResume] = useState(false);

  const load = useCallback(async () => {
    setBusy('load');
    setMessage(null);
    try {
      const response = await authorizedFetch('/api/trade-automation/status', { headers: { accept: 'application/json' } });
      const payload = (await response.json().catch(() => ({}))) as Status & { error?: string };
      if (!response.ok || !payload.policy) {
        setStatus(null);
        setMessage({ kind: 'error', text: '자동매매 설정을 불러오지 못했습니다. 로그인 상태를 확인해 주세요.' });
        return;
      }
      setStatus(payload);
    } catch {
      setStatus(null);
      setMessage({ kind: 'error', text: '자동매매 설정을 불러오지 못했습니다.' });
    } finally {
      setBusy(null);
    }
  }, []);

  useEffect(() => {
    if (!modal.open) return;
    setDraft(EMPTY_DRAFT);
    setMessage(null);
    void load();
  }, [modal.open, load]);

  useEffect(() => {
    if (!market) return;
    setDraft(draftFrom(status?.policy, market));
  }, [market, status]);

  const maxLeverage = useMemo(() => {
    if (typeof status?.maximumBitgetLeverage === 'number') return status.maximumBitgetLeverage;
    const current = status?.policy?.bitgetLeverage;
    return typeof current === 'number' && current > 1 ? current : 3;
  }, [status]);

  const save = useCallback(async () => {
    if (!market || !status?.policy) {
      setMessage({ kind: 'error', text: '설정을 불러온 뒤 저장할 수 있습니다.' });
      return;
    }
    const policy = status.policy;
    const numbers: Record<string, number> = {};
    const entries: Array<[keyof Draft, string]> = [
      ['maxOrderKrw', '1회 주문한도'],
      ['dailyLossLimitPercent', '일일 손실한도'],
      ['maxAssetPercent', '종목 최대비중'],
      ['maxConsecutiveLosses', '연속 손실 차단'],
      ['maxOpenPositions', '동시 보유종목'],
      ['maxDailyOrders', '일일 최대 주문'],
    ];
    for (const [key, label] of entries) {
      const raw = draft[key].trim().replace(/[,\s]/g, '');
      if (!raw) continue;
      if (!/^\d+(\.\d+)?$/.test(raw)) {
        setMessage({ kind: 'error', text: `${label}은(는) 숫자만 입력할 수 있습니다.` });
        return;
      }
      numbers[key] = Number(raw);
    }
    let leverage: number | undefined;
    if (market.leverage) {
      const raw = draft.bitgetLeverage.trim().replace(/[,\s]/g, '');
      if (raw) {
        if (!/^\d+(\.\d+)?$/.test(raw)) {
          setMessage({ kind: 'error', text: '레버리지는 숫자만 입력할 수 있습니다.' });
          return;
        }
        leverage = Number(raw);
        if (leverage < 1 || leverage > maxLeverage) {
          setMessage({ kind: 'error', text: `레버리지는 1~${maxLeverage}배 사이만 저장됩니다.` });
          return;
        }
      }
    }
    const rawCapital = draft.capital.trim().replace(/[,\s]/g, '');
    if (rawCapital && !/^\d+$/.test(rawCapital)) {
      setMessage({ kind: 'error', text: '시장 투입자본은 숫자만 입력할 수 있습니다.' });
      return;
    }
    setBusy('save');
    setMessage(null);
    try {
      const response = await authorizedFetch('/api/trade-automation/policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...policy,
          ...numbers,
          ...(leverage == null ? {} : { bitgetLeverage: leverage }),
          maxAssetClassKrw: {
            ...(policy.maxAssetClassKrw ?? {}),
            ...(rawCapital ? { [market.capitalKey]: Number(rawCapital) } : {}),
          },
          confirmation: { acknowledged: true },
        }),
      });
      const payload = (await response.json().catch(() => ({}))) as Status & { error?: string };
      if (!response.ok || !payload.policy) {
        const code = payload.error ?? String(response.status);
        const hint = code === 'MEMBER_TRADING_RESUME_REQUIRED'
          ? '즉시정지가 걸려 있어 저장할 수 없습니다. 아래 [즉시정지 해제]를 누르면 해제 후 자동으로 다시 저장합니다.'
          : code === 'AUTOMATIC_TRADING_CONFIRMATION_REQUIRED'
            ? '실거래 시장을 켜려면 확인이 필요합니다. 잠시 후 다시 저장해 주세요.'
            : code === 'BITGET_LEVERAGE_ROLE_LIMIT'
              ? '레버리지가 이 계정의 허용 범위를 넘었습니다. 값을 낮춰 주세요.'
              : `저장하지 못했습니다 (${code})`;
        setNeedsResume(code === 'MEMBER_TRADING_RESUME_REQUIRED');
        setMessage({ kind: 'error', text: hint });
        return;
      }
      setNeedsResume(false);
      setStatus(payload);
      const capitalNote = typeof payload.policy?.totalCapitalKrw === 'number' && numbers.maxOrderKrw != null
        && numbers.maxOrderKrw > payload.policy.totalCapitalKrw * 0.2
        ? ' 1회 주문 한도가 자본의 20%를 넘습니다. 손절 한 번에 하루 한도를 넘길 수 있어 10% 이하를 권장합니다.'
        : '';
      setMessage({ kind: 'ok', text: `${market.title} 설정을 저장했습니다.${capitalNote}` });
    } catch {
      setMessage({ kind: 'error', text: '저장 요청이 실패했습니다.' });
    } finally {
      setBusy(null);
    }
  }, [market, status, draft, maxLeverage]);

  /** 즉시정지 해제 → 방금 입력값으로 다시 저장. */
  const resumeAndRetry = useCallback(async () => {
    setBusy('save');
    setMessage({ kind: 'error', text: '즉시정지를 해제하는 중입니다.' });
    try {
      const response = await authorizedFetch('/api/trade-automation/resume', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmation: 'RESUME_MEMBER_TRADING' }),
      });
      if (!response.ok) {
        setMessage({ kind: 'error', text: '즉시정지를 해제하지 못했습니다. 잠시 후 다시 시도해 주세요.' });
        return;
      }
      const refreshed = await authorizedFetch('/api/trade-automation/status', { cache: 'no-store' });
      const next = (await refreshed.json().catch(() => ({}))) as Status;
      if (next.policy) setStatus(next);
      setNeedsResume(false);
      setMessage({ kind: 'ok', text: '즉시정지를 해제했습니다. 이제 저장을 다시 눌러 주세요.' });
    } catch {
      setMessage({ kind: 'error', text: '즉시정지 해제 요청이 실패했습니다.' });
    } finally {
      setBusy(null);
    }
  }, []);

  if (!modal.open) return null;

  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/80 p-3 backdrop-blur-[2px] sm:p-6"
      role="presentation"
      onMouseDown={(event) => { if (event.target === event.currentTarget) closeAutoTradeModal(); }}
      data-testid="auto-trade-overlay"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="자동매매 설정"
        className="flex max-h-[90vh] w-full max-w-[420px] min-w-0 flex-col overflow-hidden rounded-[22px] border border-white/10 bg-[#0A0C11] shadow-[0_28px_80px_-18px_rgba(0,0,0,0.95)]"
        data-testid="auto-trade-modal"
      >
        <header className="flex shrink-0 items-center justify-between gap-2 border-b border-white/10 bg-[#101319] px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            {market ? (
              <button
                type="button"
                onClick={() => selectAutoTradeMarket(null)}
                aria-label="시장 선택으로 돌아가기"
                data-testid="auto-trade-back"
                className="flex h-9 w-9 items-center justify-center rounded-xl border border-white/10 bg-[#171B23] text-white/60"
              >
                <ArrowLeft className="h-4 w-4" aria-hidden />
              </button>
            ) : null}
            <div className="min-w-0">
              <p className="text-[10px] font-extrabold tracking-[0.22em] text-amber-400/70">AUTO TRADE</p>
              <h2 className="truncate text-lg font-black tracking-tight text-white">{market ? market.title : '자동매매'}</h2>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              // 시장을 고른 상태에서 X → 시장 선택 화면. 선택 화면에서 X → 팝업 닫기.
              if (market) { setMessage(null); selectAutoTradeMarket(null); return; }
              closeAutoTradeModal();
            }}
            aria-label="자동매매 설정 닫기"
            data-testid="auto-trade-close"
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-white/10 bg-[#171B23] text-white/60"
          >
            <X className="h-4 w-4" aria-hidden />
          </button>
        </header>

        <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto px-4 py-3">
          {!market ? (
            <>
              <p className="text-center text-[11px] font-bold text-white/45">
                설정할 시장을 선택하세요. 시장마다 투입자본이 따로 저장됩니다.
              </p>
              <div className="space-y-2">
                {MARKETS.map((row) => {
                  const Icon = row.icon;
                  return (
                    <button
                      key={row.id}
                      type="button"
                      onClick={() => selectAutoTradeMarket(row.id)}
                      data-testid={`auto-trade-tile-${row.id}`}
                      className="flex w-full items-center gap-3 rounded-2xl border border-white/10 bg-[#141822] p-3 text-left transition hover:border-amber-400/45 hover:bg-[#1A1F2B] active:scale-[0.99]"
                    >
                      <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-amber-400/25 bg-amber-400/10 text-amber-300">
                        <Icon className="h-5 w-5" aria-hidden />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-sm font-black text-white">{row.title}</span>
                        <span className="mt-0.5 block truncate text-[11px] font-semibold text-white/45">{row.subtitle}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
              <p className="rounded-xl bg-white/5 p-2 text-[10px] leading-4 text-white/45">
                이 팝업은 금액·위험·규모 값만 저장합니다. 자동매매 ON/OFF와 실거래 스위치는 바뀌지 않습니다.
              </p>
            </>
          ) : busy === 'load' && !status ? (
            <div className="flex items-center justify-center gap-2 py-10 text-[11px] font-bold text-white/50">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> 설정을 불러오는 중입니다
            </div>
          ) : !status?.policy ? (
            <p className="rounded-xl bg-destructive/10 p-2 text-[11px] font-bold text-destructive">
              {message?.text ?? '설정을 불러오지 못했습니다.'}
            </p>
          ) : (
            <>
              <div className="rounded-2xl border border-white/10 bg-white/5 p-2.5">
                <p className="text-[10px] font-extrabold text-amber-400/80">{market.title} 전용 · 시장별 저장</p>
                <div className="mt-1.5">
                  <Row
                    label={`${market.title} 투입자본`}
                    hint="시장별"
                    value={draft.capital}
                    suffix="원"
                    onChange={(next) => {
                      // 총자본을 넣으면 1회 주문금액을 자본의 10%로 자동 산출한다(1만~50만원).
                      const digits = next.replace(/[^0-9]/g, '');
                      const capitalValue = digits ? Number(digits) : 0;
                      const suggested = capitalValue > 0
                        ? Math.min(500_000, Math.max(10_000, Math.round((capitalValue * 0.1) / 1_000) * 1_000))
                        : 0;
                      setDraft((current) => ({
                        ...current,
                        capital: next,
                        maxOrderKrw: suggested > 0 ? String(suggested) : current.maxOrderKrw,
                      }));
                      setMessage(null);
                    }}
                    testId="auto-trade-capital"
                  />
                </div>
              </div>

              <div className="rounded-2xl border border-white/10 bg-white/5 p-2.5">
                <p className="text-[10px] font-extrabold text-white/55">전 시장 공통</p>
                <div className="mt-1.5 grid grid-cols-1 gap-1.5">
                  <Row label="1회 주문한도 (자본의 10% 자동)" value={draft.maxOrderKrw} suffix="원"
                    onChange={(next) => { setDraft((c) => ({ ...c, maxOrderKrw: next })); setMessage(null); }} testId="auto-trade-max-order" />
                  <Row label="일일 손실한도" value={draft.dailyLossLimitPercent} suffix="%"
                    onChange={(next) => { setDraft((c) => ({ ...c, dailyLossLimitPercent: next })); setMessage(null); }} testId="auto-trade-daily-loss" />
                  <Row label="종목 최대비중" value={draft.maxAssetPercent} suffix="%"
                    onChange={(next) => { setDraft((c) => ({ ...c, maxAssetPercent: next })); setMessage(null); }} testId="auto-trade-max-asset" />
                  <Row label="연속 손실 차단" value={draft.maxConsecutiveLosses} suffix="회"
                    onChange={(next) => { setDraft((c) => ({ ...c, maxConsecutiveLosses: next })); setMessage(null); }} testId="auto-trade-consecutive" />
                  <Row label="동시 보유종목" value={draft.maxOpenPositions} suffix="종목"
                    onChange={(next) => { setDraft((c) => ({ ...c, maxOpenPositions: next })); setMessage(null); }} testId="auto-trade-open-positions" />
                  <Row label="일일 최대 주문" hint="0 = 제한 없음" value={draft.maxDailyOrders} suffix="건"
                    onChange={(next) => { setDraft((c) => ({ ...c, maxDailyOrders: next })); setMessage(null); }} testId="auto-trade-daily-orders" />
                </div>
              </div>

              {market.leverage ? (
                <div className="rounded-2xl border border-amber-400/25 bg-amber-400/5 p-2.5" data-testid="auto-trade-leverage-box">
                  <p className="text-[10px] font-extrabold text-amber-300">코인선물 전용</p>
                  <div className="mt-1.5">
                    <Row label="코인 선물 배율" hint={`최대 ${maxLeverage}배`} value={draft.bitgetLeverage} suffix="배"
                      onChange={(next) => { setDraft((c) => ({ ...c, bitgetLeverage: next })); setMessage(null); }} testId="auto-trade-leverage" />
                  </div>
                </div>
              ) : (
                <p className="rounded-xl bg-white/5 p-2 text-[10px] font-bold text-white/35">
                  레버리지는 코인선물에서만 설정할 수 있습니다.
                </p>
              )}

              {message ? (
                <p
                  className={`rounded-xl p-2 text-[11px] font-bold ${message.kind === 'ok' ? 'bg-emerald-500/10 text-emerald-400' : 'bg-destructive/10 text-destructive'}`}
                  data-testid="auto-trade-message"
                >
                  {message.text}
                </p>
              ) : null}

              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  disabled={busy === 'save'}
                  onClick={() => void save()}
                  data-testid="auto-trade-save"
                  className="flex min-h-10 items-center justify-center rounded-xl bg-amber-400 text-xs font-extrabold text-black disabled:opacity-40"
                >
                  {busy === 'save' ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : '저장'}
                </button>
                {needsResume ? (
                  <button
                    type="button"
                    disabled={busy === 'save'}
                    onClick={() => void resumeAndRetry()}
                    data-testid="auto-trade-resume"
                    className="col-span-2 mt-1 min-h-10 rounded-xl border border-amber-500/60 bg-amber-100 text-xs font-extrabold text-amber-900 disabled:opacity-40"
                  >
                    즉시정지 해제
                  </button>
                ) : null}
                <button
                  type="button"
                  disabled={busy === 'save'}
                  onClick={() => { setDraft(draftFrom(status?.policy, market)); setMessage(null); }}
                  data-testid="auto-trade-reset"
                  className="min-h-10 rounded-xl border border-white/10 bg-[#141822] text-xs font-extrabold text-white/70 disabled:opacity-40"
                >
                  되돌리기
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
