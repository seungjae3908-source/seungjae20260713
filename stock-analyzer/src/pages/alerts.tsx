import { useMemo, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'wouter';
import { Bell, ChevronRight, ExternalLink, Trash2 } from 'lucide-react';
import { useAlertFeed } from '@/hooks/use-stock-data';
import { BottomNav } from '@/components/bottom-nav';
import { ErrorState, LoadingState } from '@/components/data-state';
import { apiGet, type MarketAlert } from '@/lib/api';
import { displayCount } from '@/lib/display-count';
import { authorizedFetch } from '@/lib/auth-fetch';
import { markNotificationRead } from '@/lib/notification-read';
import { parseMarketAlertFeed } from '@/lib/market-alert-response';
import { parseNotificationHistory } from '@/lib/notification-history-response';
import { classifyAlert, NOTIFICATION_LABELS } from '@/lib/notifications';
import { cn } from '@/lib/utils';

type MarketTab = 'KR' | 'US';
type ToneTab = 'all' | 'positive' | 'negative';
type SourceTab = 'mine' | 'market';
type NotificationHistoryRow = {
  id: string;
  notification_type: string;
  title: string;
  body: string;
  url: string | null;
  channel: string;
  read_at: string | null;
  created_at: string;
};

const IMPORTANCE: Record<MarketAlert['importance'], { label: string; cls: string }> = {
  high: { label: '높음', cls: 'text-risk border-risk/30 bg-risk/10' },
  medium: { label: '보통', cls: 'text-warning border-warning/30 bg-warning/10' },
  low: { label: '낮음', cls: 'text-muted-foreground border-border bg-secondary' },
};

function relTime(iso: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return iso || '—';
  const diff = Date.now() - t;
  const min = Math.floor(diff / 60000);
  if (min < 1) return '방금';
  if (min < 60) return `${min}분 전`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}시간 전`;
  const day = Math.floor(hr / 24);
  if (day < 7) return `${day}일 전`;
  return new Date(t).toLocaleDateString('ko-KR', { month: 'short', day: 'numeric' });
}

function getAlertMarket(alert: MarketAlert): MarketTab {
  const market = (alert as MarketAlert & { market?: string }).market;
  if (market === 'KR' || market === 'US') return market;
  return /^\d{6}$/.test(alert.ticker) ? 'KR' : 'US';
}

function getFilteredAlerts(
  data: { positive: MarketAlert[]; negative: MarketAlert[] } | undefined,
  market: MarketTab,
  tone: ToneTab,
): MarketAlert[] {
  if (!data) return [];
  const all = tone === 'positive'
    ? data.positive
    : tone === 'negative'
      ? data.negative
      : [...data.positive, ...data.negative];
  return all
    .filter((alert) => getAlertMarket(alert) === market)
    .sort((left, right) => Date.parse(right.time) - Date.parse(left.time));
}

export default function AlertsPage() {
  const [source, setSource] = useState<SourceTab>('mine');
  const [market, setMarket] = useState<MarketTab>('KR');
  const [tone, setTone] = useState<ToneTab>('all');

  const feed = useAlertFeed('ALL', source === 'market');
  const history = useQuery({
    queryKey: ['notification-history'],
    queryFn: async () => parseNotificationHistory(await apiGet<unknown>('/notifications/history?limit=200')),
    refetchInterval: 30_000,
    retry: false,
  });

  const feedTruth = useMemo((): { data?: ReturnType<typeof parseMarketAlertFeed>; error: boolean } => {
    if (!feed.data) return { error: false };
    try {
      return { data: parseMarketAlertFeed(feed.data), error: false };
    } catch {
      return { error: true };
    }
  }, [feed.data]);
  const marketFeedFailed = feed.isError || feedTruth.error;
  const trustedFeed = marketFeedFailed ? undefined : feedTruth.data;
  // 피드를 아직 못 받았거나 실패했으면 개수를 0으로 단정하지 않는다.
  const marketCountsKnown = !feed.isLoading && !marketFeedFailed && Boolean(feedTruth.data);
  const list = useMemo(() => getFilteredAlerts(trustedFeed, market, tone), [trustedFeed, market, tone]);
  const counts = useMemo(() => {
    const krAll = getFilteredAlerts(trustedFeed, 'KR', 'all').length;
    const usAll = getFilteredAlerts(trustedFeed, 'US', 'all').length;
    const all = getFilteredAlerts(trustedFeed, market, 'all').length;
    const positive = getFilteredAlerts(trustedFeed, market, 'positive').length;
    const negative = getFilteredAlerts(trustedFeed, market, 'negative').length;
    return { krAll, usAll, all, positive, negative };
  }, [trustedFeed, market]);

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-background" data-testid="alerts-page">
      <header className="shrink-0 border-b border-card-border bg-background/95 px-3 py-3 backdrop-blur sm:px-4">
        <div className="mx-auto w-full max-w-6xl">
          <div className="flex items-center justify-center gap-2 text-center">
            <Bell className="h-5 w-5 text-ai" aria-hidden="true" />
            <h1 className="text-xl font-bold">알림</h1>
          </div>

          <div className="mt-3 grid grid-cols-2 gap-2" data-testid="alert-source-tabs">
            <FilterButton active={source === 'mine'} onClick={() => setSource('mine')}>
              내 알림 <Count n={history.isSuccess ? history.data?.notifications?.length ?? null : null} />
            </FilterButton>
            <FilterButton active={source === 'market'} onClick={() => setSource('market')}>
              시장 신호 <Count n={marketCountsKnown ? counts.krAll + counts.usAll : null} />
            </FilterButton>
          </div>

          {source === 'market' && (
            <div className="mt-2 grid grid-cols-5 gap-1.5" data-testid="alert-market-filters">
              <FilterButton compact active={market === 'KR'} onClick={() => setMarket('KR')}>
                국내 <Count n={marketCountsKnown ? counts.krAll : null} />
              </FilterButton>
              <FilterButton compact active={market === 'US'} onClick={() => setMarket('US')}>
                미국 <Count n={marketCountsKnown ? counts.usAll : null} />
              </FilterButton>
              <FilterButton compact active={tone === 'all'} onClick={() => setTone('all')}>
                전체 <Count n={marketCountsKnown ? counts.all : null} />
              </FilterButton>
              <FilterButton compact active={tone === 'positive'} onClick={() => setTone('positive')} tone="positive">
                호재 <Count n={marketCountsKnown ? counts.positive : null} />
              </FilterButton>
              <FilterButton compact active={tone === 'negative'} onClick={() => setTone('negative')} tone="negative">
                악재 <Count n={marketCountsKnown ? counts.negative : null} />
              </FilterButton>
            </div>
          )}
        </div>
      </header>

      <main className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div className="mx-auto w-full max-w-6xl p-3 pb-24 sm:p-4 sm:pb-24">
          {source === 'mine' ? (
            <>
              <PriceAlertsSection />
              <NotificationHistoryList query={history} />
            </>
          ) : (
            <>
              {feed.isLoading && <LoadingState label="신호 확인 중" />}
              {marketFeedFailed && <ErrorState onRetry={() => { void feed.refetch(); }} />}
              {trustedFeed && list.length === 0 && (
                <p className="py-12 text-center text-sm font-medium text-muted-foreground">표시할 신호가 없습니다.</p>
              )}
              {!marketFeedFailed && (
                <div className="grid gap-3 min-[900px]:grid-cols-2" data-testid="market-alert-list">
                  {list.map((alert) => <AlertItem key={alert.id} alert={alert} />)}
                </div>
              )}
            </>
          )}
        </div>
      </main>

      <BottomNav />
    </div>
  );
}

function NotificationHistoryList({ query }: {
  query: {
    data?: { notifications: NotificationHistoryRow[] };
    isLoading: boolean;
    isError: boolean;
    refetch: () => unknown;
  };
}) {
  // 훅은 조기 return 이전에 선언해야 한다.
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  if (query.isLoading) return <LoadingState label="알림 확인 중" />;
  if (query.isError) return <ErrorState onRetry={() => { void query.refetch(); }} />;
  const rows = query.data?.notifications ?? [];
  if (!rows.length) return <p className="py-12 text-center text-sm font-medium text-muted-foreground">저장된 알림이 없습니다.</p>;

  const markRead = async (row: NotificationHistoryRow) => {
    if (pendingId) return;
    setActionError(null);
    setPendingId(row.id);
    try {
      const result = await markNotificationRead(row, (input, init) => authorizedFetch(input, init));
      if (result.status === 'failed') {
        // 실패를 숨기지 않는다: 실패 사유를 표시하고 화면 이동도 하지 않는다.
        setActionError(result.message);
        return;
      }
      if (row.url) {
        window.location.href = row.url;
        return;
      }
      await query.refetch();
    } finally {
      setPendingId(null);
    }
  };

  return (
    <>
      {actionError ? (
        <div role="alert" data-testid="notification-history-action-error" className="mb-3 rounded-2xl border border-warning/40 bg-warning/10 p-3 text-sm font-semibold text-warning">
          <p className="break-keep">{actionError}</p>
          <button
            type="button"
            onClick={() => { setActionError(null); void query.refetch(); }}
            className="mt-2 min-h-11 rounded-xl border border-warning/40 px-4 text-xs font-bold"
          >
            다시 불러오기
          </button>
        </div>
      ) : null}
    <div className="grid gap-3 min-[900px]:grid-cols-2" data-testid="notification-history-list">
      {rows.map((row) => (
        <button
          key={row.id}
          type="button"
          onClick={() => void markRead(row)}
          disabled={pendingId === row.id}
          aria-busy={pendingId === row.id}
          className={cn(
            'min-w-0 w-full rounded-2xl border p-4 text-left transition-colors',
            row.read_at ? 'border-card-border bg-card' : 'border-primary/40 bg-primary/5',
          )}
        >
          <div className="flex min-w-0 items-start gap-3">
            <Bell className={cn('mt-0.5 h-4 w-4 shrink-0', row.read_at ? 'text-muted-foreground' : 'text-primary')} aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p className="line-clamp-1 break-keep text-sm font-semibold">{row.title}</p>
              <p className="mt-1 line-clamp-2 break-keep text-sm font-normal leading-5 text-muted-foreground">{row.body || '내용 없음'}</p>
              <p className="mt-2 text-xs font-medium text-muted-foreground">
                {relTime(row.created_at)}
                {pendingId === row.id ? <span className="ml-2 text-primary">처리 중…</span> : null}
              </p>
            </div>
            {row.url && <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />}
          </div>
        </button>
      ))}
    </div>
    </>
  );
}


type PriceAlertRow = {
  id: string;
  asset_type: 'stock' | 'coin_spot' | 'coin_futures';
  market: string;
  symbol: string;
  direction: 'above' | 'below';
  target_price: number | string;
  enabled: boolean;
  repeat_enabled: boolean;
  created_at: string;
};

const ASSET_LABEL: Record<PriceAlertRow['asset_type'], string> = {
  stock: '주식',
  coin_spot: '코인 현물',
  coin_futures: '코인 선물',
};

function formatTargetPrice(row: PriceAlertRow): string {
  const value = Number(row.target_price);
  if (!Number.isFinite(value)) return '—';
  const currency = row.asset_type === 'stock' && row.market === 'US' ? 'USD' : row.asset_type === 'stock' ? 'KRW' : 'USDT';
  return `${value.toLocaleString('ko-KR', { maximumFractionDigits: 8 })} ${currency}`;
}

/**
 * 차트에서 만든 가격 알림 목록.
 * 차트 수평선 → POST /notifications/price-alerts 로 저장된 행을 그대로 보여주고 삭제까지 제공한다.
 * (이 목록이 없으면 알림이 DB 에만 저장되고 사용자는 확인할 수 없다 — ROUND 92 실측 결함)
 */
function PriceAlertsSection() {
  const query = useQuery({
    queryKey: ['price-alerts'],
    queryFn: async () => {
      const response = await authorizedFetch('/api/notifications/price-alerts');
      if (!response.ok) throw new Error(`PRICE_ALERT_LIST_${response.status}`);
      return (await response.json()) as { alerts?: PriceAlertRow[] };
    },
    staleTime: 30_000,
    retry: 1,
  });
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  async function remove(id: string) {
    setDeletingId(id);
    setDeleteError(null);
    try {
      const response = await authorizedFetch(`/api/notifications/price-alerts/${id}`, { method: 'DELETE' });
      if (!response.ok) throw new Error(`DELETE_${response.status}`);
      await query.refetch();
    } catch {
      setDeleteError('가격 알림을 삭제하지 못했습니다. 잠시 후 다시 시도하세요.');
    } finally {
      setDeletingId(null);
    }
  }

  const rows = query.data?.alerts ?? [];
  return (
    <section data-testid="price-alert-section" className="mb-4">
      <div className="mb-2 flex items-center justify-between">
        <h2 className="text-sm font-black">차트 가격 알림</h2>
        <span className="text-[11px] font-bold text-muted-foreground">{query.isSuccess ? `${rows.length}건` : '—'}</span>
      </div>
      {query.isLoading ? <p role="status" className="rounded-2xl border border-card-border bg-card p-4 text-xs font-bold text-muted-foreground">가격 알림을 불러오는 중…</p> : null}
      {query.isError ? (
        <div role="alert" className="rounded-2xl border border-warning/40 bg-warning/10 p-3 text-xs font-bold text-warning">
          가격 알림을 불러오지 못했습니다.
          <button type="button" onClick={() => void query.refetch()} className="ml-2 underline">다시 시도</button>
        </div>
      ) : null}
      {deleteError ? <p role="alert" className="mb-2 text-xs font-bold text-warning">{deleteError}</p> : null}
      {query.isSuccess && rows.length === 0 ? (
        <p data-testid="price-alert-empty" className="rounded-2xl border border-dashed border-card-border bg-card p-4 text-xs font-bold text-muted-foreground">
          저장된 가격 알림이 없습니다. AI 차트에서 수평선을 추가한 뒤 알림으로 저장하면 여기에 표시됩니다.
        </p>
      ) : null}
      <ul className="grid gap-2 min-[900px]:grid-cols-2" data-testid="price-alert-list">
        {rows.map((row) => (
          <li key={row.id} data-testid={`price-alert-row-${row.id}`} className="flex items-center justify-between gap-2 rounded-2xl border border-card-border bg-card p-3">
            <div className="min-w-0">
              <p className="truncate text-sm font-black">
                {row.symbol}
                <span className="ml-1.5 text-[10px] font-bold text-muted-foreground">{ASSET_LABEL[row.asset_type] ?? row.asset_type} · {row.market}</span>
              </p>
              <p className="mt-0.5 text-xs font-bold tabular-nums">
                {formatTargetPrice(row)}
                <span className={cn('ml-1.5 rounded-full border px-1.5 py-0.5 text-[10px]', row.direction === 'above' ? 'border-positive/40 text-positive' : 'border-warning/40 text-warning')}>
                  {row.direction === 'above' ? '이상' : '이하'}
                </span>
                {row.enabled ? null : <span className="ml-1.5 text-[10px] text-muted-foreground">중지됨</span>}
              </p>
            </div>
            <button
              type="button"
              data-testid={`price-alert-delete-${row.id}`}
              aria-label={`${row.symbol} 가격 알림 삭제`}
              disabled={deletingId === row.id}
              onClick={() => void remove(row.id)}
              className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-card-border text-muted-foreground"
            >
              <Trash2 className="h-4 w-4" aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function FilterButton({
  active,
  onClick,
  children,
  compact = false,
  tone = 'all',
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
  compact?: boolean;
  tone?: ToneTab;
}) {
  const activeClass = tone === 'positive'
    ? 'border-positive bg-positive/10 text-positive'
    : tone === 'negative'
      ? 'border-destructive bg-destructive/10 text-destructive'
      : 'border-ai bg-ai/15 text-ai';

  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'flex min-h-11 min-w-0 items-center justify-center rounded-xl border font-semibold transition-colors',
        compact ? 'gap-0.5 px-1 text-xs' : 'gap-1 px-2 text-sm',
        active ? activeClass : 'border-card-border bg-card text-muted-foreground',
      )}
    >
      {children}
    </button>
  );
}

function Count({ n }: { n: number | null }) {
  return <span className="shrink-0 rounded-full bg-secondary px-1.5 py-0.5 text-xs font-semibold text-muted-foreground tabular-nums">{displayCount(n)}</span>;
}

function AlertItem({ alert }: { alert: MarketAlert }) {
  const importance = IMPORTANCE[alert.importance];
  const kindClass = alert.kind === 'positive'
    ? 'text-positive border-positive/30 bg-positive/10'
    : 'text-destructive border-destructive/30 bg-destructive/10';
  const sourceLabel = NOTIFICATION_LABELS[classifyAlert(alert)];

  return (
    <article className="min-w-0 rounded-2xl border border-card-border bg-card p-4 shadow-sm">
      <div className="flex min-w-0 items-start gap-2">
        <Link href={`/stock/${alert.ticker}`} className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="truncate text-sm font-semibold">{alert.name}</span>
            <span className="shrink-0 text-xs font-medium text-muted-foreground">{alert.ticker}</span>
          </div>
          <div className="mt-2 flex min-w-0 flex-wrap items-center gap-1.5">
            <span className={cn('rounded-full border px-2 py-0.5 text-xs font-semibold', kindClass)}>
              {alert.kind === 'positive' ? '호재' : '악재'}
            </span>
            <span className={cn('rounded-full border px-2 py-0.5 text-xs font-medium', importance.cls)}>
              중요 {importance.label}
            </span>
            <span className="max-w-[11rem] truncate rounded-full border border-card-border bg-secondary px-2 py-0.5 text-xs font-medium text-muted-foreground">
              {sourceLabel}
            </span>
          </div>
        </Link>
      </div>

      <p className="mt-3 line-clamp-2 break-keep text-sm font-medium leading-6">{alert.title}</p>

      <div className="mt-3 flex min-w-0 items-center gap-2 text-xs font-medium text-muted-foreground">
        <span className="shrink-0">{relTime(alert.time)}</span>
        <div className="ml-auto flex shrink-0 items-center gap-3">
          {alert.url ? (
            <a href={alert.url} target="_blank" rel="noopener noreferrer" className="flex min-h-8 items-center gap-1 text-ai hover:underline">
              원문 <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
            </a>
          ) : null}
          <Link href={`/stock/${alert.ticker}`} className="flex min-h-8 items-center gap-1 hover:text-foreground">
            상세 <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
          </Link>
        </div>
      </div>
    </article>
  );
}
