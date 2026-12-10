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
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { PixelButton, PixelChip, PixelPanel } from '@/components/pixel/ui';
import { authorizedFetch } from '@/lib/auth-fetch';
import { PIXEL, PIXEL_MONO, PIXEL_SANS } from '@/lib/pixel-floor';
import { decideRegime } from '@/lib/grid-regime-plan';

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
  positions: { items: JournalPosition[]; blocker: string | null; readOnly: boolean };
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
      display: 'flex', flexDirection: 'column', gap: 2, padding: '7px 9px',
      border: `1px solid ${PIXEL.line}`, background: PIXEL.bg, minWidth: 0,
    }}>
      <span style={{ fontFamily: PIXEL_SANS, fontSize: 10.5, color: PIXEL.textMuted, whiteSpace: 'nowrap' }}>{label}</span>
      <span style={{ fontFamily: PIXEL_MONO, fontSize: 14, fontWeight: 700, color: tone ?? PIXEL.text, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{value}</span>
      {note ? <span style={{ fontFamily: PIXEL_MONO, fontSize: 9.5, color: PIXEL.textMuted, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{note}</span> : null}
    </div>
  );
}

export function TradingDashboard(props: TradingDashboardProps) {
  const { running, runBusy, statusLoading, capitalKrw, marketLabel, candles, onToggleRun, onOpenSettings, blocked, onResumed, futures, capitalSharePercent, policyLeverage } = props;
  const [page, setPage] = useState(1);
  const [manualMode, setManualMode] = useState(false);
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
    queryKey: ['trade-journal-dashboard', page],
    queryFn: async () => {
      const response = await authorizedFetch(`/api/trade-automation/journal-dashboard?page=${page}&pageSize=10`, { cache: 'no-store' });
      if (!response.ok) throw new Error('매매일지를 확인할 수 없습니다.');
      return await response.json() as JournalResponse;
    },
    staleTime: 15_000,
    refetchInterval: 30_000,
    retry: 1,
  });

  const data = journalQuery.data ?? null;
  const stats = data?.stats ?? null;

  useEffect(() => { if (running) setManualMode(false); }, [running]);

  const regime = useMemo(() => {
    const rows = candles.map((row) => ({ time: row.time, open: row.open, high: row.high, low: row.low, close: row.close, volume: row.volume ?? null }));
    const leverage = futures ? Math.max(1, Math.min(3, policyLeverage ?? 2)) : 1;
    return decideRegime(rows, capitalKrw, {
      leverage,
      capitalSharePercent: capitalSharePercent ?? 30,
    });
  }, [candles, capitalKrw, futures, policyLeverage, capitalSharePercent]);

  const handleAuto = useCallback(() => {
    setManualMode(false);
    onToggleRun();
  }, [onToggleRun]);

  const handleManual = useCallback(() => {
    if (manualMode) { setManualMode(false); return; }
    setManualMode(true);
    if (running) onToggleRun();
  }, [manualMode, running, onToggleRun]);

  const autoActive = running && !manualMode;
  const manualActive = manualMode && !running;
  const pnlTone = stats?.netPnlKrw == null ? undefined : stats.netPnlKrw >= 0 ? PIXEL.green : PIXEL.red;

  return (
    <PixelPanel
      title="매매내역"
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
        <Metric label="시작 자금" value={won(stats?.startCapitalKrw ?? capitalKrw)} note="자동매매 기준 자본" />
        <Metric label="총자금" value={won(stats?.totalCapitalKrw ?? null)} note="시작 자금 + 청산 손익" tone={pnlTone} />
      </div>

      {stats?.sampleNote ? (
        <p style={{ margin: '6px 0 0', fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted, lineHeight: 1.6 }}>{stats.sampleNote}</p>
      ) : null}

      {/* 2) 보유 포지션 */}
      <div style={{ marginTop: 10 }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, marginBottom: 4 }}>
          <span style={{ fontFamily: PIXEL_SANS, fontSize: 12, fontWeight: 700, color: PIXEL.text }}>보유포지션</span>
          <span style={{ fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>
            {data?.positions.blocker ? `확인 불가 (${data.positions.blocker})` : `${data?.positions.items.length ?? 0}건 · 읽기 전용`}
          </span>
        </div>
        {data?.positions.items.length ? (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))', gap: 6 }} data-testid="tdash-positions">
            {data.positions.items.map((row) => (
              <div key={row.key} style={{ border: `1px solid ${PIXEL.line}`, background: PIXEL.shell, padding: '7px 9px', textAlign: 'center' }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, fontFamily: PIXEL_SANS, fontSize: 11.5, fontWeight: 700, color: PIXEL.text }}>
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{row.symbol ?? '—'}{row.leverage ? ` ×${row.leverage}` : ''}</span>
                  <span style={{ borderRadius: 999, border: `1px solid ${PIXEL.line}`, padding: '0 5px', fontSize: 9.5, color: row.side === 'long' ? PIXEL.green : row.side === 'short' ? PIXEL.red : PIXEL.textMuted }}>{row.side === 'long' ? '롱' : row.side === 'short' ? '숏' : '—'}</span>
                </div>
                <div style={{ margin: '1px 0 0', fontFamily: PIXEL_MONO, fontSize: 9.5, color: PIXEL.textMuted }}>{row.market ?? '—'}</div>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '3px 6px', marginTop: 5, fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.text }}>
                  <span>수량 {num(row.quantity, 4)}</span>
                  <span>평단 {num(row.averageEntryPrice, 2)}</span>
                  <span>평가 {num(row.marketValue, 0)}</span>
                  <span style={{ color: row.unrealizedPnl == null ? PIXEL.textMuted : row.unrealizedPnl >= 0 ? PIXEL.green : PIXEL.red }}>손익 {num(row.unrealizedPnl, 2)}</span>
                  <span style={{ gridColumn: '1 / -1', color: row.unrealizedPnlPercent == null ? PIXEL.textMuted : row.unrealizedPnlPercent >= 0 ? PIXEL.green : PIXEL.red }}>수익률 {pct(row.unrealizedPnlPercent)}</span>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div style={{ border: `1px solid ${PIXEL.line}`, background: PIXEL.shell, padding: '14px 10px', fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted }} data-testid="tdash-positions-empty">
            {data?.positions.blocker ? '포지션을 읽지 못했습니다. 잔고 연결을 확인해 주세요.' : '보유 중인 포지션이 없습니다.'}
          </div>
        )}
      </div>

      {/* 3) 매매내역 */}
      <div style={{ marginTop: 10 }}>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, marginBottom: 4 }}>
          <span style={{ fontFamily: PIXEL_SANS, fontSize: 12, fontWeight: 700, color: PIXEL.text }}>매매내역</span>
          <span style={{ fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>
            {data ? `${data.total}건 · ${data.page}페이지` : '조회 중'}
          </span>
        </div>
        {data?.trades.length ? (
          <div style={SCROLL}>
            <table style={TABLE} data-testid="tdash-trades">
              <thead><tr>{['시간', '시장', '종목', '방향', '수량', '가격', '손익', '상태'].map((head) => <th key={head} style={TH}>{head}</th>)}</tr></thead>
              <tbody>
                {data.trades.map((row) => (
                  <tr key={row.id}>
                    <td style={TD}>{clock(row.time)}</td>
                    <td style={TD}>{row.market ?? '—'}</td>
                    <td style={{ ...TD, fontWeight: 700 }}>{row.symbol}</td>
                    <td style={{ ...TD, color: row.side === 'long' || row.side === 'BUY' ? PIXEL.green : row.side === 'short' || row.side === 'SELL' ? PIXEL.red : PIXEL.textMuted }}>{row.side ?? '—'}</td>
                    <td style={TD}>{num(row.quantity, 4)}</td>
                    <td style={TD}>{num(row.price, 2)}</td>
                    <td style={{ ...TD, color: row.pnlKrw == null ? PIXEL.textMuted : row.pnlKrw >= 0 ? PIXEL.green : PIXEL.red }}>
                      {row.pnlKrw == null ? '—' : `${Math.round(row.pnlKrw).toLocaleString('ko-KR')}원`}
                    </td>
                    <td style={TD}>{row.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p style={{ margin: 0, padding: '8px 0', fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted }}>
            {journalQuery.isError ? '매매일지를 읽지 못했습니다.' : '아직 기록이 없습니다.'}
          </p>
        )}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, marginTop: 6 }}>
          <PixelButton disabled={page <= 1 || journalQuery.isFetching} onClick={() => setPage((value) => Math.max(1, value - 1))}>이전 10건</PixelButton>
          <span style={{ fontFamily: PIXEL_MONO, fontSize: 10.5, color: PIXEL.textMuted }} data-testid="tdash-page">[페이지 {data?.page ?? page}{data ? ` / ${Math.max(1, Math.ceil(data.total / data.pageSize))}` : ''}]</span>
          <PixelButton disabled={!data?.hasNext || journalQuery.isFetching} onClick={() => setPage((value) => value + 1)}>다음 10건</PixelButton>
        </div>
      </div>

      {/* 4) 방식 판정(그리드/추세) — 주문 없음 */}
      <div style={{ marginTop: 10, padding: 8, border: `1px solid ${PIXEL.line}`, background: PIXEL.panelAlt }} data-testid="tdash-regime">
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, flexWrap: 'wrap' }}>
          <span style={{ fontFamily: PIXEL_SANS, fontSize: 12, fontWeight: 700, color: PIXEL.text }}>{marketLabel} 방식 판정</span>
          <span style={{ fontFamily: PIXEL_MONO, fontSize: 10.5, color: regime.regime === 'RANGE' ? PIXEL.blue : regime.regime.startsWith('TREND') ? PIXEL.gold : PIXEL.textMuted }}>{regime.label}</span>
          <span style={{ fontFamily: PIXEL_MONO, fontSize: 10, color: PIXEL.textMuted }}>
            ADX {num(regime.adx, 1)} · BB폭 {num(regime.bandwidthPercent, 2)}% (평균 {num(regime.bandwidthBaselinePercent, 2)}%) · ATR {num(regime.atrPercent, 2)}%
          </span>
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 4, marginTop: 6 }} data-testid="tdash-mode-table">
          {([
            { key: 'RANGE', name: '횡보', detail: regime.plan?.kind === 'GRID' ? `${regime.plan.cells}칸 · ${regime.plan.gapPercent}% · ×${regime.plan.leverage}배` : '10~20칸 · 0.8~1.5% · 범위 이탈 정지' },
            { key: 'TREND_UP', name: '상승추세', detail: 'MA20 눌림 + 거래량 1.5배 롱 · 2×ATR 손절' },
            { key: 'TREND_DOWN', name: '추세하락', detail: 'MA20 반등 실패 숏 · 2×ATR 손절 · 그리드 금지' },
          ] as const).map((mode) => {
            const active = mode.key === 'RANGE' ? regime.regime === 'RANGE'
              : mode.key === regime.regime;
            return (
              <div key={mode.key} style={{
                padding: '5px 7px', border: `1px solid ${active ? PIXEL.gold : PIXEL.line}`,
                background: active ? 'rgba(213,167,43,0.10)' : PIXEL.bg,
              }}>
                <div style={{ fontFamily: PIXEL_SANS, fontSize: 10.5, fontWeight: 700, color: active ? PIXEL.gold : PIXEL.textMuted }}>
                  {mode.name}{active ? ' · 적용 중' : ''}
                </div>
                <div style={{ fontFamily: PIXEL_MONO, fontSize: 9.5, lineHeight: 1.5, color: active ? PIXEL.text : PIXEL.textMuted }}>
                  {mode.detail}
                </div>
              </div>
            );
          })}
        </div>

        {regime.plan?.kind === 'GRID' ? (
          <p style={{ margin: '6px 0 0', fontFamily: PIXEL_MONO, fontSize: 10.5, lineHeight: 1.7, color: PIXEL.text }}>
            그리드 {regime.plan.cells}칸 · 간격 {regime.plan.gapPercent}% · ×{regime.plan.leverage}배 · 자본 {regime.plan.capitalSharePercent}% · 칸당 {won(regime.plan.perCellKrw)} · 범위 {num(regime.plan.lowerPrice, 2)} ~ {num(regime.plan.upperPrice, 2)} · 손절 {num(regime.plan.stopPrice, 2)}
            <br />{regime.plan.note}
          </p>
        ) : regime.plan?.kind === 'TREND' ? (
          <p style={{ margin: '6px 0 0', fontFamily: PIXEL_MONO, fontSize: 10.5, lineHeight: 1.7, color: PIXEL.text }}>
            {regime.plan.direction === 'LONG' ? '롱' : '숏'} · {regime.plan.entryStyle} · 손절 {num(regime.plan.stopPrice, 2)} · 목표 {num(regime.plan.targetPrice, 2)}
            <br />{regime.plan.note}
          </p>
        ) : (
          <p style={{ margin: '6px 0 0', fontFamily: PIXEL_MONO, fontSize: 10.5, lineHeight: 1.7, color: PIXEL.textMuted }}>
            {regime.reasons[0] ?? '아직 판정할 봉이 부족합니다. 신규 진입은 하지 않는 구간입니다.'}
          </p>
        )}
      </div>

      {/* 5) 작동/정지 스위치 */}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6, marginTop: 10, flexWrap: 'wrap' }} data-testid="tdash-run-control">
        <span data-testid="tdash-auto">
          <PixelButton tone={running ? 'red' : 'gold'} disabled={runBusy || statusLoading} onClick={handleAuto}>
            {runBusy ? '처리 중' : running ? '정지' : '자동'}
          </PixelButton>
        </span>
        <span data-testid="tdash-manual">
          <PixelButton tone={manualActive ? 'red' : undefined} disabled={runBusy || statusLoading} onClick={handleManual}>
            {manualActive ? '정지' : '수동'}
          </PixelButton>
        </span>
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
    </PixelPanel>
  );
}

const SCROLL = { overflowX: 'auto' as const, border: `1px solid ${PIXEL.line}` };
const TABLE = { width: '100%', borderCollapse: 'collapse' as const, fontFamily: PIXEL_MONO, fontSize: 10.5 };
const TH = {
  padding: '5px 6px', textAlign: 'left' as const, whiteSpace: 'nowrap' as const,
  color: PIXEL.textMuted, background: PIXEL.panelAlt, borderBottom: `1px solid ${PIXEL.line}`, fontWeight: 600,
};
const TD = {
  padding: '5px 6px', whiteSpace: 'nowrap' as const, color: PIXEL.text, borderBottom: `1px solid ${PIXEL.line}`,
};

export default TradingDashboard;
