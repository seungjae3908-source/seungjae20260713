import { useCallback, useEffect, useMemo, useState } from 'react';
import { BriefcaseBusiness, RefreshCw } from 'lucide-react';
import { authorizedFetch } from '@/lib/auth-fetch';

type Market = 'domestic_stock' | 'us_stock' | 'crypto_spot' | 'crypto_futures';

export type ActiveAutomaticPosition = {
  planId: string;
  exchange: string;
  market: string;
  symbol: string;
  side: string;
  quantity: number;
  entryPrice: number | null;
  stopPrice: number | null;
  targetPrices: number[];
  leverage: number | null;
};

const MARKET_LABELS: Record<Market, string> = {
  domestic_stock: '국내주식',
  us_stock: '미국주식',
  crypto_spot: '코인현물',
  crypto_futures: '코인선물',
};

/**
 * 시장 표기는 서버·스냅샷마다 다를 수 있다(domestic_stock ↔ KR_STOCK, upbit ↔ CRYPTO_SPOT).
 * 표기 차이로 보유 포지션이 다른 시장 칸에 섞이지 않도록 시장 키와 거래소를 함께 본다.
 */
const MARKET_KEYS: Record<Market, string[]> = {
  domestic_stock: ['DOMESTICSTOCK', 'KRSTOCK', 'KR', 'KRX', 'NXT', 'SOR'],
  us_stock: ['USSTOCK', 'US', 'NASDAQ', 'NYSE', 'AMEX'],
  crypto_spot: ['CRYPTOSPOT', 'UPBIT', 'KRW'],
  crypto_futures: ['CRYPTOFUTURES', 'BITGET', 'USDTFUTURES'],
};

const EXCHANGE_KEYS: Record<Market, string[]> = {
  domestic_stock: ['KIWOOM', 'TOSS'],
  us_stock: ['KIWOOM'],
  crypto_spot: ['UPBIT'],
  crypto_futures: ['BITGET'],
};

function normalize(value: unknown) {
  return String(value ?? '').toUpperCase().replace(/[^A-Z0-9]/gu, '');
}

export function positionMatchesMarket(item: ActiveAutomaticPosition, market: Market) {
  const marketKey = normalize(item.market);
  if (MARKET_KEYS[market].includes(marketKey)) return true;
  const exchangeKey = normalize(item.exchange);
  return EXCHANGE_KEYS[market].includes(exchangeKey);
}

const number = new Intl.NumberFormat('ko-KR', { maximumFractionDigits: 6 });

function price(value: number | null) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? number.format(value) : '미확인';
}

function sideLabel(side: string) {
  const key = normalize(side);
  if (key === 'LONG' || key === 'BUY') return '롱';
  if (key === 'SHORT' || key === 'SELL') return '숏';
  return side || '미확인';
}

function observedLabel(value: string | null) {
  if (!value) return '관측 시각 미확인';
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return '관측 시각 미확인';
  const diffMinutes = Math.max(0, Math.round((Date.now() - at) / 60_000));
  const kst = new Date(at + 9 * 60 * 60 * 1_000).toISOString().slice(11, 16);
  return `${kst} KST · ${diffMinutes}분 전`;
}

/**
 * 보유 포지션 칸 — "자동매매가 실제로 진입한" 포지션만 표시한다.
 * 읽기 전용 API(active-positions)만 호출하며, 실패하면 0건으로 꾸미지 않고 오류를 보여준다.
 */
