/**
 * 트레이딩 탭 대시보드 — 매매내역 중심.
 *
 * 위→아래: 성과 지표 → (코인선물) 실거래 현황 → 보유포지션 → 매매일지(종목별 표) → 작동/정지.
 *
 * 정직 규칙:
 * - 서버가 null 을 주면 0 이 아니라 '—' 로 쓴다.
 * - 이 화면은 주문을 내지 않는다. 작동/정지 스위치는 자동매매 실행 상태만 바꾼다.
 */
import { useCallback, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { PixelButton, PixelChip, PixelPanel } from '@/components/pixel/ui';
import { authorizedFetch } from '@/lib/auth-fetch';
import { PIXEL, PIXEL_MONO, PIXEL_SANS } from '@/lib/pixel-floor';

type JournalTrade = {
  id: string; time: string; market: string | null; symbol: string; side: string | null;
  quantity: number | null; price: number | null; pnlKrw: number | null; pnlPercent: number | null;
  status: string; source: string; strategy: string | null;
  reason?: string | null; leverage?: number | null;
  averageEntryPrice?: number | null; openedAt?: string | null;
};

type JournalSessionSummary = {
  id: string; startedAt: string; endedAt: string | null; status: 'OPEN' | 'CLOSED'; stopReason: string | null;
  roundNo?: number | null; startBalanceKrw?: number | null; endBalanceKrw?: number | null;
  totalPnlKrw?: number | null; closedTradeCount?: number | null; tradeCount?: number | null;
  /** 서버 계산값 — 없으면 '—' 로 표시한다. */
  winRate?: number | null;
  returnPercent?: number | null;
};

type JournalPosition = {
  key: string; market: string | null; symbol: string | null; side: string | null;
  quantity: number | null; averageEntryPrice: number | null; marketValue: number | null;
  /** 보유 행의 실시간 현재가(있을 때만 — 없으면 마지막 체결가). */
  currentPrice?: number | null;
  unrealizedPnl: number | null; unrealizedPnlPercent: number | null; leverage: number | null;
  currency: string | null; ownership: string | null;
  stopPrice?: number | null; targetPrices?: number[];
};

type JournalResponse = {
  ok: boolean;
  generatedAt: string;
  page: number;
  pageSize: number;
  total: number;
  hasNext: boolean;
  stats: {
    winRate24h: number | null; winRateAll: number | null; netPnlKrw: number | null;
    tradeCount: number; avgPnlKrw: number | null; avgPnlPercent: number | null;
    recent24hCount: number; runningSince: string | null; runningMs: number | null;
    startCapitalKrw: number | null; totalCapitalKrw: number | null; sampleNote: string | null;
  };
  positions: { items: JournalPosition[]; blocker: string | null; count?: number; unreconcilablePlanCount?: number | null; readOnly: boolean };
  session?: (JournalSessionSummary & { tradeCount: number }) | null;
  sessions?: JournalSessionSummary[];
  trades: JournalTrade[];
  journalBlockers?: string[];
};

export type TradingDashboardProps = {
  running: boolean;
  runBusy: boolean;
  statusLoading: boolean;
  capitalKrw: number | null;
  marketLabel: string;
  candles: readonly { time: number; open: number; high: number; low: number; close: number; volume?: number | null }[];
  onToggleRun: () => void;
  onOpenSettings: () => void;
  blocked: boolean;
  onResumed: () => void;
  futures: boolean;
  capitalSharePercent: number | null;
  policyLeverage: number | null;
  marketKey: 'domestic_stock' | 'us_stock' | 'crypto_spot' | 'crypto_futures';
  runControlSlot?: React.ReactNode;
  gridSlot?: React.ReactNode;
  holdingsSlot?: React.ReactNode;
  hidePositionsBlock?: boolean;
  onSelectSymbol?: (symbol: string) => void;
  /** 미실현 손익(거미줄 엔진 기준) — 대시보드 상단 성과 지표 '미실현 손익' 칸에 표시한다. */
  unrealizedPnl?: { usdt: number | null; krw: number | null } | null;
};

const num = (value: number | null | undefined, digits = 0) =>
  value == null || !Number.isFinite(value) ? '—' : value.toLocaleString('ko-KR', { maximumFractionDigits: digits, minimumFractionDigits: digits });
const pct = (value: number | null | undefined) =>
  value == null || !Number.isFinite(value) ? '—' : `${value >= 0 ? '+' : ''}${value.toFixed(2)}%`;
const price = (value: number | null | undefined) => {
  if (value == null || !Number.isFinite(value)) return '—';
  const digits = value >= 100 ? 2 : value >= 1 ? 4 : 6;
  return value.toLocaleString('ko-KR', { maximumFractionDigits: digits });
};
const won = (value: number | null | undefined) =>
  value == null || !Number.isFinite(value) ? '—' : `${Math.round(value).toLocaleString('ko-KR')}원`;
const signedWon = (value: number | null | undefined) =>
  value == null || !Number.isFinite(value) ? '—' : `${value > 0 ? '+' : value < 0 ? '-' : ''}${Math.round(Math.abs(value)).toLocaleString('ko-KR')}원`;
const pnlColorOf = (value: number | null | undefined) =>
  value == null || !Number.isFinite(value) || value === 0 ? PIXEL.text : value > 0 ? PIXEL.green : PIXEL.red;
const clock = (iso: string | null) => {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  return new Date(ms).toLocaleString('ko-KR', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
};
const clockSeconds = (iso: string | null) => {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  return new Date(ms).toLocaleString('ko-KR', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
};
function duration(ms: number | null) {
  if (ms == null) return '—';
  const minutes = Math.floor(ms / 60_000);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (days > 0) return `${days}일 ${hours % 24}시간`;
  if (hours > 0) return `${hours}시간 ${minutes % 60}분`;
  return `${minutes}분`;
}

const sessionEventLabel = (row: { status: string; pnlPercent?: number | null; pnlKrw?: number | null }): string => {
  const status = String(row.status ?? '');
  if (status === '청산' || status === '종료') {
    const value = row.pnlPercent ?? row.pnlKrw;
    if (value == null || !Number.isFinite(value)) return '익절';
    return value >= 0 ? '익절' : '손절';
  }
  return '진입';
};
/** 청산·진입 사유 코드를 한국어로 — 거미줄 엔진이 남기는 reason 값(대표 지시 2026-12-19). */
const EXIT_REASON_LABEL: Record<string, string> = {
  take_profit: '익절 · 목표가 도달',
  stop_loss: '손절 · 손절선 이탈',
  time_exit: '보유 시간 종료',
  ai_close: 'AI 판단 청산',
  ai_reversal: 'AI 반대 신호',
  exchange_closed: '거래소 청산(수동·외부)',
  EMERGENCY_STOP: '긴급 정지 청산',
  MANUAL_LIVE_CLOSE: '수동 청산',
  MANUAL_PAPER_CLOSE: '수동 청산',
  MANUAL_LIVE_OPEN: '수동 진입',
  MANUAL_PAPER_OPEN: '수동 진입',
  SPIDER_GRID_ADD: '거미줄 추가 진입',
};
export function exitReasonLabel(reason: string | null | undefined): string {
  const raw = String(reason ?? '').trim();
  if (!raw) return '—';
  if (raw.startsWith('SIGNAL:')) {
    const body = raw.slice('SIGNAL:'.length);
    if (body.startsWith('pipeline:')) return `AI 13인 신호 · ${body.slice('pipeline:'.length) || '판단'}`;
    if (body.startsWith('rule:')) return `규칙 신호 · ${body.slice('rule:'.length)}`;
    return `신호 · ${body}`;
  }
  const parts = raw.split(':').filter(Boolean);
  const labelOf = (code: string) => EXIT_REASON_LABEL[code] ?? code;
  if (parts.length <= 1) return labelOf(raw);
  return `${labelOf(parts[0]!)} → ${labelOf(parts.slice(1).join(':'))}`;
}
const sideLabel = (side: string | null): string => {
  const raw = String(side ?? '').trim().toLowerCase();
  if (raw === 'long') return '롱';
  if (raw === 'short') return '숏';
  if (raw === 'buy') return '매수';
  if (raw === 'sell') return '매도';
  return side?.trim() || '—';
};

function Metric({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: string }) {
  return (
    <div data-testid={`tdash-metric-${label}`} style={{
      display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 1,
      padding: '3px 4px', border: `1px solid ${PIXEL.line}`, background: PIXEL.panel, minWidth: 0, textAlign: 'center', margin: -1,
    }}>
      <span style={{ fontFamily: PIXEL_SANS, fontSize: 10, color: PIXEL.textMuted, whiteSpace: 'nowrap' }}>{label}</span>
      <span style={{ fontFamily: PIXEL_MONO, fontSize: 12.5, fontWeight: 700, color: tone ?? PIXEL.text, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: '100%' }}>{value}</span>
      {sub ? <span style={{ fontFamily: PIXEL_MONO, fontSize: 9.5, color: PIXEL.textMuted, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: '100%' }}>{sub}</span> : null}
    </div>
  );
}

/** 매매일지 한 줄 — 종목별로 묶어 매수가·현재가·수익률을 보여준다. */
type TradeGroup = {
  symbol: string;
  side: string;
  quantity: number | null;
  entryPrice: number | null;
  currentPrice: number | null;
  pnlPercent: number | null;
  leverage: number | null;
  /** 청산된 포지션이면 true — 표시 숫자는 청산 시점 최종값으로 고정한다(라이브 값 섞지 않음). */
  closed: boolean;
  statusLabel: string;
  rows: JournalTrade[];
};

/** 포지션 표기 통일 — 롱/숏 + 레버리지 (예: 롱 ×5). 보유종목 표기와 같은 형식. */
const positionLabel = (side: string | null, leverage: number | null | undefined): string => {
  const label = sideLabel(side);
  return leverage != null && Number.isFinite(leverage) && leverage > 0 ? `${label} ×${leverage}` : label;
};

const TRADE_COLUMNS = 'minmax(0,1.3fr) minmax(0,0.7fr) minmax(0,0.7fr) minmax(0,1fr) minmax(0,1fr) minmax(0,0.9fr)';
const JOURNAL_PANEL = { background: PIXEL.panel } as const;

export function TradingDashboard(props: TradingDashboardProps) {
  const { statusLoading, capitalKrw, marketKey, runControlSlot, gridSlot, holdingsSlot, hidePositionsBlock, onSelectSymbol, unrealizedPnl } = props;
  const unrealizedUsdt = unrealizedPnl?.usdt ?? null;
  const unrealizedKrw = unrealizedPnl?.krw ?? null;
  const unrealizedTone = unrealizedUsdt == null || !Number.isFinite(unrealizedUsdt) || unrealizedUsdt === 0
    ? PIXEL.text : unrealizedUsdt > 0 ? PIXEL.green : PIXEL.red;
  // 부호를 보존해 표시한다(0을 '+'로 쓰지 않는다).
  const signedUsdt = (value: number | null) =>
    value == null || !Number.isFinite(value) ? '—' : `${value > 0 ? '+' : value < 0 ? '-' : ''}${Math.abs(value).toLocaleString('ko-KR', { maximumFractionDigits: 2, minimumFractionDigits: 2 })} USDT`;
  const [page, setPage] = useState(1);
  // 매매일지 모드: 실거래/모의를 섞지 않고 버튼으로 전환해 본다(대표 지시 2026-12-19).
  const [journalMode, setJournalMode] = useState<'live' | 'paper'>('live');
  // 대시보드는 항상 현재 회차를 본다(회차 목록에서 상세를 열어도 바뀌지 않는다).
  const sessionId: string | null = null;
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  const [selectedSessionRow, setSelectedSessionRow] = useState<JournalSessionSummary | null>(null);
  // 회차 상세는 대시보드의 현재 회차(sessionId)와 분리한다 — 회차 목록에서 눌러도 대시보드(현재차)는 그대로.
  const [detailSessionId, setDetailSessionId] = useState<string | null>(null);
  const [tradeDetailSymbol, setTradeDetailSymbol] = useState<string | null>(null);
  const [resumeBusy, setResumeBusy] = useState(false);
  const [resumeNotice, setResumeNotice] = useState('');

  const handleResume = useCallback(async () => {
    if (resumeBusy) return;
    setResumeBusy(true);
    setResumeNotice('');
    try {
      const response = await authorizedFetch('/api/trade-automation/resume', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmation: 'RESUME_MEMBER_TRADING' }),
      });
      const payload = await response.json().catch(() => null) as { error?: string } | null;
      if (!response.ok) throw new Error(payload?.error ?? 'RESUME_FAILED');
      setResumeNotice('즉시정지를 해제했습니다.');
      props.onResumed();
    } catch {
      setResumeNotice('즉시정지를 해제하지 못했습니다.');
    } finally {
      setResumeBusy(false);
    }
  }, [resumeBusy, props]);

  const journalQuery = useQuery({
    queryKey: ['trade-journal-dashboard', page, marketKey, sessionId, journalMode],
    queryFn: async () => {
      const session = sessionId ? `&session=${encodeURIComponent(sessionId)}` : '';
      const response = await authorizedFetch(`/api/trade-automation/journal-dashboard?page=${page}&pageSize=10&market=${marketKey}${session}&mode=${journalMode}`, { cache: 'no-store' });
      if (!response.ok) throw new Error('매매일지를 확인할 수 없습니다.');
      return await response.json() as JournalResponse;
    },
    staleTime: 1_000,
    // 대시보드·매매일지 자동 갱신(대표 지시 2026-12-19): 3초마다, 백그라운드에서도 갱신한다.
    refetchInterval: 3_000,
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: true,
    retry: 1,
  });

  // 회차 상세 전용 조회 — 선택한 회차의 요약·체결만 읽고 대시보드 데이터는 건드리지 않는다.
  const detailQuery = useQuery({
    queryKey: ['trade-journal-session-detail', marketKey, detailSessionId, journalMode],
    enabled: detailOpen && Boolean(detailSessionId),
    queryFn: async () => {
      const response = await authorizedFetch(
        `/api/trade-automation/journal-dashboard?page=1&pageSize=100&market=${marketKey}&session=${encodeURIComponent(detailSessionId ?? '')}&mode=${journalMode}`,
        { cache: 'no-store' },
      );
      if (!response.ok) throw new Error('회차 상세를 확인할 수 없습니다.');
      return await response.json() as JournalResponse;
    },
    staleTime: 1_000,
    refetchInterval: detailOpen ? 3_000 : false,
    refetchIntervalInBackground: true,
    refetchOnWindowFocus: true,
    retry: 1,
  });
  const detailData = detailQuery.data ?? null;

  const data = journalQuery.data ?? null;
  const stats = data?.stats ?? null;
  const pnlTone = stats?.netPnlKrw == null ? undefined : stats.netPnlKrw >= 0 ? PIXEL.green : PIXEL.red;
  // 총 자산 = 설정금액(운용 설정 자본) ± 총 수익. 설정금액·수익 중 하나라도 없으면 null('—').
  const settingKrw = stats?.startCapitalKrw ?? capitalKrw ?? null;
  const netPnlKrw = stats?.netPnlKrw ?? null;
  const assetKrw = settingKrw != null && netPnlKrw != null ? settingKrw + netPnlKrw : null;
  const assetTone = assetKrw == null || netPnlKrw == null || netPnlKrw === 0 ? undefined : netPnlKrw > 0 ? PIXEL.green : PIXEL.red;

  /**
   * 매매일지 — 체결 기록을 '포지션(진입→청산)' 단위로 묶는다(새 포지션이 위).
   * - 청산된 포지션: 청산 시점 최종값(매수가·매도가·실현 수익률)으로 고정한다. 라이브 시세를 섞지 않는다.
   * - 보유 중인 포지션만 실시간 평가 수익률을 쓴다.
   * - 서버가 현재 회차 창 안의 체결만 주므로 회차가 새로 시작되면 목록도 자동으로 리셋된다.
   */
  const tradeGroups = useMemo<TradeGroup[]>(() => {
    const trades = data?.trades ?? [];
    const chronological = [...trades].sort((a, b) => (Date.parse(a.time) || 0) - (Date.parse(b.time) || 0));
    const episodes: JournalTrade[][] = [];
    let current: JournalTrade[] | null = null;
    for (const row of chronological) {
      if (current == null) { current = []; episodes.push(current); }
      current.push(row);
      const status = String(row.status ?? '');
      if (status === '청산' || status === '종료') current = null;
    }
    const positionBySymbol = new Map(
      (data?.positions?.items ?? []).map((item) => [String(item.symbol ?? '').toUpperCase(), item]),
    );
    return episodes.reverse().map((episode) => {
      // 같은 포지션 안의 체결은 최신순으로 유지한다(기존 상세 팝업이 역순 정렬로 사용).
      const rows = [...episode].sort((a, b) => (Date.parse(b.time) || 0) - (Date.parse(a.time) || 0));
      const latest = rows[0]!;
      const symbol = String(latest.symbol ?? '').toUpperCase();
      const close = rows.find((row) => String(row.status ?? '') === '청산' || String(row.status ?? '') === '종료') ?? null;
      const entries = rows.filter((row) => ['진입', '추가', '보유'].includes(String(row.status ?? '')));
      const firstEntry = entries[entries.length - 1] ?? null;
      const holding = positionBySymbol.get(symbol);
      const closed = close != null;
      const entryPrice = firstEntry?.price ?? close?.averageEntryPrice ?? null;
      // 청산 포지션: 최종값 고정(청산 체결가·실현 손익률). 보유 포지션만 실시간 평가 사용.
      const pnlPercent = closed
        ? (close.pnlPercent ?? null)
        : (holding?.unrealizedPnlPercent ?? latest.pnlPercent ?? null);
      const statusLabel = closed
        ? (pnlPercent == null ? '청산' : pnlPercent >= 0 ? '익절' : '손절')
        : (holding ? '보유' : '진행중');
      return {
        symbol,
        side: sideLabel(latest.side),
        quantity: latest.quantity,
        entryPrice,
        // 청산: 청산 체결가 고정 / 보유: 실시간 시세(없으면 마지막 체결가)
        currentPrice: closed ? close.price : (holding?.currentPrice ?? latest.price),
        pnlPercent,
        leverage: latest.leverage ?? null,
        closed,
        statusLabel,
        rows,
      };
    });
  }, [data?.trades, data?.positions?.items]);

  const tradeDetail = useMemo(() => {
    if (!tradeDetailSymbol) return null;
    return tradeGroups.find((group) => group.symbol === tradeDetailSymbol) ?? null;
  }, [tradeDetailSymbol, tradeGroups]);

  return (
    <PixelPanel
      bodyStyle={{ padding: 0 }}
      title="실거래 실시간 현황"
      right={<PixelChip tone={journalQuery.isError ? 'error' : journalQuery.isLoading ? 'idle' : 'ok'}>
        {journalQuery.isError ? '일지 확인 불가' : journalQuery.isLoading ? '조회 중' : clock(data?.generatedAt ?? null)}
      </PixelChip>}
    >
      {/* 실거래 실시간 현황 — 대시보드 최상단 */}
      {gridSlot ? <div data-testid="tdash-grid-section">{gridSlot}</div> : null}

      {/* 1) 성과 지표 — 3칸 × 2줄: 작동시간 / 거래수 / 승률, 시작 자금 / 미실현 손익 / 수익금 합계 */}
      <div className="tdash-metrics" style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 0 }} data-testid="tdash-metrics">
        <Metric label="작동시간" value={duration(stats?.runningMs ?? null)} />
        <Metric label="거래수" value={stats ? `${stats.tradeCount}건` : '—'} />
        <Metric label="승률" value={pct(stats?.winRateAll ?? null)} />
        <Metric label="미실현 손익" value={signedUsdt(unrealizedUsdt)} sub={signedWon(unrealizedKrw)} tone={unrealizedTone} />
        <Metric label="총 수익" value={signedWon(stats?.netPnlKrw ?? null)} tone={pnlTone} />
        <Metric
          label="총 자산"
          value={signedWon(assetKrw)}
          sub={settingKrw != null ? `설정 ${won(settingKrw)}` : undefined}
          tone={assetTone}
        />
      </div>

      {/* 1-2) 보유종목 (코인선물 실거래 보유 행) */}
      {holdingsSlot ? (
        <div data-testid="tdash-holdings-section">
          <div style={{ padding: '2px 4px', borderTop: `1px solid ${PIXEL.line}`, borderBottom: `1px solid ${PIXEL.line}`, background: PIXEL.panelAlt, textAlign: 'center', fontFamily: PIXEL_SANS, fontSize: 12, fontWeight: 700, color: PIXEL.text }}>
            보유종목
          </div>
          {holdingsSlot}
        </div>
      ) : null}

      {/* 2) 보유 포지션 */}
      {hidePositionsBlock ? null : <div style={{ marginTop: 2 }} data-testid="tdash-positions-block">
        <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'center', gap: 6, marginBottom: 2 }}>
          <span style={{ fontFamily: PIXEL_SANS, fontSize: 12, fontWeight: 700, color: PIXEL.text }}>보유포지션 <span style={{ color: PIXEL.gold }}>자동</span></span>
          <span style={{ fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>
            {data?.positions?.blocker ? '확인 중' : `${data?.positions?.items?.length ?? 0}종목`}
          </span>
        </div>
        {data?.positions?.items?.length ? (
          <div
            style={{ border: `1px solid ${PIXEL.line}`, borderLeft: `3px solid ${PIXEL.green}`, background: PIXEL.panel, padding: '2px 4px', display: 'flex', flexDirection: 'column', gap: 0 }}
            data-testid="tdash-positions"
          >
            {data.positions.items.map((row, index) => {
              const selectable = Boolean(onSelectSymbol && row.symbol);
              const unrealized = row.unrealizedPnl;
              const cellStyle = { minWidth: 0, paddingRight: 4, whiteSpace: 'nowrap' as const, overflow: 'hidden', textOverflow: 'ellipsis' };
              return (
              <button
                key={row.key}
                type="button"
                data-testid={`tdash-position-${row.symbol ?? 'unknown'}`}
                disabled={!selectable}
                onClick={() => { if (row.symbol) onSelectSymbol?.(row.symbol); }}
                title={selectable ? '클릭하면 위 차트가 이 종목으로 전환됩니다' : ''}
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'minmax(0,0.9fr) minmax(0,0.8fr) minmax(0,0.9fr) minmax(0,1.9fr)',
                  gap: 0,
                  padding: '3px 0',
                  fontFamily: PIXEL_MONO, fontSize: 10.5, lineHeight: 1.5, color: PIXEL.text,
                  background: 'transparent', border: 'none',
                  borderTop: index === 0 ? 'none' : `1px solid ${PIXEL.line}`,
                  textAlign: 'left', width: '100%', cursor: selectable ? 'pointer' : 'default',
                }}
              >
                <span style={{ ...cellStyle, fontWeight: 700 }}>{row.symbol ?? '—'}{row.leverage ? ` ×${row.leverage}` : ''}{row.side ? ` ${sideLabel(row.side)}` : ''}</span>
                <span style={cellStyle}>수량 {num(row.quantity, 6)}</span>
                <span style={cellStyle}>평단 {price(row.averageEntryPrice)}</span>
                <span style={{ ...cellStyle, paddingRight: 0, color: PIXEL.gold }}>손절 {price(row.stopPrice ?? null)}{row.targetPrices?.length ? ` · 목표 ${price(row.targetPrices[0]!)}` : ''}{unrealized != null ? ` · 평가 ${unrealized >= 0 ? '+' : ''}${num(unrealized, 2)}${String(row.market ?? '').includes('FUTURE') ? ' USDT' : ''}` : ''}</span>
              </button>
              );
            })}
          </div>
        ) : (
          <div style={{ border: `1px solid ${PIXEL.line}`, background: PIXEL.panel, padding: '6px', textAlign: 'center', fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted }} data-testid="tdash-positions-empty" data-positions-blocker={data?.positions?.blocker ?? ''}>
            {data?.positions?.blocker ? '확인 중' : '보유 포지션 없음'}
          </div>
        )}
      </div>}

      {/* 3) 매매일지 — 종목명 / 포지션 / 상태 / 매수가 / 현재가 / 수익률 (가로 스크롤 없음) */}
      <div style={{ marginTop: 2 }}>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr auto 1fr', alignItems: 'center', gap: 6, marginBottom: 2, padding: '2px 4px', borderTop: `1px solid ${PIXEL.line}` }}>
          <span style={{ justifySelf: 'start', display: 'flex', gap: 4 }}>
            <button type="button" data-testid="tdash-journal-live" onClick={() => { setJournalMode('live'); setPage(1); }}
              style={{ fontFamily: PIXEL_SANS, fontSize: 10, fontWeight: journalMode === 'live' ? 800 : 500, color: journalMode === 'live' ? PIXEL.gold ?? PIXEL.text : PIXEL.textMuted, background: 'transparent', border: `1px solid ${journalMode === 'live' ? PIXEL.line : 'transparent'}`, padding: '1px 5px', cursor: 'pointer' }}>실거래</button>
            <button type="button" data-testid="tdash-journal-paper" onClick={() => { setJournalMode('paper'); setPage(1); }}
              style={{ fontFamily: PIXEL_SANS, fontSize: 10, fontWeight: journalMode === 'paper' ? 800 : 500, color: journalMode === 'paper' ? PIXEL.gold ?? PIXEL.text : PIXEL.textMuted, background: 'transparent', border: `1px solid ${journalMode === 'paper' ? PIXEL.line : 'transparent'}`, padding: '1px 5px', cursor: 'pointer' }}>모의</button>
          </span>
          <span style={{ fontFamily: PIXEL_SANS, fontSize: 12, fontWeight: 700, color: PIXEL.text, textAlign: 'center' }}>매매일지{journalMode === 'paper' ? ' · 모의' : ''}</span>
          <span style={{ justifySelf: 'end' }}><PixelButton data-testid="tdash-sessions-open" onClick={() => setSessionsOpen(true)}>전체</PixelButton></span>
        </div>
        <div style={{ ...JOURNAL_PANEL, border: `1px solid ${PIXEL.line}`, overflow: 'hidden' }}>
          <div style={{ display: 'grid', gridTemplateColumns: TRADE_COLUMNS, gap: 0, padding: '2px 4px', borderBottom: `1px solid ${PIXEL.line}`, background: PIXEL.panel, fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted, textAlign: 'left' }}>
            <span>종목명</span><span>포지션</span><span>상태</span><span>매수가</span><span>현재가</span><span>수익률</span>
          </div>
          {tradeGroups.length ? (
            <div data-testid="tdash-trades" style={{ display: 'flex', flexDirection: 'column' }}>
              {tradeGroups.map((group, index) => (
                <button
                  key={`${group.symbol}:${index}`}
                  type="button"
                  data-testid={`tdash-trade-${index + 1}`}
                  onClick={() => setTradeDetailSymbol(group.symbol)}
                  style={{ display: 'grid', gridTemplateColumns: TRADE_COLUMNS, gap: 0, alignItems: 'center', padding: '2px 4px', border: 'none', borderTop: index === 0 ? 'none' : `1px solid ${PIXEL.line}`, background: 'transparent', fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.text, textAlign: 'left', width: '100%', cursor: 'pointer' }}
                >
                  <span style={{ minWidth: 0, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {group.symbol}
                  </span>
                  <span style={{ color: group.side === '롱' || group.side === '매수' ? PIXEL.green : group.side === '숏' || group.side === '매도' ? PIXEL.red : PIXEL.textMuted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{positionLabel(group.side, group.leverage)}</span>
                  <span style={{ color: group.closed ? pnlColorOf(group.pnlPercent) : PIXEL.text, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{group.statusLabel}</span>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{price(group.entryPrice)}</span>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{price(group.currentPrice)}</span>
                  <span style={{ color: pnlColorOf(group.pnlPercent), fontWeight: 700 }}>{pct(group.pnlPercent)}</span>
                </button>
              ))}
            </div>
          ) : (
            <div data-testid="tdash-trades-empty" style={{ padding: '12px 8px', textAlign: 'center', fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted }}>
              {journalQuery.isError ? '매매일지를 읽지 못했습니다.' : '매매 기록 없음'}
            </div>
          )}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, marginTop: 6 }}>
          <PixelButton disabled={page <= 1 || journalQuery.isFetching} onClick={() => setPage((value) => Math.max(1, value - 1))}>이전</PixelButton>
          <span style={{ fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted }} data-testid="tdash-page">{data?.page ?? page}{data ? ` / ${Math.max(1, Math.ceil(data.total / data.pageSize))}` : ''}</span>
          <PixelButton disabled={!data?.hasNext || journalQuery.isFetching} onClick={() => setPage((value) => value + 1)}>다음</PixelButton>
        </div>
        {runControlSlot ? <div style={{ marginTop: 3, borderTop: `1px solid ${PIXEL.line}`, paddingTop: 3 }}>{runControlSlot}</div> : null}
      </div>


      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, marginTop: 3, flexWrap: 'wrap' }} data-testid="tdash-run-control">
        {statusLoading ? (
          <span data-testid="tdash-status-loading" style={{ fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>확인 중…</span>
        ) : null}
        {props.blocked ? (
          <span data-testid="tdash-resume">
            <PixelButton tone="gold" disabled={resumeBusy} onClick={() => void handleResume()}>
              {resumeBusy ? '해제 중' : '즉시정지 해제'}
            </PixelButton>
          </span>
        ) : null}
      </div>
      {resumeNotice ? (
        <p role="status" style={{ margin: '6px 0 0', textAlign: 'center', fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.text }}>{resumeNotice}</p>
      ) : null}

      {/* 종목 상세 — 언제 진입해서 얼마에 팔았는지 중앙 팝업 */}
      {tradeDetail ? (
        <div role="dialog" aria-modal="true" data-testid="tdash-trade-detail"
          style={{ position: 'fixed', inset: 0, background: '#00000088', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 62, padding: 12 }}
          onClick={() => setTradeDetailSymbol(null)}>
          <div onClick={(event) => event.stopPropagation()}
            style={{ width: 'min(560px, 94vw)', maxHeight: '80vh', overflowY: 'auto', background: PIXEL.shell, border: `1px solid ${PIXEL.line}`, borderRadius: 10, padding: 14 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
              <h2 style={{ margin: 0, fontFamily: PIXEL_SANS, fontSize: 14, fontWeight: 800, color: PIXEL.text }}>
                {tradeDetail.symbol} · {positionLabel(tradeDetail.side, tradeDetail.leverage)}
              </h2>
              <span style={{ flex: 1 }} />
              <PixelButton onClick={() => setTradeDetailSymbol(null)}>닫기</PixelButton>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 4, marginBottom: 8 }}>
              <Metric label="매수가" value={price(tradeDetail.entryPrice)} />
              <Metric label="매도가" value={price(tradeDetail.rows.find((row) => row.status === '청산')?.price ?? null)} />
              <Metric label="수익률" value={pct(tradeDetail.pnlPercent)} tone={pnlColorOf(tradeDetail.pnlPercent)} />
              <Metric label="수량" value={num(tradeDetail.quantity, 6)} />
              <Metric label="진입 시각" value={clockSeconds(tradeDetail.rows.filter((row) => row.status !== '청산').slice(-1)[0]?.time ?? null)} />
              <Metric label="청산 시각" value={clockSeconds(tradeDetail.rows.find((row) => row.status === '청산')?.time ?? null)} />
              <Metric label="청산 사유" value={exitReasonLabel(tradeDetail.rows.find((row) => row.status === '청산')?.reason ?? null)} />
              <Metric label="진입 사유" value={exitReasonLabel(tradeDetail.rows.find((row) => row.status === '진입')?.reason ?? null)} />
            </div>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontFamily: PIXEL_MONO, fontSize: 10.5 }}>
              <thead>
                <tr>{['시각', '구분', '수량', '가격', '손익', '수익률', '사유'].map((head) => <th key={head} style={TH}>{head}</th>)}</tr>
              </thead>
              <tbody>
                {[...tradeDetail.rows].reverse().map((row) => (
                  <tr key={row.id} data-testid={`tdash-trade-event-${row.id}`}>
                    <td style={TD}>{clockSeconds(row.time)}</td>
                    <td style={TD}>{row.status}</td>
                    <td style={TD}>{num(row.quantity, 6)}</td>
                    <td style={TD}>{price(row.price)}</td>
                    <td style={{ ...TD, color: pnlColorOf(row.pnlKrw), fontWeight: 700 }}>{signedWon(row.pnlKrw)}</td>
                    <td style={{ ...TD, color: pnlColorOf(row.pnlPercent) }}>{pct(row.pnlPercent)}</td>
                    <td style={{ ...TD, whiteSpace: 'normal', textAlign: 'left', color: row.reason ? PIXEL.text : PIXEL.textMuted }} data-testid={`tdash-trade-reason-${row.id}`}>{exitReasonLabel(row.reason)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}

      {/* 전체 — 회차 / 승률 / 수익률 / 기간 목록 */}
      {sessionsOpen ? (
        <div role="dialog" aria-modal="true" data-testid="tdash-sessions-modal"
          style={{ position: 'fixed', inset: 0, background: '#00000088', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 60, padding: 12 }}
          onClick={() => setSessionsOpen(false)}>
          <div onClick={(event) => event.stopPropagation()}
            style={{ width: 'min(560px, 94vw)', maxHeight: '78vh', overflowY: 'auto', background: PIXEL.shell, border: `1px solid ${PIXEL.line}`, borderRadius: 10, padding: 14 }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto minmax(0, 1fr)', alignItems: 'center', gap: 8, marginBottom: 8 }}>
              <span aria-hidden="true" />
              <h2 style={{ margin: 0, fontFamily: PIXEL_SANS, fontSize: 14, fontWeight: 800, color: PIXEL.text, textAlign: 'center', whiteSpace: 'nowrap' }}>회차 목록</h2>
              <span style={{ justifySelf: 'end', whiteSpace: 'nowrap' }}><PixelButton onClick={() => setSessionsOpen(false)}>닫기</PixelButton></span>
            </div>
            <div style={{ border: `1px solid ${PIXEL.line}`, borderRadius: 6, overflow: 'hidden' }}>
              <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0,0.7fr) minmax(0,0.9fr) minmax(0,0.9fr) minmax(0,2fr)', padding: '5px 8px', borderBottom: `1px solid ${PIXEL.line}`, background: PIXEL.panelAlt, fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>
                <span>회차</span><span>승률</span><span>수익률</span><span>기간</span>
              </div>
              {data?.sessions?.length ? data.sessions.map((row, index) => (
                <button
                  key={row.id}
                  type="button"
                  data-testid={`tdash-session-${row.id}`}
                  onClick={() => { setSelectedSessionRow(row); setDetailSessionId(row.id); setSessionsOpen(false); setDetailOpen(true); }}
                  style={{ display: 'grid', gridTemplateColumns: 'minmax(0,0.7fr) minmax(0,0.9fr) minmax(0,0.9fr) minmax(0,2fr)', padding: '6px 8px', border: 'none', borderTop: index === 0 ? 'none' : `1px solid ${PIXEL.line}`, background: 'transparent', fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.text, textAlign: 'left', width: '100%', cursor: 'pointer' }}
                >
                  <span style={{ fontWeight: 700, color: PIXEL.gold }}>{row.roundNo != null ? `${row.roundNo}회차` : '회차'}</span>
                  <span>{row.winRate == null ? '—' : `${row.winRate.toFixed(1)}%`}</span>
                  <span style={{ color: pnlColorOf(row.returnPercent), fontWeight: 700 }}>{pct(row.returnPercent)}</span>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {clock(row.startedAt)} ~ {row.endedAt ? clock(row.endedAt) : '진행 중'}
                  </span>
                </button>
              )) : (
                <p style={{ margin: 0, padding: '10px', fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted }}>작동 기록 없음</p>
              )}
            </div>
          </div>
        </div>
      ) : null}

      {/* 회차 상세 — 선택한 회차의 요약과 체결 상세 */}
      {detailOpen ? (() => {
        const summary: JournalSessionSummary | null = detailData?.session && selectedSessionRow && detailData.session.id === selectedSessionRow.id
          ? { ...selectedSessionRow, ...detailData.session }
          : (detailData?.session ?? selectedSessionRow);
        const roundLabel = summary?.roundNo != null ? `${summary.roundNo}회차 상세` : '회차 상세';
        return (
        <div role="dialog" aria-modal="true" data-testid="tdash-session-detail"
          style={{ position: 'fixed', inset: 0, background: '#00000088', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 61, padding: 12 }}
          onClick={() => setDetailOpen(false)}>
          <div onClick={(event) => event.stopPropagation()}
            style={{ width: 'min(820px, 94vw)', maxHeight: '84vh', overflowY: 'auto', background: PIXEL.shell, border: `1px solid ${PIXEL.line}`, borderRadius: 10, padding: 14 }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto auto', alignItems: 'center', gap: 8, marginBottom: 8 }}>
              <span aria-hidden="true" />
              <h2 style={{ margin: 0, minWidth: 0, fontFamily: PIXEL_SANS, fontSize: 14, fontWeight: 800, color: PIXEL.text, textAlign: 'center', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {roundLabel} · {summary ? `${clock(summary.startedAt)} ~ ${summary.endedAt ? clock(summary.endedAt) : '진행 중'}` : '—'}
              </h2>
              <span style={{ justifySelf: 'end', whiteSpace: 'nowrap' }}><PixelButton onClick={() => setDetailOpen(false)}>닫기</PixelButton></span>
            </div>
            <div data-testid="tdash-session-summary" style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 0, marginBottom: 6 }}>
              <Metric label="시작금액" value={won(summary?.startBalanceKrw)} />
              <Metric label="최종잔액" value={won(summary?.endBalanceKrw)} />
              <Metric label="총수익" value={signedWon(summary?.totalPnlKrw)} tone={pnlColorOf(summary?.totalPnlKrw)} />
              <Metric label="청산 건수" value={`${summary?.closedTradeCount ?? 0}건`} />
            </div>
            {(() => {
              // 포지션(매수/매도)도 손익도 없는 빈 진입 행은 상세에서 지운다(대표 지시 2026-12-19).
              const detailTrades = (detailData?.trades ?? []).filter((row) => {
                const status = String(row.status ?? '');
                if (status === '청산' || status === '종료') return true;
                const hasSide = Boolean(String(row.side ?? '').trim());
                const hasPnl = row.pnlKrw != null || row.pnlPercent != null;
                return hasSide || hasPnl;
              });
              return detailTrades.length ? (
              <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1.2fr) minmax(0,0.6fr) minmax(0,1fr) minmax(0,0.75fr) minmax(0,0.6fr) minmax(0,1.9fr)', gap: 0, border: `1px solid ${PIXEL.line}` }}>
                {['종목명', '포지션', '손익', '수익률', '구분', '사유'].map((head) => (
                  <span key={head} style={{ padding: '4px 4px', textAlign: 'center', fontFamily: PIXEL_MONO, fontSize: 10, fontWeight: 600, color: PIXEL.textMuted, background: PIXEL.panel, borderBottom: `1px solid ${PIXEL.line}`, whiteSpace: 'nowrap' }}>{head}</span>
                ))}
                {detailTrades.map((row, index) => {
                  const cell = { minWidth: 0, padding: '3px 4px', textAlign: 'center' as const, fontFamily: PIXEL_MONO, fontSize: 10.5, whiteSpace: 'nowrap' as const, overflow: 'hidden', textOverflow: 'ellipsis', borderTop: index === 0 ? 'none' : `1px solid ${PIXEL.line}` };
                  return (
                    <div key={row.id} data-testid={`tdash-session-trade-${row.id}`} title="클릭하면 이 종목의 체결과 청산 사유를 자세히 봅니다" onClick={() => setTradeDetailSymbol(row.symbol)} style={{ display: 'contents', cursor: 'pointer' }}>
                      <span style={{ ...cell, fontWeight: 700 }}>{row.symbol}</span>
                      <span style={{ ...cell, color: sideLabel(row.side) === '롱' || sideLabel(row.side) === '매수' ? PIXEL.green : sideLabel(row.side) === '숏' || sideLabel(row.side) === '매도' ? PIXEL.red : PIXEL.text }}>{positionLabel(row.side, row.leverage)}</span>
                      <span style={{ ...cell, color: pnlColorOf(row.pnlKrw), fontWeight: 700 }}>{signedWon(row.pnlKrw)}</span>
                      <span style={{ ...cell, color: pnlColorOf(row.pnlPercent) }}>{pct(row.pnlPercent)}</span>
                      <span style={{ ...cell, color: sessionEventLabel(row) === '익절' ? PIXEL.green : sessionEventLabel(row) === '손절' ? PIXEL.red : PIXEL.textMuted, fontWeight: 700 }}>{sessionEventLabel(row)}</span>
                      <span style={{ ...cell, textAlign: 'left', color: row.reason ? PIXEL.text : PIXEL.textMuted }} data-testid={`tdash-session-reason-${row.id}`}>{row.status === '청산' || row.status === '종료' ? exitReasonLabel(row.reason) : (row.reason ? exitReasonLabel(row.reason) : '—')}</span>
                    </div>
                  );
                })}
              </div>
            ) : (
              <p style={{ margin: 0, fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted }}>
                {detailQuery.isFetching ? '불러오는 중…' : '체결 기록 없음'}
              </p>
            );
            })()}
          </div>
        </div>
        );
      })() : null}
    </PixelPanel>
  );
}

const TH = {
  padding: '5px 6px', textAlign: 'center' as const, whiteSpace: 'nowrap' as const,
  color: PIXEL.textMuted, background: PIXEL.panelAlt, borderBottom: `1px solid ${PIXEL.line}`, fontWeight: 600,
};
const TD = {
  padding: '5px 6px', textAlign: 'center' as const, whiteSpace: 'nowrap' as const, color: PIXEL.text, borderBottom: `1px solid ${PIXEL.line}`,
};

export default TradingDashboard;
