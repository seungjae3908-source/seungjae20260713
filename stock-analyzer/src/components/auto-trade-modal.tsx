import { useCallback, useEffect, useMemo, useState } from 'react';
import { Activity, Coins, LineChart, Loader2, TrendingUp, Wallet } from 'lucide-react';
import { authorizedFetch } from '@/lib/auth-fetch';
import { ModalHeader } from '@/components/ui/modal-header';
import { SaveConfirmDialog } from '@/components/ui/save-confirm-dialog';
import {
  closeAutoTradeModal,
  selectAutoTradeMarket,
  useAutoTradeModal,
  type AutoTradeMarket,
} from '@/lib/auto-trade-modal';
import { recommendAutoTradeLimits, type RecommendedMarketKey } from '@/lib/auto-trade-recommendation';

type MarketDef = {
  id: AutoTradeMarket;
  title: string;
  subtitle: string;
  capitalKey: RecommendedMarketKey;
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
  enabledStrategies?: string[];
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
        <span className="truncate text-[11px] font-bold text-foreground/80">{label}</span>
        {hint ? <span className="shrink-0 text-[9px] font-extrabold text-muted-foreground">{hint}</span> : null}
      </span>
      <span className="mt-0.5 flex items-center gap-1 rounded-xl border border-card-border bg-background px-2 focus-within:border-amber-400/60">
        <input
          type="text"
          inputMode="decimal"
          autoComplete="off"
          spellCheck={false}
          value={value}
          onChange={(event) => onChange(event.currentTarget.value)}
          className="h-9 min-w-0 flex-1 bg-transparent text-sm font-extrabold tabular-nums text-foreground outline-none"
        />
        <span className="shrink-0 text-[10px] font-extrabold text-muted-foreground">{suffix}</span>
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
  // 저장 성공 시 공통 알림 팝업("저장되었습니다." + [확인])을 띄운다.
  const [savedNotice, setSavedNotice] = useState(false);
  // 저장이 '즉시정지'로 막혔을 때만 해제 버튼을 보여준다(사용자가 스스로 빠져나올 수 있게).
  const [needsResume, setNeedsResume] = useState(false);
  /** 총금액 단일 입력 — 여기만 넣으면 4시장 투입자본·한도가 추천값으로 채워지고 저장된다. */
  const [totalInput, setTotalInput] = useState('');

  const load = useCallback(async () => {
    setBusy('load');
    setMessage(null);
    // 네트워크가 끊기거나 요청이 중단(ERR_ABORTED)돼도 조용히 포기하지 않고 다시 시도한다.
    // 예전에는 팝업을 연 직후 시장을 누르면 요청이 끊겨 '불러오지 못했습니다'로 끝났다.
    // 서버가 간헐적으로 아주 느릴 때(수십 초~2분) 한 번의 요청에 화면이 묶이지 않도록
    // 시도마다 6초 타임아웃을 두고 짧게 여러 번 재시도한다. 성공하는 즉시 폼을 채운다.
    let lastError = '';
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      try {
        const response = await authorizedFetch('/api/trade-automation/policy-limits', {
          headers: { accept: 'application/json' }, cache: 'no-store', signal: controller.signal,
        });
        const payload = (await response.json().catch(() => ({}))) as Status & { error?: string };
        if (response.ok && payload.policy) {
          setStatus(payload);
          setMessage(null);
          setBusy(null);
          return;
        }
        lastError = payload.error ?? `HTTP ${response.status}`;
      } catch (error) {
        lastError = error instanceof Error ? error.message : 'NETWORK_FAILED';
      } finally {
        clearTimeout(timer);
      }
      await new Promise((resolve) => setTimeout(resolve, 700));
      if (attempt === 2) setMessage({ kind: 'error', text: '설정을 불러오는 중입니다. 잠시만 기다려 주세요.' });
    }
    setStatus(null);
    setMessage({ kind: 'error', text: `자동매매 설정을 불러오지 못했습니다${lastError ? ` (${lastError})` : ''}. 잠시 후 다시 열어 주세요.` });
    setBusy(null);
  }, []);

  useEffect(() => {
    if (!modal.open) return;
    setDraft(EMPTY_DRAFT);
    setTotalInput('');
    setMessage(null);
    void load();
  }, [modal.open, load]);

  useEffect(() => {
    if (!modal.open || !status?.policy) return;
    const total = status.policy.totalCapitalKrw;
    // 불러오는 동안 사용자가 이미 입력한 값은 덮어쓰지 않는다.
    if (typeof total === 'number' && Number.isFinite(total)) {
      setTotalInput((current) => (current.trim() === '' ? String(total) : current));
    }
  }, [modal.open, status]);

  useEffect(() => {
    if (!market) return;
    setDraft(draftFrom(status?.policy, market));
  }, [market, status]);

  /** 코인선물 엔진 운용자본을 환경설정의 코인선물 투입자본(원→USDT 환산)과 연결한다. */
  const syncGridCapital = useCallback(async (futuresKrw: number | undefined): Promise<string> => {
    if (typeof futuresKrw !== 'number' || !Number.isFinite(futuresKrw) || futuresKrw <= 0) return '';
    try {
      const response = await authorizedFetch('/api/grid-auto-trade/capital', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ capitalKrw: Math.round(futuresKrw) }),
      });
      const payload = (await response.json().catch(() => ({}))) as { ok?: boolean; warning?: string | null; config?: { capitalUsdt?: number | null } };
      if (!response.ok || payload.ok === false) return ' 코인선물 엔진 자본 연동은 실패했습니다(설정은 저장됨).';
      if (payload.warning === 'FX_UNAVAILABLE' || payload.config?.capitalUsdt == null) {
        return ' 코인선물 엔진 자본 연동은 환율 조회 실패로 보류됐습니다.';
      }
      return ` 코인선물 엔진 운용자본 ${Number(payload.config.capitalUsdt).toFixed(2)} USDT 연동 완료.`;
    } catch {
      return ' 코인선물 엔진 자본 연동은 실패했습니다(설정은 저장됨).';
    }
  }, []);

  const maxLeverage = useMemo(() => {
    if (typeof status?.maximumBitgetLeverage === 'number') return status.maximumBitgetLeverage;
    const current = status?.policy?.bitgetLeverage;
    return typeof current === 'number' && current > 1 ? current : 3;
  }, [status]);

  /** 총금액 입력에 따른 4시장 추천 미리보기(범위 밖이면 null → '—' 표시, 0 으로 지어내지 않음). */
  const recommendation = useMemo(() => {
    const digits = totalInput.trim().replace(/[,\s]/g, '');
    const total = /^\d+$/.test(digits) ? Number(digits) : Number.NaN;
    if (!Number.isFinite(total) || total < 10_000 || total > 10_000_000_000) return null;
    return recommendAutoTradeLimits(total, maxLeverage);
  }, [totalInput, maxLeverage]);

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
      const gridNote = market.capitalKey === 'crypto_futures'
        ? await syncGridCapital(Number(payload.policy?.maxAssetClassKrw?.crypto_futures))
        : '';
      // 서버가 값을 조정했다면 조용히 넘기지 않고 화면에 그대로 알린다.
      const appliedCapital = payload.policy?.maxAssetClassKrw?.[market.capitalKey];
      const requestedCapital = rawCapital ? Number(rawCapital) : null;
      const clampNote = requestedCapital != null && typeof appliedCapital === 'number' && appliedCapital !== requestedCapital
        ? ` 요청한 ${requestedCapital.toLocaleString('ko-KR')}원은 이 계정의 시장 투입자본 상한(최대 100만원·총자본 이내) 때문에 ${appliedCapital.toLocaleString('ko-KR')}원으로 저장되었습니다.`
        : '';
      if (typeof appliedCapital === 'number') {
        setDraft((current) => ({ ...current, capital: String(appliedCapital) }));
      }
      const capitalNote = typeof payload.policy?.totalCapitalKrw === 'number' && numbers.maxOrderKrw != null
        && numbers.maxOrderKrw > payload.policy.totalCapitalKrw * 0.2
        ? ' 1회 주문 한도가 자본의 20%를 넘습니다. 손절 한 번에 하루 한도를 넘길 수 있어 10% 이하를 권장합니다.'
        : '';
      setMessage({ kind: 'ok', text: `${market.title} 설정을 저장했습니다.${clampNote}${capitalNote}${gridNote}` });
      setSavedNotice(true);
    } catch {
      setMessage({ kind: 'error', text: '저장 요청이 실패했습니다.' });
    } finally {
      setBusy(null);
    }
  }, [market, status, draft, maxLeverage, syncGridCapital]);

  /**
   * 총금액 하나만 입력 → 4시장 투입자본과 한도를 추천값으로 채워 한 번에 저장.
   * 자동매매 ON/OFF와 실거래 스위치는 서버가 그대로 보존한다.
   */
  const saveRecommended = useCallback(async () => {
    const policy = status?.policy;
    if (!policy) {
      setMessage({ kind: 'error', text: '설정을 불러온 뒤 저장할 수 있습니다.' });
      return;
    }
    const digits = totalInput.trim().replace(/[,\s]/g, '');
    if (!/^\d+$/.test(digits)) {
      setMessage({ kind: 'error', text: '총금액은 숫자만 입력할 수 있습니다.' });
      return;
    }
    const total = Number(digits);
    if (!Number.isFinite(total) || total < 10_000 || total > 10_000_000_000) {
      setMessage({ kind: 'error', text: '총금액은 10,000원 ~ 10,000,000,000원 범위로 입력해 주세요.' });
      return;
    }
    const rec = recommendAutoTradeLimits(total, maxLeverage);
    const leverage = Math.max(1, Math.min(rec.bitgetLeverage, maxLeverage));
    setBusy('save');
    setMessage(null);
    try {
      const response = await authorizedFetch('/api/trade-automation/policy', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...policy,
          totalCapitalKrw: rec.totalCapitalKrw,
          maxOrderKrw: rec.maxOrderKrw,
          dailyLossLimitPercent: rec.dailyLossLimitPercent,
          maxAssetPercent: rec.maxAssetPercent,
          maxOpenPositions: rec.maxOpenPositions,
          maxDailyOrders: rec.maxDailyOrders,
          maxConsecutiveLosses: rec.maxConsecutiveLosses,
          bitgetLeverage: leverage,
          enabledStrategies: Array.isArray(policy.enabledStrategies) && policy.enabledStrategies.length > 0
            ? policy.enabledStrategies
            : rec.enabledStrategies,
          maxAssetClassKrw: { ...(policy.maxAssetClassKrw ?? {}), ...rec.maxAssetClassKrw },
          confirmation: { acknowledged: true },
        }),
      });
      const payload = (await response.json().catch(() => ({}))) as Status & { error?: string };
      if (!response.ok || !payload.policy) {
        const code = payload.error ?? String(response.status);
        const hint = code === 'MEMBER_TRADING_RESUME_REQUIRED'
          ? '즉시정지가 걸려 있어 저장할 수 없습니다. 자동매매 화면에서 [즉시정지 해제] 후 다시 저장해 주세요.'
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
      const savedTotal = Number(payload.policy.totalCapitalKrw ?? rec.totalCapitalKrw);
      setTotalInput(String(savedTotal));
      const gridNote = await syncGridCapital(Number(payload.policy.maxAssetClassKrw?.crypto_futures));
      setMessage({
        kind: 'ok',
        text: '총금액에 맞춰 4시장 투입자본과 한도를 추천값으로 저장했습니다. 자동매매 ON/OFF·실거래 스위치는 바뀌지 않았습니다.'
          + `${gridNote} 이제 매매일지 칸의 [작동] 버튼만 누르면 됩니다.`,
      });
      setSavedNotice(true);
    } catch {
      setMessage({ kind: 'error', text: '저장 요청이 실패했습니다.' });
    } finally {
      setBusy(null);
    }
  }, [status, totalInput, maxLeverage, syncGridCapital]);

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
      const refreshed = await authorizedFetch('/api/trade-automation/policy-limits', { cache: 'no-store' });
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
      className="fixed inset-0 z-[80] flex items-center justify-center bg-black/60 p-3 backdrop-blur-[2px] sm:p-6"
      role="presentation"
      onMouseDown={(event) => { if (event.target === event.currentTarget) closeAutoTradeModal(); }}
      data-testid="auto-trade-overlay"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="자동매매 설정"
        className="flex max-h-[90vh] w-full max-w-[420px] min-w-0 flex-col overflow-hidden rounded-[22px] border border-card-border bg-card shadow-[0_28px_80px_-18px_rgba(15,23,42,0.35)]"
        data-testid="auto-trade-modal"
      >
        <ModalHeader
          eyebrow="AUTO TRADE"
          title={market ? market.title : '자동매매'}
          // 뒤로가기: 시장 선택 → 시장 목록. 목록에서 뒤로가기 → 팝업 닫기.
          onBack={() => { setMessage(null); if (market) { selectAutoTradeMarket(null); return; } closeAutoTradeModal(); }}
          backLabel={market ? '시장 선택으로 돌아가기' : '자동매매 설정 닫기'}
          backTestId="auto-trade-back"
          onClose={closeAutoTradeModal}
          closeLabel="자동매매 설정 닫기"
          closeTestId="auto-trade-close"
        />

        <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto px-4 py-3">
          {!market ? (
            <>
              {/* 총금액 단일 입력 — 여기만 넣고 저장하면 4시장 투입자본·한도가 추천값으로 설정된다. */}
              <div className="rounded-2xl border border-amber-400/40 bg-amber-400/5 p-3" data-testid="auto-trade-total-card">
                <p className="text-center text-[12px] font-black text-foreground">총금액</p>
                <span className="mt-1 flex items-center gap-1 rounded-xl border border-card-border bg-background px-2 focus-within:border-amber-400/60">
                  <input
                    type="text"
                    inputMode="decimal"
                    autoComplete="off"
                    spellCheck={false}
                    value={totalInput}
                    placeholder="예: 1000000"
                    onChange={(event) => { setTotalInput(event.currentTarget.value); setMessage(null); }}
                    data-testid="auto-trade-total-input"
                    className="h-11 min-w-0 flex-1 bg-transparent text-center text-base font-black tabular-nums text-foreground outline-none placeholder:text-muted-foreground/50"
                  />
                  <span className="shrink-0 text-[11px] font-extrabold text-muted-foreground">원</span>
                </span>
                <div className="mt-2 grid grid-cols-2 gap-1.5">
                  {MARKETS.map((row) => (
                    <div
                      key={row.id}
                      data-testid={`auto-trade-recommended-${row.id}`}
                      className="rounded-xl border border-card-border bg-card px-2 py-1.5 text-center"
                    >
                      <p className="text-[10px] font-extrabold text-muted-foreground">{row.title} 투입자본</p>
                      <p className="text-[12px] font-black tabular-nums text-foreground">
                        {recommendation ? `${recommendation.maxAssetClassKrw[row.capitalKey].toLocaleString('ko-KR')}원` : '—'}
                      </p>
                    </div>
                  ))}
                </div>
                <p className="mt-1.5 text-center text-[10px] leading-4 text-muted-foreground">
                  총금액만 넣고 [추천값으로 저장]을 누르면 4시장 투입자본·한도가 한 번에 설정됩니다.
                  {recommendation ? ` 1회 주문한도 ${recommendation.maxOrderKrw.toLocaleString('ko-KR')}원 · 일일 손실 ${recommendation.dailyLossLimitPercent}% · 종목 최대비중 ${recommendation.maxAssetPercent}% · 동시 보유 ${recommendation.maxOpenPositions}종목 · 코인선물 ${Math.min(recommendation.bitgetLeverage, maxLeverage)}배` : ''}
                </p>
                <button
                  type="button"
                  disabled={busy === 'save' || !status?.policy || recommendation == null}
                  onClick={() => void saveRecommended()}
                  data-testid="auto-trade-recommend-save"
                  className="mt-2 flex min-h-10 w-full items-center justify-center rounded-xl bg-amber-400 text-xs font-extrabold text-black disabled:opacity-40"
                >
                  {busy === 'save' ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : '추천값으로 저장'}
                </button>
              </div>
              {message ? (
                <p
                  className={`rounded-xl p-2 text-center text-[11px] font-bold ${message.kind === 'ok' ? 'bg-emerald-500/10 text-emerald-500' : 'bg-destructive/10 text-destructive'}`}
                  data-testid="auto-trade-message"
                >
                  {message.text}
                </p>
              ) : null}
              <p className="text-center text-[11px] font-bold text-muted-foreground">
                시장별 세부 값 직접 고치기 (선택). 시장마다 투입자본이 따로 저장됩니다.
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
                      className="flex w-full items-center gap-3 rounded-2xl border border-card-border bg-card p-3 text-left transition hover:border-amber-400/45 hover:bg-secondary active:scale-[0.99]"
                    >
                      <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-amber-400/25 bg-amber-400/10 text-amber-300">
                        <Icon className="h-5 w-5" aria-hidden />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-sm font-black text-foreground">{row.title}</span>
                        <span className="mt-0.5 block truncate text-[11px] font-semibold text-muted-foreground">{row.subtitle}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
              <p className="rounded-xl bg-secondary/60 p-2 text-[10px] leading-4 text-muted-foreground">
                이 팝업은 금액·위험·규모 값만 저장합니다. 자동매매 ON/OFF와 실거래 스위치는 바뀌지 않습니다.
              </p>
            </>
          ) : busy === 'load' && !status ? (
            <div className="flex items-center justify-center gap-2 py-10 text-[11px] font-bold text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> 설정을 불러오는 중입니다
            </div>
          ) : !status?.policy ? (
            <p className="rounded-xl bg-destructive/10 p-2 text-[11px] font-bold text-destructive">
              {message?.text ?? '설정을 불러오지 못했습니다.'}
            </p>
          ) : (
            <>
              <div className="rounded-2xl border border-card-border bg-secondary/60 p-2.5">
                <p className="text-center text-[10px] font-extrabold text-amber-400/80">{market.title} 전용 · 시장별 저장</p>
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

              <div className="rounded-2xl border border-card-border bg-secondary/60 p-2.5">
                <p className="text-center text-[10px] font-extrabold text-muted-foreground">전 시장 공통</p>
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
                  <p className="text-center text-[10px] font-extrabold text-amber-300">코인선물 전용</p>
                  <div className="mt-1.5">
                    <Row label="코인 선물 배율" hint={`최대 ${maxLeverage}배`} value={draft.bitgetLeverage} suffix="배"
                      onChange={(next) => { setDraft((c) => ({ ...c, bitgetLeverage: next })); setMessage(null); }} testId="auto-trade-leverage" />
                  </div>
                </div>
              ) : (
                <p className="rounded-xl bg-secondary/60 p-2 text-[10px] font-bold text-muted-foreground">
                  레버리지는 코인선물에서만 설정할 수 있습니다.
                </p>
              )}

              {message ? (
                <p
                  className={`rounded-xl p-2 text-[11px] font-bold ${message.kind === 'ok' ? 'bg-emerald-500/10 text-emerald-500' : 'bg-destructive/10 text-destructive'}`}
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
                  className="min-h-10 rounded-xl border border-card-border bg-card text-xs font-extrabold text-foreground disabled:opacity-40"
                >
                  되돌리기
                </button>
              </div>
            </>
          )}
        </div>
      </div>
      <SaveConfirmDialog open={savedNotice} onConfirm={() => setSavedNotice(false)} />
    </div>
  );
}