export function AutoTradingPositionSummary({ market }: { market: Market }) {
  const [items, setItems] = useState<ActiveAutomaticPosition[]>([]);
  const [observedAt, setObservedAt] = useState<string | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [refreshVersion, setRefreshVersion] = useState(0);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const response = await authorizedFetch('/api/trade-automation/active-positions', { cache: 'no-store', signal });
      const payload = await response.json().catch(() => null) as {
        error?: string; items?: ActiveAutomaticPosition[]; observedAt?: string;
      } | null;
      if (!response.ok) throw new Error(payload?.error ?? '보유 포지션을 확인하지 못했습니다.');
      setItems(Array.isArray(payload?.items) ? payload.items : []);
      setObservedAt(payload?.observedAt ?? null);
      setError('');
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === 'AbortError') return;
      setError(cause instanceof Error ? cause.message : '보유 포지션을 확인하지 못했습니다.');
    } finally {
      if (!signal?.aborted) setBusy(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setBusy(true);
    void load(controller.signal);
    return () => controller.abort();
  }, [load, refreshVersion]);

  useEffect(() => {
    const timer = window.setInterval(() => setRefreshVersion((value) => value + 1), 30_000);
    const onFocus = () => setRefreshVersion((value) => value + 1);
    window.addEventListener('focus', onFocus);
    return () => { window.clearInterval(timer); window.removeEventListener('focus', onFocus); };
  }, []);

  const marketItems = useMemo(
    () => items.filter((item) => positionMatchesMarket(item, market)),
    [items, market],
  );
  const otherMarketCount = items.length - marketItems.length;

  return (
    <section
      className="rounded-2xl border border-card-border bg-card p-3 sm:p-4"
      aria-label="보유 포지션"
      data-testid="auto-trading-position-summary"
      data-market={market}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <BriefcaseBusiness className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
          <h2 className="text-sm font-bold text-foreground">보유 포지션 · {MARKET_LABELS[market]}</h2>
          <span
            className="rounded-full bg-secondary px-2 py-0.5 text-[11px] font-extrabold text-foreground"
            data-testid="auto-trading-position-count"
          >
            {busy && !observedAt ? '확인 중' : `${marketItems.length}건`}
          </span>
        </div>
        <button
          type="button"
          onClick={() => setRefreshVersion((value) => value + 1)}
          disabled={busy}
          className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-card-border px-2.5 text-xs font-semibold text-foreground disabled:opacity-50"
          data-testid="auto-trading-position-refresh"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} aria-hidden="true" />새로고침
        </button>
      </div>
      <p className="mt-1 break-keep text-[11px] font-semibold text-muted-foreground">
        자동매매가 실제로 진입한 포지션만 표시합니다. 직접 매수한 종목은 이 칸에 포함되지 않습니다.
        {otherMarketCount > 0 ? ` (다른 시장 ${otherMarketCount}건은 각 시장 화면에서 확인)` : ''}
      </p>

      {error ? (
        <p role="alert" className="mt-3 rounded-xl border border-destructive/30 bg-destructive/10 p-2.5 text-xs font-bold text-destructive" data-testid="auto-trading-position-error">
          {error}
        </p>
      ) : busy && !observedAt ? (
        <p className="mt-3 rounded-xl border border-card-border bg-muted/20 p-3 text-xs font-semibold text-muted-foreground" data-testid="auto-trading-position-loading">
          보유 포지션을 확인하는 중입니다.
        </p>
      ) : marketItems.length === 0 ? (
        <p className="mt-3 rounded-xl border border-card-border bg-muted/20 p-3 text-xs font-semibold text-muted-foreground" data-testid="auto-trading-position-empty">
          {MARKET_LABELS[market]} 시장에 자동매매가 보유한 종목이 없습니다.
        </p>
      ) : (
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[560px] border-collapse text-xs" data-testid="auto-trading-position-table">
            <thead>
              <tr className="border-b border-card-border text-[11px] font-extrabold text-muted-foreground">
                <th scope="col" className="px-2 py-1.5 text-left">종목</th>
                <th scope="col" className="px-2 py-1.5 text-center">방향</th>
                <th scope="col" className="px-2 py-1.5 text-right">수량</th>
                <th scope="col" className="px-2 py-1.5 text-right">진입가</th>
                <th scope="col" className="px-2 py-1.5 text-right">손절가</th>
                <th scope="col" className="px-2 py-1.5 text-right">목표가</th>
                <th scope="col" className="px-2 py-1.5 text-right">레버리지</th>
              </tr>
            </thead>
            <tbody>
              {marketItems.map((item) => {
                const long = sideLabel(item.side) === '롱';
                return (
                  <tr key={item.planId} className="border-b border-card-border/60 last:border-0" data-testid={`auto-trading-position-row-${item.symbol}`}>
                    <td className="max-w-[140px] truncate px-2 py-2 text-left font-bold text-foreground" title={item.symbol}>{item.symbol}</td>
                    <td className="px-2 py-2 text-center">
                      <span className={`rounded-full px-2 py-0.5 text-[11px] font-extrabold ${long ? 'bg-emerald-500/15 text-emerald-700' : 'bg-rose-500/15 text-rose-700'}`}>
                        {sideLabel(item.side)}
                      </span>
                    </td>
                    <td className="px-2 py-2 text-right font-semibold tabular-nums">{number.format(item.quantity)}</td>
                    <td className="px-2 py-2 text-right tabular-nums">{price(item.entryPrice)}</td>
                    <td className="px-2 py-2 text-right tabular-nums text-destructive">{price(item.stopPrice)}</td>
                    <td className="px-2 py-2 text-right tabular-nums text-emerald-700">
                      {item.targetPrices.filter((value) => Number.isFinite(value) && value > 0).map((value) => number.format(value)).join(' · ') || '미확인'}
                    </td>
                    <td className="px-2 py-2 text-right tabular-nums">
                      {typeof item.leverage === 'number' && item.leverage > 0 ? `${item.leverage}배` : '—'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <p className="mt-2 text-right text-[10px] font-semibold text-muted-foreground" data-testid="auto-trading-position-observed">
        {observedLabel(observedAt)}
      </p>
    </section>
  );
}
