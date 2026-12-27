/**
 * Bottom Hunter CRYPTO ULTIMATE — /hunter 코인 전용 운영 영역(9탭).
 *
 * - 모의매매 전용 화면이다. 실제 계좌와 시각적으로 분리하고, 주문·발송 POST 요청은 이 화면에서 보내지 않는다.
 * - 값이 없으면 0 이나 '정상'으로 위장하지 않고 '확인 불가'/'기록 없음'으로 표시한다.
 * - TYPE A(바닥 반전형)와 TYPE B(눌림목 돌파형) 신호·성과는 합산하지 않는다.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { authorizedFetch } from '@/lib/auth-fetch';
import { PIXEL, PIXEL_MONO, PIXEL_SANS } from '@/lib/pixel-floor';

type CryptoMarketId = 'SPOT' | 'FUTURES';
type CryptoTabId =
  | 'TYPE_A' | 'TYPE_B' | 'SPOT_PAPER' | 'FUTURES_PAPER'
  | 'POSITIONS' | 'CLOSED_TRADES' | 'PERFORMANCE' | 'LANES' | 'COMPLETENESS' | 'TELEGRAM';

const TABS: Array<{ id: CryptoTabId; label: string }> = [
  { id: 'TYPE_A', label: '바닥 반전' },
  { id: 'TYPE_B', label: '눌림목 돌파' },
  { id: 'SPOT_PAPER', label: '현물 모의계좌' },
  { id: 'FUTURES_PAPER', label: '선물 모의계좌' },
  { id: 'POSITIONS', label: '보유 모의 포지션' },
  { id: 'CLOSED_TRADES', label: '청산 내역' },
  { id: 'PERFORMANCE', label: '전략별 성과' },
  { id: 'LANES', label: '모의매매 레인' },
  { id: 'COMPLETENESS', label: '데이터 완전성' },
  { id: 'TELEGRAM', label: '텔레그램 발송 이력' },
];

const boxStyle = {
  border: `1px solid ${PIXEL.line}`,
  background: PIXEL.panel,
  padding: 10,
  display: 'flex',
  flexDirection: 'column' as const,
  gap: 8,
};

function fmtTime(iso: string | null | undefined): string {
  if (!iso) return '기록 없음';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '확인 불가';
  return new Date(ms + 9 * 3600_000).toISOString().replace('T', ' ').slice(0, 19) + ' KST';
}

function fmtNum(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '확인 불가';
  return Number(v).toLocaleString('ko-KR', { maximumFractionDigits: digits });
}

function fmtPct(v: number | null | undefined, digits = 2): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '확인 불가';
  return `${Number(v).toFixed(digits)}%`;
}

const MARKET_LABEL: Record<CryptoMarketId, string> = {
  SPOT: 'Upbit KRW 현물',
  FUTURES: 'Bitget USDT 무기한 선물',
};

const STRATEGY_LABEL: Record<string, string> = {
  TYPE_A: 'TYPE A · 바닥 반전형',
  TYPE_B: 'TYPE B · 눌림목 돌파형',
};

function badge(text: string, color: string) {
  return (
    <span style={{ fontFamily: PIXEL_MONO, fontSize: 10.5, border: `1px solid ${color}`, color, padding: '1px 6px' }}>{text}</span>
  );
}

function Table({ headers, children }: { headers: string[]; children: React.ReactNode }) {
  return (
    <div style={{ overflowX: 'auto' }}>
      <table style={{ borderCollapse: 'collapse', width: '100%', fontFamily: PIXEL_MONO, fontSize: 11.5 }}>
        <thead>
          <tr style={{ textAlign: 'left', color: PIXEL.textMuted }}>
            {headers.map((h) => (
              <th key={h} style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px', whiteSpace: 'nowrap' }}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <div style={{ fontSize: 12, color: PIXEL.textMuted }}>{children}</div>;
}

export default function BottomHunterCryptoPanel() {
  const [tab, setTab] = useState<CryptoTabId>('TYPE_A');
  const [market, setMarket] = useState<CryptoMarketId>('SPOT');
  const [data, setData] = useState<Record<string, any>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState<boolean>(false);
  const [refreshedAt, setRefreshedAt] = useState<string | null>(null);
  const [tick, setTick] = useState<number>(0);

  const refresh = useCallback(() => setTick((v) => v + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      setLoading(true);
      const get = async (key: string, url: string) => {
        try {
          const res = await authorizedFetch(url, { signal: controller.signal });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const body = await res.json();
          if (controller.signal.aborted) return;
          if (body?.ok === false) throw new Error(String(body?.error ?? '응답 오류'));
          setData((prev) => ({ ...prev, [key]: body }));
          setErrors((prev) => { const next = { ...prev }; delete next[key]; return next; });
        } catch (error) {
          if (controller.signal.aborted) return;
          setErrors((prev) => ({ ...prev, [key]: (error as Error).message || '확인 불가' }));
        }
      };
      await Promise.all([
        get('overview', '/api/bottom-hunter/crypto/overview'),
        get('signals', `/api/bottom-hunter/crypto/signals?market=${market}&limit=50`),
        get('paper', '/api/bottom-hunter/crypto/paper'),
        get('trades', `/api/bottom-hunter/crypto/trades?market=${market}&limit=50`),
        get('performance', '/api/bottom-hunter/crypto/performance'),
        get('lanes', '/api/bottom-hunter/crypto/lanes'),
        get('completeness', '/api/bottom-hunter/crypto/completeness'),
        get('telegram', '/api/bottom-hunter/crypto/telegram'),
        get('universe', `/api/bottom-hunter/crypto/universe?market=${market}`),
      ]);
      if (!controller.signal.aborted) {
        setLoading(false);
        setRefreshedAt(new Date().toISOString());
      }
    })();
    return () => controller.abort();
  }, [market, tick]);

  const overview = data.overview;
  const paper = data.paper;
  const signals: any[] = useMemo(() => (data.signals?.signals ?? []), [data.signals]);

  const chipStyle = (active: boolean) => ({
    fontFamily: PIXEL_SANS,
    fontSize: 12,
    padding: '3px 10px',
    border: `1px solid ${active ? PIXEL.gold : PIXEL.line}`,
    background: active ? PIXEL.gold : PIXEL.shell,
    color: active ? '#fff' : PIXEL.text,
    cursor: 'pointer',
  } as const);

  const signalsFor = (strategy: 'TYPE_A' | 'TYPE_B') => signals.filter((s) => s.strategy_type === strategy);

  const renderSignalTable = (strategy: 'TYPE_A' | 'TYPE_B') => {
    if (errors.signals) return <Empty>신호 조회 실패({errors.signals}) — 확인 불가</Empty>;
    const rows = signalsFor(strategy);
    if (!rows.length) return <Empty>{market} {STRATEGY_LABEL[strategy]} 신호 기록이 없습니다. (조건 미충족 또는 스캔 전 — 0건과 미실행은 구분됩니다)</Empty>;
    return (
      <Table headers={['신호 ID', '거래쌍', '방향', '신호 시각(KST)', '기준가', '점수', '필수조건', '확인조건', '데이터', '무효화(손절)', '전략 버전']}>
        {rows.map((s) => (
          <tr key={s.signal_id}>
            <td style={{ padding: '2px 4px' }}>{s.signal_id}</td>
            <td style={{ padding: '2px 4px' }}>{s.symbol} <span style={{ color: PIXEL.textMuted }}>{s.name}</span></td>
            <td style={{ padding: '2px 4px' }}>{s.direction}</td>
            <td style={{ padding: '2px 4px' }}>{fmtTime(s.detected_at_kst ?? s.detected_at)}</td>
            <td style={{ padding: '2px 4px' }}>{fmtNum(s.reference_price, 6)}</td>
            <td style={{ padding: '2px 4px' }}>{s.score === null ? '확인 불가' : s.score}</td>
            <td style={{ padding: '2px 4px' }}>{(s.required_results ?? []).filter((r: any) => r.status === 'T').length}/{(s.required_results ?? []).length}</td>
            <td style={{ padding: '2px 4px' }}>{(s.confirm_results ?? []).filter((r: any) => r.status === 'T').length}/{(s.confirm_results ?? []).length}</td>
            <td style={{ padding: '2px 4px' }}>{s.data_completeness?.status ?? '확인 불가'}</td>
            <td style={{ padding: '2px 4px' }}>{fmtNum(s.invalidation_price, 6)}</td>
            <td style={{ padding: '2px 4px', color: PIXEL.textMuted }}>{s.strategy_version}</td>
          </tr>
        ))}
      </Table>
    );
  };

  const renderAccount = (m: CryptoMarketId) => {
    if (errors.paper) return <Empty>모의계좌 조회 실패({errors.paper}) — 확인 불가</Empty>;
    const acct = paper?.accounts?.[m];
    if (!acct) return <Empty>모의계좌 정보를 불러오지 못했습니다(확인 불가).</Empty>;
    if (!acct.configured || acct.cash === null) {
      return <Empty>모의계좌 초기 자본이 설정되지 않았습니다(PAPER_CAPITAL_NOT_CONFIGURED). 운영자 명시 설정 전에는 모의 진입이 차단됩니다.</Empty>;
    }
    return (
      <>
        <div style={{ fontFamily: PIXEL_MONO, fontSize: 11.5, color: PIXEL.gold }}>
          {badge('모의계좌 · 실계좌 아님', PIXEL.gold)} 실제 거래소 계좌가 아니며 주문 권한이 없습니다(executionAuthority=NONE).
        </div>
        <Table headers={['항목', '값']}>
          <tr><td style={{ padding: '2px 4px' }}>시장</td><td style={{ padding: '2px 4px' }}>{MARKET_LABEL[m]}</td></tr>
          <tr><td style={{ padding: '2px 4px' }}>초기 자본(운영자 설정)</td><td style={{ padding: '2px 4px' }}>{fmtNum(acct.initial_capital, 2)} KRW</td></tr>
          <tr><td style={{ padding: '2px 4px' }}>설정 출처</td><td style={{ padding: '2px 4px' }}>{acct.capital_source ?? '확인 불가'}</td></tr>
          <tr><td style={{ padding: '2px 4px' }}>현금</td><td style={{ padding: '2px 4px' }}>{fmtNum(acct.cash, 2)}</td></tr>
          <tr><td style={{ padding: '2px 4px' }}>평가금액(Equity)</td><td style={{ padding: '2px 4px' }}>{fmtNum(acct.equity, 2)}</td></tr>
          <tr><td style={{ padding: '2px 4px' }}>실현 손익</td><td style={{ padding: '2px 4px' }}>{fmtNum(acct.realized_pnl, 2)}</td></tr>
          <tr><td style={{ padding: '2px 4px' }}>미실현 손익</td><td style={{ padding: '2px 4px' }}>{fmtNum(acct.unrealized_pnl, 2)}</td></tr>
          <tr><td style={{ padding: '2px 4px' }}>수수료 누적</td><td style={{ padding: '2px 4px' }}>{fmtNum(acct.fees_paid, 2)}</td></tr>
          <tr><td style={{ padding: '2px 4px' }}>펀딩비 누적</td><td style={{ padding: '2px 4px' }}>{fmtNum(acct.funding_paid, 2)}</td></tr>
          <tr><td style={{ padding: '2px 4px' }}>슬리피지 비용 누적</td><td style={{ padding: '2px 4px' }}>{fmtNum(acct.slippage_cost, 2)}</td></tr>
          <tr><td style={{ padding: '2px 4px' }}>보유 포지션</td><td style={{ padding: '2px 4px' }}>{acct.open_positions}</td></tr>
        </Table>
      </>
    );
  };

  const renderPositions = () => {
    if (errors.paper) return <Empty>포지션 조회 실패({errors.paper}) — 확인 불가</Empty>;
    const positions: any[] = (paper?.positions ?? []).filter((p: any) => p.market === market);
    if (!positions.length) return <Empty>{market} 보유 모의 포지션이 없습니다.</Empty>;
    return (
      <Table headers={['포지션 ID', '전략', '거래쌍', '방향', '진입가', '수량', '레버리지', '증거금', '손절', '목표', '청산가', '미실현 손익', 'MFE/MAE', '펀딩 누적']}>
        {positions.map((p) => (
          <tr key={p.position_id}>
            <td style={{ padding: '2px 4px' }}>{p.position_id}</td>
            <td style={{ padding: '2px 4px' }}>{STRATEGY_LABEL[p.strategy_type] ?? p.strategy_type}</td>
            <td style={{ padding: '2px 4px' }}>{p.symbol}</td>
            <td style={{ padding: '2px 4px' }}>{p.side}</td>
            <td style={{ padding: '2px 4px' }}>{fmtNum(p.entry_price, 6)}</td>
            <td style={{ padding: '2px 4px' }}>{fmtNum(p.qty, 6)}</td>
            <td style={{ padding: '2px 4px' }}>{p.leverage}x</td>
            <td style={{ padding: '2px 4px' }}>{fmtNum(p.margin, 2)}</td>
            <td style={{ padding: '2px 4px' }}>{fmtNum(p.stop_loss, 6)}</td>
            <td style={{ padding: '2px 4px' }}>{fmtNum(p.take_profit, 6)}</td>
            <td style={{ padding: '2px 4px' }}>{p.liquidation_price === null ? '현물(해당없음)' : fmtNum(p.liquidation_price, 6)}</td>
            <td style={{ padding: '2px 4px', color: (p.unrealized_pnl ?? 0) >= 0 ? PIXEL.green : PIXEL.red }}>{fmtNum(p.unrealized_pnl, 2)} ({fmtPct(p.unrealized_pct, 2)})</td>
            <td style={{ padding: '2px 4px' }}>{fmtPct(p.mfe_pct, 2)} / {fmtPct(p.mae_pct, 2)}</td>
            <td style={{ padding: '2px 4px' }}>{fmtNum(p.funding_paid, 4)}</td>
          </tr>
        ))}
      </Table>
    );
  };

  const renderTrades = () => {
    if (errors.trades) return <Empty>청산 내역 조회 실패({errors.trades}) — 확인 불가</Empty>;
    const trades: any[] = data.trades?.trades ?? [];
    if (!trades.length) return <Empty>{market} 청산 내역이 없습니다. (거래 0건은 손익 0이 아니라 기록 없음입니다)</Empty>;
    return (
      <Table headers={['거래 ID', '전략', '거래쌍', '방향', '진입', '청산', '청산 사유', '총손익', '수수료', '펀딩', '슬리피지', '순손익', '보유(분)']}>
        {trades.map((t) => (
          <tr key={t.trade_id}>
            <td style={{ padding: '2px 4px' }}>{t.trade_id}</td>
            <td style={{ padding: '2px 4px' }}>{STRATEGY_LABEL[t.strategy_type] ?? t.strategy_type}</td>
            <td style={{ padding: '2px 4px' }}>{t.symbol}</td>
            <td style={{ padding: '2px 4px' }}>{t.side}</td>
            <td style={{ padding: '2px 4px' }}>{fmtNum(t.entry_price, 6)}</td>
            <td style={{ padding: '2px 4px' }}>{fmtNum(t.exit_price, 6)}</td>
            <td style={{ padding: '2px 4px' }}>{t.exit_reason}</td>
            <td style={{ padding: '2px 4px' }}>{fmtNum(t.gross_pnl, 4)}</td>
            <td style={{ padding: '2px 4px' }}>{fmtNum((t.fee_entry ?? 0) + (t.fee_exit ?? 0), 4)}</td>
            <td style={{ padding: '2px 4px' }}>{fmtNum(t.funding, 4)}</td>
            <td style={{ padding: '2px 4px' }}>{fmtNum(t.slippage_cost, 4)}</td>
            <td style={{ padding: '2px 4px', color: (t.net_pnl ?? 0) >= 0 ? PIXEL.green : PIXEL.red }}>{fmtNum(t.net_pnl, 4)}</td>
            <td style={{ padding: '2px 4px' }}>{t.holding_minutes}</td>
          </tr>
        ))}
      </Table>
    );
  };

  const renderPerformance = () => {
    if (errors.performance) return <Empty>성과 조회 실패({errors.performance}) — 확인 불가</Empty>;
    const perf = data.performance;
    if (!perf?.by_market_strategy) return <Empty>성과 데이터를 불러오지 못했습니다(확인 불가).</Empty>;
    const rows: Array<{ market: CryptoMarketId; strategy: 'TYPE_A' | 'TYPE_B' }> = [
      { market: 'SPOT', strategy: 'TYPE_A' }, { market: 'SPOT', strategy: 'TYPE_B' },
      { market: 'FUTURES', strategy: 'TYPE_A' }, { market: 'FUTURES', strategy: 'TYPE_B' },
    ];
    return (
      <>
        <div style={{ fontSize: 11.5, color: PIXEL.gold }}>
          {badge('모의매매 성과', PIXEL.gold)} 표본이 적으면 잠정치·통계 미검증으로 표시됩니다. TYPE A/B 는 합산하지 않습니다.
          {` · 구간 분리 상태: ${perf.period_splits_status ?? '확인 불가'}`}
        </div>
        <Table headers={['시장', '전략', '거래 수', '표본 상태', '승률', '손익비', 'Profit Factor', '순손익', '수수료', '펀딩비', 'MDD(절대/%)', '연속 손실', '평균 보유(분)']}>
          {rows.map(({ market: m, strategy }) => {
            const p = perf.by_market_strategy?.[m]?.[strategy];
            if (!p) {
              return <tr key={`${m}:${strategy}`}><td style={{ padding: '2px 4px' }}>{m}</td><td style={{ padding: '2px 4px' }}>{STRATEGY_LABEL[strategy]}</td><td colSpan={11} style={{ padding: '2px 4px', color: PIXEL.textMuted }}>확인 불가</td></tr>;
            }
            return (
              <tr key={`${m}:${strategy}`}>
                <td style={{ padding: '2px 4px' }}>{m}</td>
                <td style={{ padding: '2px 4px' }}>{STRATEGY_LABEL[strategy]}</td>
                <td style={{ padding: '2px 4px' }}>{p.trades}</td>
                <td style={{ padding: '2px 4px', color: p.sample_status === 'SUFFICIENT' ? PIXEL.green : PIXEL.gold }}>{p.sample_status}{p.statistics_verified ? '' : ' (미검증)'}</td>
                <td style={{ padding: '2px 4px' }}>{p.win_rate_pct === null ? '확인 불가' : `${p.win_rate_pct}%`}</td>
                <td style={{ padding: '2px 4px' }}>{p.payoff_ratio === null ? '확인 불가' : p.payoff_ratio}</td>
                <td style={{ padding: '2px 4px' }}>{p.profit_factor === null ? (p.profit_factor_note ?? '확인 불가') : p.profit_factor}</td>
                <td style={{ padding: '2px 4px', color: (p.net_pnl ?? 0) >= 0 ? PIXEL.green : PIXEL.red }}>{p.net_pnl === null ? '확인 불가' : fmtNum(p.net_pnl, 4)}</td>
                <td style={{ padding: '2px 4px' }}>{p.fees_total === null ? '확인 불가' : fmtNum(p.fees_total, 4)}</td>
                <td style={{ padding: '2px 4px' }}>{p.funding_total === null ? '확인 불가' : fmtNum(p.funding_total, 4)}</td>
                <td style={{ padding: '2px 4px' }}>{p.mdd_abs === null ? '확인 불가' : `${fmtNum(p.mdd_abs, 4)} / ${p.mdd_pct === null ? '확인 불가' : `${p.mdd_pct}%`}`}</td>
                <td style={{ padding: '2px 4px' }}>{p.max_consecutive_losses === null ? '확인 불가' : p.max_consecutive_losses}</td>
                <td style={{ padding: '2px 4px' }}>{p.avg_holding_minutes === null ? '확인 불가' : p.avg_holding_minutes}</td>
              </tr>
            );
          })}
        </Table>
        <div style={{ fontSize: 11, color: PIXEL.textMuted }}>{perf.note ?? ''}</div>
      </>
    );
  };

  const renderLanes = () => {
    if (errors.lanes) return <Empty>모의매매 레인 조회 실패({errors.lanes}) — 확인 불가</Empty>;
    const report = data.lanes;
    if (!report?.lanes) return <Empty>모의매매 레인 데이터를 불러오지 못했습니다(확인 불가).</Empty>;
    const lanes: any[] = ['A', 'B', 'C'].map((id) => report.lanes[id]).filter(Boolean);
    const note = report.verification_note ?? '검증 전';
    return (
      <>
        <div style={{ fontSize: 11.5, color: PIXEL.gold }}>
          {badge(note, PIXEL.gold)} 레인 A(기존 TYPE A) · B(1H 돌파) · C(4H 바닥반전)는 서로 합산하지 않습니다.
          표본 기준: 신호 {report.thresholds?.min_signals ?? 200}건 이상 그리고 진입일 {report.thresholds?.min_entry_days ?? 60}일 이상.
          {` · 갱신 ${fmtTime(report.updated_at)}`}
        </div>
        <Table headers={['레인', '상태', '신호 수', '거래 수', '승률', 'PF', '평균 R', '진입일 수']}>
          {lanes.map((l) => (
            <tr key={l.lane}>
              <td style={{ padding: '2px 4px' }}>{l.label}</td>
              <td style={{ padding: '2px 4px' }}>
                {badge(l.verification_note ?? '검증 전', PIXEL.gold)}
                {l.sample_insufficient ? <> {badge('표본 부족', PIXEL.red)}</> : null}
              </td>
              <td style={{ padding: '2px 4px' }}>{l.signal_count}</td>
              <td style={{ padding: '2px 4px' }}>{l.trade_count}</td>
              <td style={{ padding: '2px 4px' }}>{l.win_rate === null ? '확인 불가' : `${(l.win_rate * 100).toFixed(2)}%`}</td>
              <td style={{ padding: '2px 4px' }}>{l.pf === null ? '확인 불가' : fmtNum(l.pf, 3)}</td>
              <td style={{ padding: '2px 4px', color: (l.avg_r ?? 0) >= 0 ? PIXEL.green : PIXEL.red }}>{l.avg_r === null ? '확인 불가' : fmtNum(l.avg_r, 4)}</td>
              <td style={{ padding: '2px 4px' }}>{l.entry_day_count}</td>
            </tr>
          ))}
        </Table>
        {lanes.map((l) => (
          <div key={`dates-${l.lane}`} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div style={{ fontFamily: PIXEL_MONO, fontSize: 12, fontWeight: 700 }}>{l.label} · 날짜별 평균 R</div>
            {(l.by_date ?? []).length === 0 ? <Empty>청산 기록이 없습니다(날짜별 평균 R 없음).</Empty> : (
              <Table headers={['진입일(KST)', '거래 수', '평균 R']}>
                {(l.by_date ?? []).map((d: any) => (
                  <tr key={`${l.lane}-${d.date}`}>
                    <td style={{ padding: '2px 4px' }}>{d.date}</td>
                    <td style={{ padding: '2px 4px' }}>{d.trades}</td>
                    <td style={{ padding: '2px 4px', color: (d.avg_r ?? 0) >= 0 ? PIXEL.green : PIXEL.red }}>{d.avg_r === null ? '확인 불가' : fmtNum(d.avg_r, 4)}</td>
                  </tr>
                ))}
              </Table>
            )}
          </div>
        ))}
      </>
    );
  };

  const renderCompleteness = () => {
    if (errors.completeness) return <Empty>데이터 완전성 조회 실패({errors.completeness}) — 확인 불가</Empty>;
    const c = data.completeness;
    const u = data.universe?.markets?.[market];
    if (!c) return <Empty>데이터 완전성 정보를 불러오지 못했습니다(확인 불가).</Empty>;
    const latest = (c.latestIncomplete ?? [])[0];
    const symbols: any[] = latest?.symbols ?? [];
    return (
      <>
        <Table headers={['항목', '값']}>
          <tr><td style={{ padding: '2px 4px' }}>청산 데이터</td><td style={{ padding: '2px 4px' }}>{c.liquidationData}</td></tr>
          <tr><td style={{ padding: '2px 4px' }}>{market} 유니버스 결측 종목 수</td><td style={{ padding: '2px 4px' }}>{c.universeMissing?.[market] === null || c.universeMissing?.[market] === undefined ? '확인 불가' : c.universeMissing[market]}</td></tr>
          <tr><td style={{ padding: '2px 4px' }}>{market} 유동성 통과/평가</td><td style={{ padding: '2px 4px' }}>{u ? `${u.passedCount}/${u.evaluatedCount} (상장 ${u.listedCount}, 제외 ${u.excludedCount}, 격리 ${u.quarantinedCount})` : '스냅샷 없음'}</td></tr>
          <tr><td style={{ padding: '2px 4px' }}>최근 DATA_INCOMPLETE 스캔</td><td style={{ padding: '2px 4px' }}>{latest ? `${fmtTime(latest.at)} · ${latest.market} · ${latest.dataIncomplete}종목` : '기록 없음'}</td></tr>
        </Table>
        {u?.reasonCounts && Object.keys(u.reasonCounts).length > 0 ? (
          <div style={{ fontSize: 11.5, color: PIXEL.textMuted }}>
            탈락/격리 사유: {Object.entries(u.reasonCounts).map(([k, v]) => `${k} ${v}`).join(' · ')}
          </div>
        ) : null}
        {symbols.length > 0 ? (
          <Table headers={['DATA_INCOMPLETE 종목', '누락/지연 항목']}>
            {symbols.slice(0, 30).map((s: any) => (
              <tr key={s.symbol}>
                <td style={{ padding: '2px 4px' }}>{s.symbol}</td>
                <td style={{ padding: '2px 4px', color: PIXEL.goldDim }}>{(s.missing ?? []).join(', ')}</td>
              </tr>
            ))}
          </Table>
        ) : <Empty>{market} 최근 DATA_INCOMPLETE 기록이 없습니다.</Empty>}
        <Table headers={['최근 실행 시각', '시장', 'DATA_INCOMPLETE 수', '오류']}>
          {(c.runs ?? []).map((r: any, i: number) => (
            <tr key={`${r.at}-${r.market}-${i}`}>
              <td style={{ padding: '2px 4px' }}>{fmtTime(r.at)}</td>
              <td style={{ padding: '2px 4px' }}>{r.market}</td>
              <td style={{ padding: '2px 4px' }}>{r.dataIncomplete === null ? '확인 불가' : r.dataIncomplete}</td>
              <td style={{ padding: '2px 4px' }}>{(r.errors ?? []).length ? r.errors.join(', ') : '없음'}</td>
            </tr>
          ))}
        </Table>
        <div style={{ fontSize: 11, color: PIXEL.textMuted }}>{c.note ?? ''}</div>
      </>
    );
  };

  const renderTelegram = () => {
    if (errors.telegram) return <Empty>텔레그램 이력 조회 실패({errors.telegram}) — 확인 불가</Empty>;
    const t = data.telegram;
    if (!t) return <Empty>텔레그램 발송 이력을 불러오지 못했습니다(확인 불가).</Empty>;
    const deliveries: any[] = t.deliveries ?? [];
    const reports: any[] = t.reports ?? [];
    return (
      <>
        <div style={{ fontFamily: PIXEL_MONO, fontSize: 11.5 }}>
          자동 발송: {t.enabled ? '활성(ENV true)' : '비활성(기본)'} · SPOT 방 {t.rooms?.SPOT?.configured ? '설정됨' : '미설정'} · FUTURES 방 {t.rooms?.FUTURES?.configured ? '설정됨' : '미설정'}
          <span style={{ color: PIXEL.textMuted }}> (chat_id 원문은 표시하지 않습니다)</span>
        </div>
        <div style={{ fontFamily: PIXEL_MONO, fontSize: 12, fontWeight: 700 }}>신호·청산 발송 이력 ({deliveries.length})</div>
        {deliveries.length === 0 ? <Empty>발송 이력이 없습니다.</Empty> : (
          <Table headers={['시각', '시장', '상태', '종류', '오류 코드', '대상 키']}>
            {deliveries.map((d: any, i: number) => (
              <tr key={`${d.dedupeKey ?? i}-${i}`}>
                <td style={{ padding: '2px 4px' }}>{fmtTime(d.at)}</td>
                <td style={{ padding: '2px 4px' }}>{d.market ?? '확인 불가'}</td>
                <td style={{ padding: '2px 4px', color: d.status === 'DELIVERED' ? PIXEL.green : d.status === 'FAILED' ? PIXEL.red : PIXEL.gold }}>{d.status ?? '확인 불가'}</td>
                <td style={{ padding: '2px 4px' }}>{d.kind ?? d.message_kind ?? 'SIGNAL'}</td>
                <td style={{ padding: '2px 4px' }}>{d.errorCode ?? '—'}</td>
                <td style={{ padding: '2px 4px', color: PIXEL.textMuted }}>{d.dedupeKey ?? '—'}</td>
              </tr>
            ))}
          </Table>
        )}
        <div style={{ fontFamily: PIXEL_MONO, fontSize: 12, fontWeight: 700 }}>일일 보고서 발송 이력 ({reports.length})</div>
        {reports.length === 0 ? <Empty>보고서 발송 이력이 없습니다.</Empty> : (
          <Table headers={['보고서 ID', '시각', '상태', '오류 코드']}>
            {reports.map((r: any, i: number) => (
              <tr key={`${r.report_id ?? i}-${i}`}>
                <td style={{ padding: '2px 4px' }}>{r.report_id ?? '확인 불가'}</td>
                <td style={{ padding: '2px 4px' }}>{fmtTime(r.at)}</td>
                <td style={{ padding: '2px 4px' }}>{r.status ?? '확인 불가'}</td>
                <td style={{ padding: '2px 4px' }}>{r.errorCode ?? '—'}</td>
              </tr>
            ))}
          </Table>
        )}
      </>
    );
  };

  return (
    <section style={{ ...boxStyle, gap: 8 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
        <div style={{ fontFamily: PIXEL_MONO, fontSize: 13, fontWeight: 700 }}>
          코인 전용 — CRYPTO ULTIMATE <span style={{ fontSize: 11, color: PIXEL.textMuted }}>바닥 반전·눌림목 돌파 · 자동 모의매매 · executionAuthority=NONE</span>
        </div>
        <span style={{ marginLeft: 'auto', fontFamily: PIXEL_MONO, fontSize: 11.5, color: PIXEL.textMuted }}>
          최신 갱신: {fmtTime(refreshedAt)}{loading ? ' · 갱신 중…' : ''}
        </span>
        <button type="button" onClick={refresh} style={chipStyle(false)}>새로고침</button>
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
        {badge('모의매매 전용 · 실계좌/실주문 없음', PIXEL.gold)}
        {(Object.keys(MARKET_LABEL) as CryptoMarketId[]).map((m) => (
          <button key={m} type="button" onClick={() => setMarket(m)} style={{ ...chipStyle(market === m), fontFamily: PIXEL_MONO }}>
            {m} {MARKET_LABEL[m]}
          </button>
        ))}
        <span style={{ fontFamily: PIXEL_MONO, fontSize: 11.5, color: overview?.telegramEnabled ? PIXEL.green : PIXEL.gold, marginLeft: 'auto' }}>
          코인 텔레그램 {overview ? (overview.telegramEnabled ? '발송 활성(ENV)' : '비활성(기본)') : '확인 불가'}
        </span>
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
        {TABS.map((t) => (
          <button key={t.id} type="button" onClick={() => setTab(t.id)} style={chipStyle(tab === t.id)}>{t.label}</button>
        ))}
      </div>

      {errors.overview ? <div style={{ fontSize: 11.5, color: PIXEL.goldDim }}>코인 개요 조회 실패({errors.overview}) — 확인 불가. 0으로 처리하지 않습니다.</div> : null}

      {tab === 'TYPE_A' || tab === 'TYPE_B' ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ fontSize: 11.5, color: PIXEL.textMuted }}>
            {STRATEGY_LABEL[tab]} — 필수조건 전부 통과 + 사전 등록 추가 확인 + 위험 게이트 통과 시에만 생성됩니다. UNKNOWN 은 통과가 아닙니다.
            {overview?.markets?.[market]?.signals ? ` · 누적 ${overview.markets[market].signals.total}건 / 오늘 ${overview.markets[market].signals.today}건` : ''}
          </div>
          {renderSignalTable(tab)}
        </div>
      ) : null}
      {tab === 'SPOT_PAPER' ? renderAccount('SPOT') : null}
      {tab === 'FUTURES_PAPER' ? renderAccount('FUTURES') : null}
      {tab === 'POSITIONS' ? renderPositions() : null}
      {tab === 'CLOSED_TRADES' ? renderTrades() : null}
      {tab === 'PERFORMANCE' ? renderPerformance() : null}
      {tab === 'LANES' ? renderLanes() : null}
      {tab === 'COMPLETENESS' ? renderCompleteness() : null}
      {tab === 'TELEGRAM' ? renderTelegram() : null}

      <div style={{ fontSize: 11, color: PIXEL.textMuted }}>
        ※ 이 영역은 조건검색·모의매매 기록입니다. 매매 지시·수익 보장이 아니며 실제 주문 권한이 없습니다(executionAuthority=NONE).
        모의 성과는 실거래 수익성을 보장하지 않습니다.
      </div>
    </section>
  );
}
