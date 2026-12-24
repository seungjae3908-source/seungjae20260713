import { useCallback, useEffect, useMemo, useState } from 'react';
import { Activity, Coins, LineChart, Loader2, TrendingUp } from 'lucide-react';
import { authorizedFetch } from '@/lib/auth-fetch';
import { openSettingsModal } from '@/lib/settings-modal';
import { ModalHeader } from '@/components/ui/modal-header';
import { SaveConfirmDialog } from '@/components/ui/save-confirm-dialog';
import {
  closeAutoTradeModal,
  selectAutoTradeMarket,
  useAutoTradeModal,
  type AutoTradeMarket,
} from '@/lib/auto-trade-modal';
import {
  buildMarketCapitalPlan,
  CAPITAL_STEP_KRW,
  MEMBER_TOTAL_CAPITAL_CAP_KRW,
  MARKET_CAPITAL_MIN_KRW,
  marketCapitalMaxKrw,
  type RecommendedMarketKey,
} from '@/lib/auto-trade-recommendation';
import { useAuth } from '@/lib/auth';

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
  { id: 'KR_STOCK', title: '국내주식', subtitle: '총금액 입력 → 자동 운용', capitalKey: 'domestic_stock', icon: LineChart, leverage: false },
  { id: 'US_STOCK', title: '해외주식', subtitle: '총금액 입력 → 자동 운용', capitalKey: 'us_stock', icon: TrendingUp, leverage: false },
  { id: 'CRYPTO_SPOT', title: '코인현물', subtitle: '총금액 입력 → 자동 운용', capitalKey: 'crypto_spot', icon: Coins, leverage: false },
  { id: 'CRYPTO_FUTURES', title: '코인선물', subtitle: '총금액 입력 → 자동 운용 · 레버리지', capitalKey: 'crypto_futures', icon: Activity, leverage: true },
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
  takeProfitPercent?: number;
  stopLossPercent?: number;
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
  takeProfitPercent: string;
  stopLossPercent: string;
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
  takeProfitPercent: '',
  stopLossPercent: '',
};

const text = (value: number | undefined) => (typeof value === 'number' && Number.isFinite(value) ? String(value) : '');

/** 팝업을 다시 열 때 저장값을 즉시 보여주기 위한 마지막 성공 응답(읽기 전용 캐시). */
let cachedStatus: Status | null = null;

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
    takeProfitPercent: text(policy.takeProfitPercent ?? 4),
    stopLossPercent: text(policy.stopLossPercent ?? 2),
  };
}

