/**
 * 트레이딩 탭 대시보드 — 매매내역 중심.
 *
 * 위→아래: 성과 지표(승률·수익금·거래수·평균수익·작동시간·자금) → 보유포지션
 * → 매매내역(10건 + 페이지) → 맨 아래 작동/정지 스위치.
 *
 * 정직 규칙:
 * - 서버가 null 을 주면 0 이 아니라 '—' 로 쓴다.
 * - 이 화면은 주문을 내지 않는다. 작동/정지 스위치는 자동매매 실행 상태만 바꾼다.
 */
import { useCallback, useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { PixelButton, PixelChip, PixelPanel } from '@/components/pixel/ui';
import { authorizedFetch } from '@/lib/auth-fetch';
import { PIXEL, PIXEL_MONO, PIXEL_SANS } from '@/lib/pixel-floor';

type JournalTrade = {
  id: string; time: string; market: string | null; symbol: string; side: string | null;
  quantity: number | null; price: number | null; pnlKrw: number | null; pnlPercent: number | null;
  status: string; source: string; strategy: string | null;
};

type JournalPosition = {
  key: string; market: string | null; symbol: string | null; side: string | null;
  quantity: number | null; averageEntryPrice: number | null; marketValue: number | null;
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
  session?: { id: string; startedAt: string; endedAt: string | null; status: 'OPEN' | 'CLOSED'; stopReason: string | null; tradeCount: number } | null;
  sessions?: Array<{ id: string; startedAt: string; endedAt: string | null; status: 'OPEN' | 'CLOSED'; stopReason: string | null }>;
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
  /** 설정 탭(자동매매 정책)에서 읽은 값 — 계산기가 임의 기본값을 쓰지 않게 한다. */
  capitalSharePercent: number | null;
  policyLeverage: number | null;
  /** 현재 탭의 4시장 키 — 매매내역·보유포지션을 이 시장만 보여준다. */
  marketKey: 'domestic_stock' | 'us_stock' | 'crypto_spot' | 'crypto_futures';
  /** 작동/작동중 버튼 — 매매일지 칸 안(페이지 이동 버튼 아래)에 들어간다. */
  runControlSlot?: React.ReactNode;
  /** 코인선물 거미줄 엔진 현황 — 같은 대시보드 안에 합쳐 카드가 2개로 보이지 않게 한다. */
  gridSlot?: React.ReactNode;
  /** 코인선물: 기존 보유포지션 블록을 숨기고 대시보드 위 별도 패널을 쓴다. */
  hidePositionsBlock?: boolean;
};

const num = (value: number | null | undefined, digits = 0) =>
  value == null || !Number.isFinite(value) ? '—' : value.toLocaleString('ko-KR', { maximumFractionDigits: digits, minimumFractionDigits: digits });
const pct = (value: number | null | undefined) =>
  value == null || !Number.isFinite(value) ? '—' : `${value >= 0 ? '+' : ''}${value.toFixed(2)}%`;
const won = (value: number | null | undefined) =>
  value == null || !Number.isFinite(value) ? '—' : `${Math.round(value).toLocaleString('ko-KR')}원`;
const clock = (iso: string | null) => {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  return new Date(ms).toLocaleString('ko-KR', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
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

function Metric({ label, value, note, tone }: { label: string; value: string; note?: string; tone?: string }) {
  return (
    <div data-testid={`tdash-metric-${label}`} style={{
      display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2, padding: '7px 9px',
      border: `1px solid ${PIXEL.line}`, background: PIXEL.bg, minWidth: 0, textAlign: 'center',
    }}>
      <span style={{ fontFamily: PIXEL_SANS, fontSize: 10.5, color: PIXEL.textMuted, whiteSpace: 'nowrap' }}>{label}</span>
      <span style={{ fontFamily: PIXEL_MONO, fontSize: 14, fontWeight: 700, color: tone ?? PIXEL.text, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{value}</span>
      {note ? <span style={{ fontFamily: PIXEL_MONO, fontSize: 9.5, color: PIXEL.textMuted, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{note}</span> : null}
    </div>
  );
}

export function TradingDashboard(props: TradingDashboardProps) {
  const { statusLoading, capitalKrw, marketLabel, onOpenSettings, blocked, onResumed, marketKey, runControlSlot, gridSlot, hidePositionsBlock } = props;
  const [page, setPage] = useState(1);
  // 회차(작동~종료) 선택: null 이면 현재/최근 회차.
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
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
      setResumeNotice('즉시정지를 해제했습니다. 이제 자동을 누를 수 있습니다.');
      onResumed();
    } catch {
      setResumeNotice('즉시정지를 해제하지 못했습니다. 잠시 후 다시 시도해 주세요.');
    } finally {
      setResumeBusy(false);
    }
  }, [resumeBusy, onResumed]);

  const journalQuery = useQuery({
    queryKey: ['trade-journal-dashboard', page, marketKey, sessionId],
    queryFn: async () => {
      const session = sessionId ? `&session=${encodeURIComponent(sessionId)}` : '';
      const response = await authorizedFetch(`/api/trade-automation/journal-dashboard?page=${page}&pageSize=10&market=${marketKey}${session}`, { cache: 'no-store' });
      if (!response.ok) throw new Error('매매일지를 확인할 수 없습니다.');
      return await response.json() as JournalResponse;
    },
    staleTime: 5_000,
    // 실거래 현황은 스스로 갱신한다(수동 새로고침 없이).
    refetchInterval: 12_000,
    refetchOnWindowFocus: true,
    retry: 1,
  });

  const data = journalQuery.data ?? null;
  const stats = data?.stats ?? null;


  const pnlTone = stats?.netPnlKrw == null ? undefined : stats.netPnlKrw >= 0 ? PIXEL.green : PIXEL.red;

  return (
    <PixelPanel
      title={`자동매매 실적 · ${marketLabel}`}
      right={<PixelChip tone={journalQuery.isError ? 'error' : journalQuery.isLoading ? 'idle' : 'ok'}>
        {journalQuery.isError ? '일지 확인 불가' : journalQuery.isLoading ? '조회 중' : `갱신 ${clock(data?.generatedAt ?? null)}`}
      </PixelChip>}
    >
      {/* 1) 성과 지표 */}
      <div className="tdash-metrics" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(112px, 1fr))', gap: 6 }} data-testid="tdash-metrics">
        <Metric label="승률 (최근 24시간)" value={pct(stats?.winRate24h ?? null)} note={`청산 ${stats?.recent24hCount ?? 0}건`} />
        <Metric label="승률 (전체)" value={pct(stats?.winRateAll ?? null)} note={`청산 ${stats?.tradeCount ?? 0}건`} />
        <Metric label="수익금 합계" value={won(stats?.netPnlKrw ?? null)} note="청산 손익 누계" tone={pnlTone} />
        <Metric label="거래수" value={stats ? `${stats.tradeCount}건` : '—'} note="손익 확인된 청산" />
        <Metric label="평균수익" value={won(stats?.avgPnlKrw ?? null)} note={`건당 ${pct(stats?.avgPnlPercent ?? null)}`} tone={pnlTone} />
        <Metric label="작동시간" value={duration(stats?.runningMs ?? null)} note={stats?.runningSince ? `시작 ${clock(stats.runningSince)}` : '시작 기록 없음'} />
        <Metric label={`시작 자금 (${marketLabel})`} value={won(stats?.startCapitalKrw ?? capitalKrw)} note="환경설정 시장 투입자본" />
        <Metric label="총자금" value={won(stats?.totalCapitalKrw ?? null)} note="시장 투입자본 + 청산 손익" tone={pnlTone} />
      </div>

      {stats?.sampleNote ? (
        <p style={{ margin: '6px 0 0', fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted, lineHeight: 1.6 }}>{stats.sampleNote}</p>
      ) : null}

      {/* 코인선물 거미줄 엔진 — 별도 카드가 아니라 이 대시보드 안 섹션으로 합친다. */}
      {gridSlot ? <div data-testid="tdash-grid-section" style={{ marginTop: 10 }}>{gridSlot}</div> : null}

      {/* 2) 보유 포지션 — 이 시장에서 자동매매가 실제로 산 것만, 시장당 1칸 */}
      {hidePositionsBlock ? null : <div style={{ marginTop: 10 }} data-testid="tdash-positions-block">
        <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'center', flexWrap: 'wrap', gap: 6, marginBottom: 4, textAlign: 'center' }}>
          <span style={{ fontFamily: PIXEL_SANS, fontSize: 12, fontWeight: 700, color: PIXEL.text }}>보유포지션 <span style={{ color: PIXEL.gold }}>자동</span></span>
          <span style={{ fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>
            {data?.positions?.blocker ? '체결 대조 준비 중' : `${data?.positions?.items?.length ?? 0}종목 · ${marketLabel} · 실계좌 자동매수만`}
          </span>
        </div>
        {data?.positions?.items?.length ? (
          <div
            style={{ border: `1px solid ${PIXEL.line}`, borderLeft: `3px solid ${PIXEL.green}`, background: PIXEL.shell, borderRadius: 8, padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: 6 }}
            data-testid="tdash-positions"
          >
            <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'center', flexWrap: 'wrap', gap: 8, textAlign: 'center' }}>
              <span style={{ fontFamily: PIXEL_SANS, fontSize: 12.5, fontWeight: 800, color: PIXEL.text }}>{marketLabel} 자동 보유 {data.positions.items.length}종목</span>
              <span style={{ fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>읽기 전용</span>
            </div>
            {data.positions.items.map((row) => (
              <div key={row.key} data-testid={`tdash-position-${row.symbol ?? 'unknown'}`} style={{ display: 'grid', gridTemplateColumns: '1.2fr 1fr 1fr 1fr', gap: '2px 8px', borderTop: `1px dashed ${PIXEL.line}`, paddingTop: 5, fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.text }}>
                <span style={{ fontWeight: 700 }}>{row.symbol ?? '—'}{row.leverage ? ` ×${row.leverage}` : ''}</span>
                <span>수량 {num(row.quantity, 6)}</span>
                <span>평단 {num(row.averageEntryPrice, 2)}</span>
                <span style={{ color: PIXEL.gold }}>손절 {num(row.stopPrice ?? null, 0)}{row.targetPrices?.length ? ` · 목표 ${num(row.targetPrices[0]!, 0)}` : ''}</span>
              </div>
            ))}
          </div>
        ) : (
          <div style={{ border: `1px solid ${PIXEL.line}`, background: PIXEL.shell, padding: '14px 10px', fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted }} data-testid="tdash-positions-empty" data-positions-blocker={data?.positions?.blocker ?? ''}>
            {data?.positions?.blocker
              ? '자동매매 체결 대조가 끝나면 이 자리에 표시됩니다. 잠시 후 자동으로 다시 확인합니다.'
              : `이 시장(${marketLabel})에서 자동매매가 진입한 포지션이 없습니다.`}
          </div>
        )}
      </div>}

      {/* 3) 매매내역 */}
      <div style={{ marginTop: 10 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, marginBottom: 4 }}>
          <span style={{ fontFamily: PIXEL_SANS, fontSize: 12, fontWeight: 700, color: PIXEL.text }}>매매일지 <span style={{ color: PIXEL.gold }}>자동</span></span>
          <span style={{ fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>
            {data?.session
              ? `${clock(data.session.startedAt)}~${data.session.endedAt ? clock(data.session.endedAt) : '진행 중'} · ${data.total}건`
              : (data ? '작동 기록 없음' : '조회 중')}
          </span>
          <span style={{ flex: 1 }} />
          <PixelButton data-testid="tdash-sessions-open" onClick={() => setSessionsOpen(true)}>전체</PixelButton>
        </div>
        {data?.session?.status === 'CLOSED' ? (
          <p style={{ margin: '0 0 4px', fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>
            회차 종료({data.session.stopReason ?? '종료'}) — 요약만 표시합니다. 상세는 ‘전체’에서 회차를 선택하세요.
          </p>
        ) : null}
        {data?.trades?.length ? (
          <div data-testid="tdash-trades" style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {data.trades.map((row, index) => {
              const pnlColor = row.pnlKrw == null ? PIXEL.textMuted : row.pnlKrw >= 0 ? PIXEL.green : PIXEL.red;
              const sideColor = row.side === 'long' || row.side === 'BUY' ? PIXEL.green
                : row.side === 'short' || row.side === 'SELL' ? PIXEL.red : PIXEL.textMuted;
              return (
                <div
                  key={row.id}
                  data-testid={`tdash-trade-${index + 1}`}
                  style={{
                    display: 'grid', gridTemplateColumns: '0.7fr 1.1fr 1.1fr 0.6fr 0.9fr 0.9fr 0.9fr 0.7fr',
                    alignItems: 'center', gap: 4, textAlign: 'center', border: `1px solid ${PIXEL.line}`,
                    background: PIXEL.shell, padding: '5px 8px', fontFamily: PIXEL_MONO, fontSize: 10,
                  }}
                >
                  <span style={{ color: PIXEL.textMuted }}>{clock(row.time)}</span>
                  <span>{row.market ?? '—'}</span>
                  <span style={{ fontWeight: 700, color: PIXEL.text }}>{row.symbol}</span>
                  <span style={{ color: sideColor }}>{row.side ?? '—'}</span>
                  <span>수량 {num(row.quantity, 4)}</span>
                  <span>{num(row.price, 2)}</span>
                  <span style={{ color: pnlColor, fontWeight: 700 }}>
                    {row.pnlKrw == null ? '—' : `${Math.round(row.pnlKrw).toLocaleString('ko-KR')}원`}
                  </span>
                  <span style={{ color: PIXEL.textMuted }}>{row.status}</span>
                </div>
              );
            })}
          </div>
        ) : (
          <div data-testid="tdash-trades-empty" style={{ border: `1px solid ${PIXEL.line}`, background: PIXEL.shell, padding: '14px 10px', fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted }}>
            {journalQuery.isError ? '매매일지를 읽지 못했습니다.' : `이 회차에 ${marketLabel} 자동매매가 체결한 기록이 없습니다.`}
          </div>
        )}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, marginTop: 6 }}>
          <PixelButton disabled={page <= 1 || journalQuery.isFetching} onClick={() => setPage((value) => Math.max(1, value - 1))}>이전 10건</PixelButton>
          <span style={{ fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted }} data-testid="tdash-page">[페이지 {data?.page ?? page}{data ? ` / ${Math.max(1, Math.ceil(data.total / data.pageSize))}` : ''}]</span>
          <PixelButton disabled={!data?.hasNext || journalQuery.isFetching} onClick={() => setPage((value) => value + 1)}>다음 10건</PixelButton>
        </div>
        {/* 작동/작동중 버튼은 매매일지 칸 안에 둔다(대표 지시). */}
        {runControlSlot ? <div style={{ marginTop: 8, borderTop: `1px solid ${PIXEL.line}`, paddingTop: 8 }}>{runControlSlot}</div> : null}
      </div>

      {/* 5) 제어 스위치는 상단 MarketRunControls 한 곳으로 통합했다.
             여기에는 즉시정지 해제(재개 준비)만 남긴다. */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, marginTop: 10, flexWrap: 'wrap' }} data-testid="tdash-run-control">
        {statusLoading ? (
          <span data-testid="tdash-status-loading" style={{ fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>상태 확인 중…</span>
        ) : null}
        {blocked ? (
          <span data-testid="tdash-resume">
            <PixelButton tone="gold" disabled={resumeBusy} onClick={() => void handleResume()}>
              {resumeBusy ? '해제 중' : '즉시정지 해제'}
            </PixelButton>
          </span>
        ) : null}
      </div>
      {blocked ? (
        <p style={{ margin: '6px 0 0', fontFamily: PIXEL_MONO, fontSize: 10, lineHeight: 1.6, color: PIXEL.red }} data-testid="tdash-blocked">
          즉시정지 상태입니다. 위의 ‘즉시정지 해제’를 누른 뒤 자동을 다시 눌러 주세요.
        </p>
      ) : null}
      {resumeNotice ? (
        <p role="status" style={{ margin: '6px 0 0', fontFamily: PIXEL_MONO, fontSize: 10, lineHeight: 1.6, color: PIXEL.text }}>{resumeNotice}</p>
      ) : null}

      {/* 회차(작동~종료) 목록 — 종료된 회차의 상세는 여기서 연다. */}
      {sessionsOpen ? (
        <div role="dialog" aria-modal="true" data-testid="tdash-sessions-modal"
          style={{ position: 'fixed', inset: 0, background: '#00000088', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 60 }}
          onClick={() => setSessionsOpen(false)}>
          <div onClick={(event) => event.stopPropagation()}
            style={{ width: 'min(520px, 92vw)', maxHeight: '76vh', overflowY: 'auto', background: PIXEL.shell, border: `1px solid ${PIXEL.line}`, borderRadius: 10, padding: 14 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
              <h2 style={{ margin: 0, fontFamily: PIXEL_SANS, fontSize: 14, fontWeight: 800, color: PIXEL.text }}>{marketLabel} 회차 목록</h2>
              <span style={{ flex: 1 }} />
              <PixelButton onClick={() => setSessionsOpen(false)}>닫기</PixelButton>
            </div>
            {data?.sessions?.length ? data.sessions.map((row) => (
              <button
                key={row.id}
                type="button"
                data-testid={`tdash-session-${row.id}`}
                onClick={() => { setSessionId(row.id); setPage(1); setSessionsOpen(false); setDetailOpen(true); }}
                style={{ display: 'flex', width: '100%', alignItems: 'center', gap: 8, padding: '8px 10px', marginBottom: 6, cursor: 'pointer', textAlign: 'left', background: row.id === data.session?.id ? '#ffffff10' : 'transparent', border: `1px solid ${PIXEL.line}`, borderRadius: 6, fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.text }}
              >
                <span style={{ flex: 1 }}>{clock(row.startedAt)} ~ {row.endedAt ? clock(row.endedAt) : '진행 중'}</span>
                <span style={{ color: row.status === 'OPEN' ? PIXEL.green : PIXEL.textMuted }}>{row.status === 'OPEN' ? '작동 중' : '종료'}</span>
                <span style={{ color: PIXEL.textMuted }}>{row.stopReason ?? ''}</span>
              </button>
            )) : (
              <p style={{ margin: 0, fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted }}>아직 작동 기록이 없습니다.</p>
            )}
          </div>
        </div>
      ) : null}

      {/* 회차 상세 — 선택한 회차의 체결/청산 내역 */}
      {detailOpen ? (
        <div role="dialog" aria-modal="true" data-testid="tdash-session-detail"
          style={{ position: 'fixed', inset: 0, background: '#00000088', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 61 }}
          onClick={() => setDetailOpen(false)}>
          <div onClick={(event) => event.stopPropagation()}
            style={{ width: 'min(720px, 94vw)', maxHeight: '80vh', overflowY: 'auto', background: PIXEL.shell, border: `1px solid ${PIXEL.line}`, borderRadius: 10, padding: 14 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
              <h2 style={{ margin: 0, fontFamily: PIXEL_SANS, fontSize: 14, fontWeight: 800, color: PIXEL.text }}>
                회차 상세 · {data?.session ? `${clock(data.session.startedAt)} ~ ${data.session.endedAt ? clock(data.session.endedAt) : '진행 중'}` : '—'}
              </h2>
              <span style={{ flex: 1 }} />
              <PixelButton onClick={() => setDetailOpen(false)}>닫기</PixelButton>
            </div>
            {data?.trades?.length ? (
              <div style={{ overflowX: 'auto', border: `1px solid ${PIXEL.line}` }}>
                <table style={TABLE}>
                  <thead><tr>{['시간', '종목', '방향', '수량', '가격', '상태'].map((head) => <th key={head} style={TH}>{head}</th>)}</tr></thead>
                  <tbody>
                    {data.trades.map((row) => (
                      <tr key={row.id}>
                        <td style={TD}>{clock(row.time)}</td>
                        <td style={TD}>{row.symbol}</td>
                        <td style={TD}>{row.side ?? '—'}</td>
                        <td style={TD}>{num(row.quantity, 6)}</td>
                        <td style={TD}>{num(row.price, 2)}</td>
                        <td style={TD}>{row.status}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p style={{ margin: 0, fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted }}>이 회차에 체결 기록이 없습니다.</p>
            )}
          </div>
        </div>
      ) : null}
    </PixelPanel>
  );
}

const SCROLL = { overflowX: 'auto' as const, border: `1px solid ${PIXEL.line}` };
const TABLE = { width: '100%', borderCollapse: 'collapse' as const, fontFamily: PIXEL_MONO, fontSize: 10.5 };
const TH = {
  padding: '5px 6px', textAlign: 'center' as const, whiteSpace: 'nowrap' as const,
  color: PIXEL.textMuted, background: PIXEL.panelAlt, borderBottom: `1px solid ${PIXEL.line}`, fontWeight: 600,
};
const TD = {
  padding: '5px 6px', whiteSpace: 'nowrap' as const, color: PIXEL.text, borderBottom: `1px solid ${PIXEL.line}`,
};

export default TradingDashboard;