function readDigits(raw: string): number | null {
  const digits = raw.trim().replace(/[,\s]/g, '');
  if (!/^\d+$/.test(digits)) return null;
  const value = Number(digits);
  return Number.isFinite(value) ? value : null;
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
  const auth = useAuth();
  // 총 운영금액 규칙: 회원은 총 50만원 상한, 관리자는 1만원 단위 제한 없음.
  const isAdmin = auth.isAdmin === true;
  const maxCapitalKrw = marketCapitalMaxKrw(isAdmin);
  const market = useMemo(() => MARKETS.find((row) => row.id === modal.market) ?? null, [modal.market]);
  const [status, setStatus] = useState<Status | null>(() => cachedStatus);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [busy, setBusy] = useState<'load' | 'save' | null>(null);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  // 저장 성공 시 공통 알림 팝업("저장되었습니다." + [확인])을 띄운다.
  const [savedNotice, setSavedNotice] = useState(false);
  // 저장이 '즉시정지'로 막혔을 때만 해제 버튼을 보여준다(사용자가 스스로 빠져나올 수 있게).
  const [needsResume, setNeedsResume] = useState(false);
  /** 세부 값(주문한도·손실한도·배율 등)을 사용자가 직접 고쳤는지. 고치지 않았으면 총금액 기준 자동값을 쓴다. */
  const [detailsDirty, setDetailsDirty] = useState(false);

  const load = useCallback(async () => {
    setBusy('load');
    setMessage(null);
    // 캐시가 있으면 화면은 즉시 그대로 보여주고, 조용히 최신값으로 맞춘다.
    // 서버가 간헐적으로 느릴 때를 대비해 짧은 타임아웃으로 여러 번 재시도하되,
    // 캐시가 있으면 실패해도 입력 화면을 막지 않는다.
    let lastError = '';
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      try {
        const response = await authorizedFetch('/api/trade-automation/policy-limits', {
          headers: { accept: 'application/json' }, cache: 'no-store', signal: controller.signal,
        });
        const payload = (await response.json().catch(() => ({}))) as Status & { error?: string };
        if (response.ok && payload.policy) {
          cachedStatus = payload;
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
      await new Promise((resolve) => setTimeout(resolve, 600));
      if (attempt === 1 && !cachedStatus) setMessage({ kind: 'error', text: '설정을 불러오는 중입니다. 잠시만 기다려 주세요.' });
    }
    if (!cachedStatus) {
      setStatus(null);
      setMessage({ kind: 'error', text: `자동매매 설정을 불러오지 못했습니다${lastError ? ` (${lastError})` : ''}. 잠시 후 다시 열어 주세요.` });
    }
    setBusy(null);
  }, []);

  useEffect(() => {
    if (!modal.open) return;
    setDetailsDirty(false);
    setMessage(null);
    if (cachedStatus) setStatus(cachedStatus);
    void load();
  }, [modal.open, load]);

  useEffect(() => {
    if (!modal.open || !market) return;
    setDraft(draftFrom(status?.policy, market));
  }, [modal.open, market, status]);

  /** 코인선물 엔진 운용자본을 환경설정의 코인선물 투입자본(원→USDT 환산)과 연결한다. */
  const syncGridCapital = useCallback(async (futuresKrw: number | undefined, leverage?: number, takeProfitPercent?: number, stopLossPercent?: number): Promise<string> => {
    if (typeof futuresKrw !== 'number' || !Number.isFinite(futuresKrw) || futuresKrw <= 0) return '';
    try {
      const response = await authorizedFetch('/api/grid-auto-trade/capital', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          capitalKrw: Math.round(futuresKrw),
          ...(typeof leverage === 'number' && Number.isFinite(leverage) && leverage > 0 ? { leverage: Math.round(leverage) } : {}),
          ...(typeof takeProfitPercent === 'number' && Number.isFinite(takeProfitPercent) && takeProfitPercent > 0 ? { takeProfitPercent } : {}),
          ...(typeof stopLossPercent === 'number' && Number.isFinite(stopLossPercent) && stopLossPercent > 0 ? { stopLossPercent } : {}),
        }),
      });
      const payload = (await response.json().catch(() => ({}))) as { ok?: boolean; warning?: string | null; config?: { capitalUsdt?: number | null } };
      if (!response.ok || payload.ok === false) return ' 코인선물 엔진 자본 연동은 실패했습니다(설정은 저장됨).';
      if (payload.warning === 'FX_UNAVAILABLE' || payload.config?.capitalUsdt == null) {
        return ' 코인선물 엔진 자본 연동은 환율 조회 실패로 보류됐습니다.';
      }
      return ` 코인선물 엔진 운용자본 ${Number(payload.config.capitalUsdt).toFixed(2)} USDT${typeof leverage === 'number' && leverage > 0 ? ` · ${Math.round(leverage)}배` : ''} 연동 완료.`;
    } catch {
      return ' 코인선물 엔진 자본 연동은 실패했습니다(설정은 저장됨).';
    }
  }, []);

  const maxLeverage = useMemo(() => {
    if (typeof status?.maximumBitgetLeverage === 'number') return status.maximumBitgetLeverage;
    const current = status?.policy?.bitgetLeverage;
    return typeof current === 'number' && current > 1 ? current : 3;
  }, [status]);

  /** 입력한 총금액으로 이 시장이 자동 운용될 때의 한도 미리보기(범위 밖이면 null → '—' 표시). */
  const plan = useMemo(() => {
    if (!market) return null;
    const capital = readDigits(draft.capital);
    if (capital == null || capital < MARKET_CAPITAL_MIN_KRW || capital > maxCapitalKrw) return null;
    return buildMarketCapitalPlan({
      currentClassLimits: status?.policy?.maxAssetClassKrw,
      capitalKey: market.capitalKey,
      capitalKrw: capital,
      maxLeverage,
      admin: isAdmin,
    });
  }, [market, draft.capital, status, maxLeverage, maxCapitalKrw, isAdmin]);

  /** 총금액을 바꾸면(세부 값을 직접 고친 적이 없을 때) 한도 입력칸도 자동값으로 맞춰 보여준다. */
  const onCapitalChange = useCallback((next: string) => {
    setMessage(null);
    setDraft((current) => {
      if (detailsDirty || !market) return { ...current, capital: next };
      const capital = readDigits(next);
      if (capital == null || capital < MARKET_CAPITAL_MIN_KRW || capital > maxCapitalKrw) {
        return { ...current, capital: next };
      }
      const nextPlan = buildMarketCapitalPlan({
        currentClassLimits: status?.policy?.maxAssetClassKrw,
        capitalKey: market.capitalKey,
        capitalKrw: capital,
        maxLeverage,
        admin: isAdmin,
      });
      return {
        ...current,
        capital: next,
        maxOrderKrw: String(nextPlan.maxOrderKrw),
        dailyLossLimitPercent: String(nextPlan.dailyLossLimitPercent),
        maxAssetPercent: String(nextPlan.maxAssetPercent),
        maxConsecutiveLosses: String(nextPlan.maxConsecutiveLosses),
        maxOpenPositions: String(nextPlan.maxOpenPositions),
        maxDailyOrders: String(nextPlan.maxDailyOrders),
        bitgetLeverage: String(nextPlan.bitgetLeverage),
        takeProfitPercent: String(nextPlan.takeProfitPercent),
        stopLossPercent: String(nextPlan.stopLossPercent),
      };
    });
  }, [detailsDirty, market, status, maxLeverage, maxCapitalKrw, isAdmin]);

  /** 추천 버튼 — 총금액 기준 추천값(한도·배율·익절/손절)을 입력칸에 자동으로 채운다. */
  const recommend = useCallback(() => {
    if (!market) return;
    const savedCapital = Number(status?.policy?.maxAssetClassKrw?.[market.capitalKey]);
    const entered = readDigits(draft.capital);
    const baseCapital = entered != null && entered >= MARKET_CAPITAL_MIN_KRW && entered <= maxCapitalKrw
      ? entered
      : Number.isFinite(savedCapital) && savedCapital >= MARKET_CAPITAL_MIN_KRW && savedCapital <= maxCapitalKrw
        ? Math.round(savedCapital)
        : 100_000;
    const nextPlan = buildMarketCapitalPlan({
      currentClassLimits: status?.policy?.maxAssetClassKrw,
      capitalKey: market.capitalKey,
      capitalKrw: baseCapital,
      maxLeverage,
      admin: isAdmin,
    });
    setDraft((current) => ({
      ...current,
      capital: String(baseCapital),
      maxOrderKrw: String(nextPlan.maxOrderKrw),
      dailyLossLimitPercent: String(nextPlan.dailyLossLimitPercent),
      maxAssetPercent: String(nextPlan.maxAssetPercent),
      maxConsecutiveLosses: String(nextPlan.maxConsecutiveLosses),
      maxOpenPositions: String(nextPlan.maxOpenPositions),
      maxDailyOrders: String(nextPlan.maxDailyOrders),
      bitgetLeverage: String(nextPlan.bitgetLeverage),
      takeProfitPercent: String(nextPlan.takeProfitPercent),
      stopLossPercent: String(nextPlan.stopLossPercent),
    }));
    setDetailsDirty(true);
    setMessage({ kind: 'ok', text: '추천값을 입력했습니다. 저장을 누르면 적용됩니다.' });
  }, [market, draft.capital, status, maxCapitalKrw, maxLeverage, isAdmin]);

  const save = useCallback(async () => {
    if (!market) return;
    const policy = status?.policy;
    if (!policy) {
      setMessage({ kind: 'error', text: '설정을 불러온 뒤 저장할 수 있습니다.' });
      return;
    }
    const capital = readDigits(draft.capital);
    if (capital == null) {
      setMessage({ kind: 'error', text: `${market.title} 총금액은 숫자만 입력할 수 있습니다.` });
      return;
    }
    if (capital < MARKET_CAPITAL_MIN_KRW) {
      setMessage({ kind: 'error', text: `총금액은 ${MARKET_CAPITAL_MIN_KRW.toLocaleString('ko-KR')}원 이상 입력해 주세요.` });
      return;
    }
    if (capital > maxCapitalKrw) {
      setMessage({
        kind: 'error',
        text: isAdmin
          ? `총금액은 1원 이상이어야 합니다.`
          : `회원 총 운영금액은 최대 ${MEMBER_TOTAL_CAPITAL_CAP_KRW.toLocaleString('ko-KR')}원까지 저장됩니다.`,
      });
      return;
    }
    if (capital % CAPITAL_STEP_KRW !== 0) {
      setMessage({ kind: 'error', text: `총금액은 ${CAPITAL_STEP_KRW.toLocaleString('ko-KR')}원 단위로 입력해 주세요.` });
      return;
    }
    const nextPlan = buildMarketCapitalPlan({
      currentClassLimits: policy.maxAssetClassKrw,
      capitalKey: market.capitalKey,
      capitalKrw: capital,
      maxLeverage,
      admin: isAdmin,
    });
    let numbers: Record<string, number> = {
      maxOrderKrw: nextPlan.maxOrderKrw,
      dailyLossLimitPercent: nextPlan.dailyLossLimitPercent,
      maxAssetPercent: nextPlan.maxAssetPercent,
      maxConsecutiveLosses: nextPlan.maxConsecutiveLosses,
      maxOpenPositions: nextPlan.maxOpenPositions,
      maxDailyOrders: nextPlan.maxDailyOrders,
      takeProfitPercent: nextPlan.takeProfitPercent,
      stopLossPercent: nextPlan.stopLossPercent,
    };
    let leverage: number | undefined = market.leverage ? nextPlan.bitgetLeverage : undefined;
    if (detailsDirty) {
      // 세부 값을 직접 고쳤으면 그 값을 존중한다(숫자 검증만 한다).
      const parsed: Record<string, number> = {};
      const entries: Array<[keyof Draft, string]> = [
        ['maxOrderKrw', '1회 주문한도'],
        ['dailyLossLimitPercent', '일일 손실한도'],
        ['maxAssetPercent', '종목 최대비중'],
        ['maxConsecutiveLosses', '연속 손실 차단'],
        ['maxOpenPositions', '동시 보유종목'],
        ['maxDailyOrders', '일일 최대 주문'],
        ['takeProfitPercent', '익절'],
        ['stopLossPercent', '손절'],
      ];
      for (const [key, label] of entries) {
        const raw = draft[key].trim().replace(/[,\s]/g, '');
        if (!raw) continue;
        if (!/^\d+(\.\d+)?$/.test(raw)) {
          setMessage({ kind: 'error', text: `${label}은(는) 숫자만 입력할 수 있습니다.` });
          return;
        }
        parsed[key] = Number(raw);
      }
      if (market.leverage) {
        const raw = draft.bitgetLeverage.trim().replace(/[,\s]/g, '');
        if (raw) {
          if (!/^\d+(\.\d+)?$/.test(raw)) {
            setMessage({ kind: 'error', text: '레버리지는 숫자만 입력할 수 있습니다.' });
            return;
          }
          const value = Number(raw);
          if (value < 1 || value > maxLeverage) {
            setMessage({ kind: 'error', text: `레버리지는 1~${maxLeverage}배 사이만 저장됩니다.` });
            return;
          }
          parsed.bitgetLeverage = value;
        }
      }
      numbers = { ...numbers, ...parsed };
      if (typeof parsed.bitgetLeverage === 'number') leverage = parsed.bitgetLeverage;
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
          // 입력한 시장 금액은 그대로, 총자본은 4시장 합계로 보내 서버 상한(총자본)에 잘리지 않게 한다.
          totalCapitalKrw: nextPlan.totalCapitalKrw,
          enabledStrategies: Array.isArray(policy.enabledStrategies) && policy.enabledStrategies.length > 0
            ? policy.enabledStrategies
            : nextPlan.enabledStrategies,
          maxAssetClassKrw: {
            ...(policy.maxAssetClassKrw ?? {}),
            ...nextPlan.maxAssetClassKrw,
          },
          confirmation: { acknowledged: true },
        }),
      });
      const payload = (await response.json().catch(() => ({}))) as Status & { error?: string };
      if (!response.ok || !payload.policy) {
        const code = payload.error ?? String(response.status);
        const hint = code === 'MEMBER_TRADING_RESUME_REQUIRED'
          ? '즉시정지가 걸려 있어 저장할 수 없습니다. 아래 [즉시정지 해제]를 누르면 해제 후 다시 저장해 주세요.'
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
      cachedStatus = payload;
      setStatus(payload);
      setDetailsDirty(false);
      setDraft(draftFrom(payload.policy, market));
      const appliedCapital = Number(payload.policy?.maxAssetClassKrw?.[market.capitalKey]);
      const savedCapital = Number.isFinite(appliedCapital) && appliedCapital > 0 ? appliedCapital : capital;
      const savedLeverageRaw = Number(payload.policy?.bitgetLeverage);
      const savedLeverage = Number.isFinite(savedLeverageRaw) && savedLeverageRaw > 0 ? savedLeverageRaw : undefined;
      const gridNote = market.capitalKey === 'crypto_futures'
        ? await syncGridCapital(savedCapital, savedLeverage, Number(payload.policy?.takeProfitPercent), Number(payload.policy?.stopLossPercent))
        : '';
      const clampNote = savedCapital !== capital
        ? ` 요청한 ${capital.toLocaleString('ko-KR')}원은 서버 상한 때문에 ${savedCapital.toLocaleString('ko-KR')}원으로 저장되었습니다.`
        : '';
      const orderLimit = Number(payload.policy?.maxOrderKrw);
      const limitNote = Number.isFinite(orderLimit)
        ? ` 1회 주문한도 ${orderLimit.toLocaleString('ko-KR')}원 · 일일 손실 ${payload.policy?.dailyLossLimitPercent ?? '—'}% · 동시 보유 ${payload.policy?.maxOpenPositions ?? '—'}종목 자동 설정.`
        : '';
      setMessage({
        kind: 'ok',
        text: `${market.title} 총금액 ${savedCapital.toLocaleString('ko-KR')}원 저장.${limitNote}${clampNote}${gridNote}`,
      });
      setSavedNotice(true);
    } catch {
      setMessage({ kind: 'error', text: '저장 요청이 실패했습니다.' });
    } finally {
      setBusy(null);
    }
  }, [market, status, draft, detailsDirty, maxLeverage, syncGridCapital]);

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
      if (next.policy) { cachedStatus = next; setStatus(next); }
      setNeedsResume(false);
      setMessage({ kind: 'ok', text: '즉시정지를 해제했습니다. 이제 저장을 다시 눌러 주세요.' });
    } catch {
      setMessage({ kind: 'error', text: '즉시정지 해제 요청이 실패했습니다.' });
    } finally {
      setBusy(null);
    }
  }, []);

  if (!modal.open) return null;

  const savedCapitalOf = (row: MarketDef): number | null => {
    const value = Number(status?.policy?.maxAssetClassKrw?.[row.capitalKey]);
    return Number.isFinite(value) && value > 0 ? value : null;
  };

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
        className="flex max-h-[92dvh] w-full max-w-[420px] min-w-0 flex-col overflow-hidden rounded-[22px] border border-card-border bg-card shadow-[0_28px_80px_-18px_rgba(15,23,42,0.35)]"
        data-testid="auto-trade-modal"
      >
        <ModalHeader
          eyebrow="AUTO TRADE"
          title={market ? market.title : '자동매매'}
          // 뒤로가기: 시장 선택 → 시장 목록. 목록에서 뒤로가기 → 팝업 닫기.
          // 뒤로가기: 시장 선택 → 목록. 목록에서 뒤로가기 → 자동매매를 닫고 설정 팝업을 다시 띄운다(대표 지시 2026-12-19).
          onBack={() => { setMessage(null); if (market) { selectAutoTradeMarket(null); return; } closeAutoTradeModal(); openSettingsModal('menu'); }}
          backLabel={market ? '시장 선택으로 돌아가기' : '설정으로 돌아가기'}
          backTestId="auto-trade-back"
          onClose={closeAutoTradeModal}
          closeLabel="자동매매 설정 닫기"
          closeTestId="auto-trade-close"
        />

        <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto overflow-x-hidden overscroll-contain px-4 py-3">
          {!market ? (
            <>
              {message ? (
                <p
                  className={`rounded-xl p-2 text-center text-[11px] font-bold ${message.kind === 'ok' ? 'bg-emerald-500/10 text-emerald-500' : 'bg-destructive/10 text-destructive'}`}
                  data-testid="auto-trade-message"
                >
                  {message.text}
                </p>
              ) : null}
              <p className="text-center text-[11px] font-bold text-muted-foreground">
                시장을 누르면 그 시장의 총금액만 입력합니다. 입력한 금액을 자동매매가 그대로 운용합니다.
              </p>
              <div className="space-y-2">
                {MARKETS.map((row) => {
                  const Icon = row.icon;
                  const saved = savedCapitalOf(row);
                  return (
                    <button
                      key={row.id}
                      type="button"
                      onClick={() => { setMessage(null); selectAutoTradeMarket(row.id); }}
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
                      <span className="shrink-0 text-right">
                        <span className="block text-[9px] font-extrabold text-muted-foreground">총금액</span>
                        <span className="block text-[12px] font-black tabular-nums text-foreground">
                          {saved != null ? `${saved.toLocaleString('ko-KR')}원` : busy === 'load' ? '확인 중' : '미설정'}
                        </span>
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
                <label className="mt-1.5 block" data-testid="auto-trade-capital">
                  <span className="flex items-baseline justify-between gap-1">
                    <span className="text-[12px] font-black text-foreground">{market.title} 총금액</span>
                    <span className="text-[9px] font-extrabold text-muted-foreground/70">이 금액으로 자동매매 운용</span>
                  </span>
                  <span className="mt-1 flex items-center gap-1 rounded-xl border border-card-border bg-background px-2 focus-within:border-amber-400/60">
                    <input
                      type="text"
                      inputMode="decimal"
                      autoComplete="off"
                      spellCheck={false}
                      value={draft.capital}
                      placeholder={isAdmin ? '예: 10000000' : '예: 500000'}
                      onChange={(event) => onCapitalChange(event.currentTarget.value)}
                      data-testid="auto-trade-capital-input"
                      className="h-11 min-w-0 flex-1 bg-transparent text-base font-black tabular-nums text-foreground outline-none placeholder:text-muted-foreground/50"
                    />
                    <span className="shrink-0 text-[11px] font-extrabold text-muted-foreground">원</span>
                  </span>
                </label>
                <p className="mt-1.5 text-center text-[10px] leading-4 text-muted-foreground">
                  {plan
                    ? `총자본 ${plan.totalCapitalKrw.toLocaleString('ko-KR')}원 기준 자동 설정 · 1회 주문한도 ${plan.maxOrderKrw.toLocaleString('ko-KR')}원 · 일일 손실 ${plan.dailyLossLimitPercent}% · 종목 최대비중 ${plan.maxAssetPercent}% · 동시 보유 ${plan.maxOpenPositions}종목${market.leverage ? ` · 배율 ${Math.min(plan.bitgetLeverage, maxLeverage)}배` : ''}`
                    : `${MARKET_CAPITAL_MIN_KRW.toLocaleString('ko-KR')}원 ~ ${maxCapitalKrw.toLocaleString('ko-KR')}원 사이, 1만원 단위로 입력하세요.`}
                  {isAdmin ? ' 관리자: 1만원 단위로 제한 없음' : ' 회원 총 운영금액은 50만원까지입니다.'}
                </p>
              </div>

              {message ? (
                <p
                  className={`rounded-xl p-2 text-[11px] font-bold ${message.kind === 'ok' ? 'bg-emerald-500/10 text-emerald-500' : 'bg-destructive/10 text-destructive'}`}
                  data-testid="auto-trade-message"
                >
                  {message.text}
                </p>
              ) : null}

              <div className="rounded-2xl border border-card-border bg-secondary/60 p-2.5">
                <div className="grid grid-cols-1 gap-1.5" data-testid="auto-trade-details">
                  <Row label="익절" value={draft.takeProfitPercent} suffix="%"
                    onChange={(next) => { setDetailsDirty(true); setDraft((c) => ({ ...c, takeProfitPercent: next })); setMessage(null); }} testId="auto-trade-take-profit" />
                  <Row label="손절" value={draft.stopLossPercent} suffix="%"
                    onChange={(next) => { setDetailsDirty(true); setDraft((c) => ({ ...c, stopLossPercent: next })); setMessage(null); }} testId="auto-trade-stop-loss" />
                  <Row label="1회 주문한도" value={draft.maxOrderKrw} suffix="원"
                    onChange={(next) => { setDetailsDirty(true); setDraft((c) => ({ ...c, maxOrderKrw: next })); setMessage(null); }} testId="auto-trade-max-order" />
                  <Row label="일일 손실한도" value={draft.dailyLossLimitPercent} suffix="%"
                    onChange={(next) => { setDetailsDirty(true); setDraft((c) => ({ ...c, dailyLossLimitPercent: next })); setMessage(null); }} testId="auto-trade-daily-loss" />
                  <Row label="종목 최대비중" value={draft.maxAssetPercent} suffix="%"
                    onChange={(next) => { setDetailsDirty(true); setDraft((c) => ({ ...c, maxAssetPercent: next })); setMessage(null); }} testId="auto-trade-max-asset" />
                  <Row label="연속 손실 차단" value={draft.maxConsecutiveLosses} suffix="회"
                    onChange={(next) => { setDetailsDirty(true); setDraft((c) => ({ ...c, maxConsecutiveLosses: next })); setMessage(null); }} testId="auto-trade-consecutive" />
                  <Row label="동시 보유종목" value={draft.maxOpenPositions} suffix="종목"
                    onChange={(next) => { setDetailsDirty(true); setDraft((c) => ({ ...c, maxOpenPositions: next })); setMessage(null); }} testId="auto-trade-open-positions" />
                  <Row label="일일 최대 주문" hint="0 = 제한 없음" value={draft.maxDailyOrders} suffix="건"
                    onChange={(next) => { setDetailsDirty(true); setDraft((c) => ({ ...c, maxDailyOrders: next })); setMessage(null); }} testId="auto-trade-daily-orders" />
                  {market.leverage ? (
                    <Row label="코인 선물 배율" hint={`최대 ${maxLeverage}배`} value={draft.bitgetLeverage} suffix="배"
                      onChange={(next) => { setDetailsDirty(true); setDraft((c) => ({ ...c, bitgetLeverage: next })); setMessage(null); }} testId="auto-trade-leverage" />
                  ) : null}
                </div>
              </div>

              <div className="grid grid-cols-2 gap-1.5">
                <button
                  type="button"
                  disabled={busy === 'save'}
                  onClick={recommend}
                  data-testid="auto-trade-recommend"
                  className="min-h-10 rounded-xl border border-amber-400/60 bg-amber-400/10 text-xs font-extrabold text-amber-500 disabled:opacity-40"
                >
                  추천
                </button>
                <button
                  type="button"
                  disabled={busy === 'save'}
                  onClick={() => void save()}
                  data-testid="auto-trade-save"
                  className="flex min-h-10 items-center justify-center rounded-xl bg-amber-400 text-xs font-extrabold text-black disabled:opacity-40"
                >
                  {busy === 'save' ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : '저장'}
                </button>
              </div>

              {needsResume ? (
                <button
                  type="button"
                  disabled={busy === 'save'}
                  onClick={() => void resumeAndRetry()}
                  data-testid="auto-trade-resume"
                  className="min-h-10 w-full rounded-xl border border-amber-500/60 bg-amber-100 text-xs font-extrabold text-amber-900 disabled:opacity-40"
                >
                  즉시정지 해제
                </button>
              ) : null}
            </>
          )}
        </div>
      </div>
      <SaveConfirmDialog open={savedNotice} title="저장완료" onConfirm={() => setSavedNotice(false)} />
    </div>
  );
}
