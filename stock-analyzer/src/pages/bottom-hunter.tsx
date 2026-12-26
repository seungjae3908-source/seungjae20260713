/**
 * Bottom Hunter S1.0 — 상승 초기 후보 조건검색기 화면.
 *
 * 규칙:
 *  - 이 화면은 조건검색(관찰) 결과다. 매수·매도 신호가 아니며 주문 기능이 없다(executionAuthority=NONE).
 *  - 데이터가 없거나 못 읽으면 0 이나 '정상'이 아니라 '확인 불가'/'스캔 기록 없음'으로 표시한다.
 *  - UNKNOWN(판정 불가)은 충족으로 표시하지 않는다.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { authorizedFetch } from '@/lib/auth-fetch';
import { PIXEL, PIXEL_MONO, PIXEL_SANS } from '@/lib/pixel-floor';
import BottomHunterCryptoPanel from '@/components/BottomHunterCryptoPanel';

type LaneId = 'KR' | 'US' | 'SPOT' | 'FUTURES';
type CandidateState = 'WATCH' | 'EARLY' | 'CONFIRM' | 'INVALIDATED' | 'EXPIRED';
type Tri = 'T' | 'F' | 'U';

const LANES: Array<{ id: LaneId; label: string; timeframe: string }> = [
  { id: 'KR', label: '한국 주식', timeframe: '1D' },
  { id: 'US', label: '미국 주식', timeframe: '1D' },
  { id: 'SPOT', label: '업비트 현물', timeframe: '4H' },
  { id: 'FUTURES', label: '비트겟 선물', timeframe: '4H' },
];

const STATE_LABEL: Record<string, string> = {
  WATCH: '관찰',
  EARLY: 'EARLY 초기',
  CONFIRM: 'CONFIRM 확인',
  INVALIDATED: '무효화',
  EXPIRED: '만료',
  NONE: '해당없음',
};

const STATE_COLOR: Record<string, string> = {
  CONFIRM: PIXEL.green,
  EARLY: PIXEL.gold,
  WATCH: PIXEL.blue,
  INVALIDATED: PIXEL.red,
  EXPIRED: PIXEL.textMuted,
  NONE: PIXEL.textMuted,
};

interface LaneSummary {
  lane: LaneId;
  label: string;
  timeframe: string;
  scanned_at: number;
  scanned_at_kst: string;
  data_status: string;
  data_status_detail: string | null;
  universe_count: number;
  evaluated_count: number;
  missing_data_count: number;
  state_counts: Record<string, number>;
  unknown: { group_unknown_rate: number | null; symbols_with_unknown_group: number };
  gate_fail_counts: { data: number; liquidity: number; price: number; volCap: number };
  top_reject_reasons: Array<{ code: string; count: number }>;
  freshness: {
    latest_bar_iso: string | null;
    stale_count: number;
    fresh_count: number;
    unknown_count: number;
  };
  scan_failures: string[];
  duration_ms: number;
  params_version: string;
}

interface Card {
  card_id: string;
  market: LaneId;
  symbol: string;
  name: string | null;
  timeframe: string;
  state: CandidateState;
  detected_at_kst: string;
  asof_bar_close_kst: string | null;
  freshness_sec: number | null;
  price: {
    close: number;
    currency: string;
    atr: number | null;
    atr_pct: number | null;
    vwap: number | null;
    poc_proxy: number | null;
    low_n: number | null;
    swing_low: number | null;
    ret20: number | null;
    rs_rank: number | null;
  };
  evidence: Array<{ group: string; label: string; status: Tri; detail: string; threshold: string; value: number | null; score: number | null }>;
  missing_confirmations: Array<{ code: string; label: string; status: Tri; detail: string }>;
  invalidation: Array<{ code: string; condition: string; currentValue: string; distancePct: number | null; active: boolean }>;
  invalidation_condition_summary: string[];
  risks: Array<{ code: string; points: number; note: string }>;
  score: {
    total: number;
    confidence: number;
    components: Array<{ group: string; weight: number; score: number | null; status: Tri; contribution: number | null; excluded: string | null }>;
    penalties: Array<{ code: string; points: number; note: string }>;
    methodVersion: string;
    rank_score: number;
    rank: number;
  };
  reason: string;
  reason_codes: string[];
  data_quality: {
    bars: number;
    auxBars: number;
    flowsRowsUsed: number;
    flowDate: string | null;
    freshnessSec: number | null;
    stale: boolean;
    missingFields: string[];
  };
  disclaimers: string[];
}

interface PopulationRow {
  symbol: string;
  name: string | null;
  evaluationStatus: 'EVALUATED' | 'DATA_MISSING' | 'DATA_ERROR';
  state: string;
  reason: string;
  reasonCodes: string[];
  groups: Record<string, Tri>;
  unknownGroups: string[];
  scoreTotal: number | null;
  asofBarTimeIso: string | null;
  stale: boolean | null;
}

interface Transition {
  at_iso: string;
  lane: LaneId;
  symbol: string;
  name: string | null;
  from: string;
  to: string;
  reason: string;
  reason_codes: string[];
  price: number | null;
}

interface CandidatesResponse {
  ok: boolean;
  lanes: Record<string, {
    status: 'OK' | 'NO_SCAN_YET';
    summary: LaneSummary | null;
    counts: Record<string, number>;
    candidates: Card[];
  }>;
}

interface PopulationResponse {
  ok: boolean;
  status: 'OK' | 'NO_SCAN_YET';
  total: number | null;
  populationTotal: number | null;
  evaluationStatusCounts: Record<string, number> | null;
  rows: PopulationRow[];
  message?: string;
}

interface StatusResponse {
  ok: boolean;
  dataStatus: string;
  incompleteLanes?: LaneId[];
  lastScanAtKst?: string | null;
  lanes?: Record<string, LaneSummary>;
  message?: string;
}

function fmtNumber(value: number | null | undefined, digits = 2): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '확인 불가';
  return value.toLocaleString('ko-KR', { maximumFractionDigits: digits });
}

function fmtPercent(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '확인 불가';
  return `${(value * 100).toFixed(digits)}%`;
}

function fmtTime(iso: string | null | undefined): string {
  if (!iso) return '확인 불가';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '확인 불가';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const boxStyle = {
  border: `1px solid ${PIXEL.line}`,
  background: PIXEL.panel,
  padding: '8px 10px',
} as const;

function Badge({ state }: { state: string }) {
  return (
    <span style={{
      display: 'inline-block',
      border: `1px solid ${STATE_COLOR[state] ?? PIXEL.line}`,
      color: STATE_COLOR[state] ?? PIXEL.text,
      background: PIXEL.shell,
      padding: '1px 6px',
      fontSize: 11,
      fontWeight: 700,
      whiteSpace: 'nowrap',
    }}>
      {STATE_LABEL[state] ?? state}
    </span>
  );
}

function TriBadge({ label, status, detail }: { label: string; status: Tri; detail?: string }) {
  const color = status === 'T' ? PIXEL.green : status === 'F' ? PIXEL.textMuted : PIXEL.gold;
  return (
    <span
      title={detail}
      style={{
        display: 'inline-flex', alignItems: 'center', gap: 4,
        border: `1px solid ${color}`, padding: '1px 5px', fontSize: 11, color, background: PIXEL.shell,
      }}
    >
      <b>{label}</b>
      <span>{status === 'T' ? '충족' : status === 'F' ? '미충족' : '판정불가'}</span>
    </span>
  );
}

function CandidateCardView({ card }: { card: Card }) {
  const [open, setOpen] = useState(false);
  const unknownGroups = card.evidence.filter((e) => e.status === 'U');
  return (
    <div style={{ ...boxStyle, borderLeft: `4px solid ${STATE_COLOR[card.state] ?? PIXEL.line}`, display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
        <Badge state={card.state} />
        <strong style={{ fontFamily: PIXEL_MONO, fontSize: 14 }}>{card.symbol}</strong>
        <span style={{ fontSize: 13 }}>{card.name ?? ''}</span>
        <span style={{ fontFamily: PIXEL_MONO, fontSize: 11, color: PIXEL.textMuted }}>
          {card.timeframe} · 순위 #{card.score.rank} · 점수 {card.score.total.toFixed(1)} · 신뢰도 {Math.round(card.score.confidence * 100)}%
        </span>
        <span style={{ marginLeft: 'auto', fontFamily: PIXEL_MONO, fontSize: 11, color: PIXEL.textMuted }}>
          감지 {fmtTime(card.detected_at_kst)} · 기준봉 {fmtTime(card.asof_bar_close_kst)}
        </span>
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, fontFamily: PIXEL_MONO, fontSize: 12 }}>
        <span>현재가 <b>{fmtNumber(card.price.close, 8)} {card.price.currency}</b></span>
        <span>ATR {fmtPercent(card.price.atr_pct)}</span>
        <span>20봉수익률 {fmtPercent(card.price.ret20)}</span>
        <span>상대강도 {card.price.rs_rank === null ? '확인 불가' : card.price.rs_rank.toFixed(2)}</span>
        <span>VWAP {card.price.vwap === null ? '판정불가' : fmtNumber(card.price.vwap, 6)}</span>
        <span>신선도 {card.freshness_sec === null ? '확인 불가' : `${Math.round(card.freshness_sec / 60)}분 경과`}{card.data_quality.stale ? ' (지연)' : ''}</span>
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
        {card.evidence.map((e) => (
          <TriBadge key={e.group} label={`${e.group} ${e.label}`} status={e.status} detail={`${e.detail} / 기준: ${e.threshold}`} />
        ))}
      </div>

      <div style={{ fontSize: 12, color: PIXEL.text }}>{card.reason}</div>

      {card.missing_confirmations.length > 0 ? (
        <div style={{ fontSize: 11.5, color: PIXEL.textMuted }}>
          <b style={{ color: PIXEL.text }}>부족한 확인 조건:</b>{' '}
          {card.missing_confirmations.slice(0, 6).map((m) => `${m.label}(${m.status === 'U' ? '판정불가' : '미충족'})`).join(' · ')}
          {card.missing_confirmations.length > 6 ? ` 외 ${card.missing_confirmations.length - 6}건` : ''}
        </div>
      ) : null}

      <div style={{ fontSize: 11.5, color: PIXEL.textMuted }}>
        <b style={{ color: PIXEL.text }}>무효화 조건:</b> {card.invalidation_condition_summary.join(' / ')}
      </div>

      {card.risks.length > 0 ? (
        <div style={{ fontSize: 11.5, color: PIXEL.textMuted }}>
          <b style={{ color: PIXEL.text }}>위험 요인:</b> {card.risks.map((r) => `${r.note}(-${r.points}p)`).join(' · ')}
        </div>
      ) : null}

      {unknownGroups.length > 0 || card.data_quality.missingFields.length > 0 ? (
        <div style={{ fontSize: 11.5, color: PIXEL.goldDim }}>
          <b>판정불가/누락 데이터:</b>{' '}
          {unknownGroups.map((g) => `${g.group}`).join(', ')}
          {card.data_quality.missingFields.length > 0 ? ` · 누락 필드: ${card.data_quality.missingFields.join(', ')}` : ''}
        </div>
      ) : null}

      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        style={{ alignSelf: 'flex-start', fontFamily: PIXEL_SANS, fontSize: 11, border: `1px solid ${PIXEL.line}`, background: PIXEL.shell, color: PIXEL.text, padding: '2px 8px', cursor: 'pointer' }}
      >
        {open ? '상세 접기' : '점수 구성·근거 자세히'}
      </button>

      {open ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8, borderTop: `1px dashed ${PIXEL.lineSoft}`, paddingTop: 8 }}>
          <table style={{ borderCollapse: 'collapse', fontFamily: PIXEL_MONO, fontSize: 11.5, width: '100%' }}>
            <thead>
              <tr style={{ textAlign: 'left', color: PIXEL.textMuted }}>
                <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>그룹</th>
                <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>가중치</th>
                <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>상태</th>
                <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>점수</th>
                <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>기여</th>
                <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>근거</th>
              </tr>
            </thead>
            <tbody>
              {card.score.components.map((c) => {
                const ev = card.evidence.find((e) => e.group === c.group);
                return (
                  <tr key={c.group}>
                    <td style={{ padding: '2px 4px' }}>{c.group} {ev?.label ?? ''}</td>
                    <td style={{ padding: '2px 4px' }}>{c.weight.toFixed(2)}</td>
                    <td style={{ padding: '2px 4px' }}>{c.status === 'T' ? '충족' : c.status === 'F' ? '미충족' : '판정불가'}</td>
                    <td style={{ padding: '2px 4px' }}>{c.score === null ? '—' : c.score.toFixed(2)}</td>
                    <td style={{ padding: '2px 4px' }}>{c.contribution === null ? (c.excluded ?? '—') : c.contribution.toFixed(1)}</td>
                    <td style={{ padding: '2px 4px', color: PIXEL.textMuted }}>{ev?.detail ?? ''}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div style={{ fontSize: 11, color: PIXEL.textMuted }}>
            점수 방식: 가중평균(판정불가 그룹은 분모에서 제외, 충족으로 계산하지 않음) − 위험 감점(최대 25p). 점수는 순위 참고용이며 수익성 검증이 아니다.
            {card.disclaimers.length > 0 ? ` ${card.disclaimers[0]}` : ''}
          </div>
          <div style={{ fontSize: 11, color: PIXEL.textMuted, fontFamily: PIXEL_MONO }}>
            데이터: 봉 {card.data_quality.bars} · 보조봉 {card.data_quality.auxBars} · 수급 {card.data_quality.flowsRowsUsed}행
            {card.data_quality.flowDate ? `(기준일 ${card.data_quality.flowDate})` : ''} · 기준봉 {fmtTime(card.data_quality.stale ? null : card.asof_bar_close_kst)}
          </div>
        </div>
      ) : null}
    </div>
  );
}


// ───────────────────── ULTIMATE 2.0: 운영 현황(Telegram·성과·스케줄러) ─────────────────────

interface HorizonPerf {
  horizon: string;
  horizon_days: number;
  total: number;
  evaluated: number;
  success: number;
  failure: number;
  not_judgable: number;
  not_due: number;
  in_progress: number;
  data_missing: number;
  delisted: number;
  hit_rate: number | null;
  hit_rate_denominator: number;
  invalidation_rate: number | null;
  avg_mfe: number | null;
  avg_mae: number | null;
  avg_evaluation_hours: number | null;
}

interface PerfSummaryLite { signals: number; horizons: HorizonPerf[] }

interface LaneOverview {
  timezone: string;
  date: string;
  room: { configured: boolean; isolationOk: boolean; missingEnvKey: string | null; botTokenPresent: boolean; room: string };
  session: { state: string; exchangeCalendar: string | null; dayStatus: string | null; timezone: string; inSession: boolean };
  todaySignals: Record<string, number>;
  totalSignals: number;
  unknownSymbols: number | null;
  unknownGroupRate: number | null;
  lastScanAtKst: string | null;
  lastScanAt: number | null;
  dataStatus: string | null;
  evalCounts: { evaluated: number; pending: number; dataMissing: number; total: number };
  performance: { d7: PerfSummaryLite; d30: PerfSummaryLite; all: PerfSummaryLite; early: PerfSummaryLite; confirm: PerfSummaryLite };
  conversions: {
    early_total: number; early_converted_to_confirm: number; conversion_rate: number | null;
    confirm_total: number; confirm_invalidated: number; confirm_invalidation_rate: number | null; confirm_expired: number;
  };
  todayDeliveries: Record<string, number>;
  lastReportSentAtKst: string | null;
  lastReportId: string | null;
}

interface DeliveryLite {
  delivery_id: string;
  kind: string;
  market: string;
  room: string;
  signal_id: string | null;
  status: string;
  message_id: number | null;
  error_code: string | null;
  attempts: number;
  attempted_at: number;
  attempted_at_kst: string;
  dry_run: boolean;
}

interface SchedulerRunLite {
  run_id: string;
  mode: string;
  status: string;
  started_at: number;
  finished_at: number;
  lanes: string[];
  scanned_lanes: string[];
  signals_created: number;
  deliveries_attempted: number;
  reports_sent: number;
  errors: string[];
  dry_run?: boolean;
  started_at_kst?: string;
}

interface OverviewResponse {
  ok: boolean;
  telegram?: { sendingEnabled: boolean; watchSendingEnabled: boolean };
  scheduler?: {
    state: {
      last_tick_at_kst: string | null;
      last_cycle: { run_id: string; mode: string; status: string; finished_at: number; signals_created: number; deliveries_attempted: number; reports_sent: number; errors: string[] } | null;
      dry_run: boolean;
    } | null;
    lock: { run_id: string; pid: number; started_at: number } | null;
    locked: boolean;
    runs: SchedulerRunLite[];
  };
  lanes?: Record<string, LaneOverview>;
  recentDeliveries?: DeliveryLite[];
  targetHitNote?: string;
}

const DELIVERY_LABEL: Record<string, string> = {
  DELIVERED: '발송 성공',
  FAILED: '발송 실패',
  NOT_CONFIGURED: '방 미설정',
  SKIPPED_DISABLED: '발송 비활성',
  SKIPPED_DUPLICATE: '중복 차단',
  OUTCOME_UNCONFIRMED: '결과 미확인',
  DRY_RUN: '드라이런(미발송)',
  PENDING: '대기',
};

const DELIVERY_COLOR: Record<string, string> = {
  DELIVERED: PIXEL.green,
  FAILED: PIXEL.red,
  NOT_CONFIGURED: PIXEL.red,
  OUTCOME_UNCONFIRMED: PIXEL.gold,
  SKIPPED_DISABLED: PIXEL.textMuted,
  SKIPPED_DUPLICATE: PIXEL.blue,
  DRY_RUN: PIXEL.gold,
};

function horizonPerf1D(summary: PerfSummaryLite | undefined | null): HorizonPerf | null {
  if (!summary || !Array.isArray(summary.horizons)) return null;
  return summary.horizons.find((h) => h.horizon === '1D') ?? null;
}

function hitRateText(summary: PerfSummaryLite | undefined | null): string {
  const h = horizonPerf1D(summary);
  if (!h) return '확인 불가';
  if (h.hit_rate === null) {
    return `NOT_AVAILABLE(평가완료 ${h.hit_rate_denominator}건)`;
  }
  return `${fmtPercent(h.hit_rate)} (성공 ${h.success}/${h.hit_rate_denominator}건${h.hit_rate_denominator < 30 ? ' · 표본 적음·통계 미검증' : ''})`;
}

function horizonsLine(summary: PerfSummaryLite | undefined | null): string {
  if (!summary || !Array.isArray(summary.horizons)) return '확인 불가';
  return summary.horizons
    .map((h) => `${h.horizon}:${h.hit_rate === null ? 'N/A' : fmtPercent(h.hit_rate)}(${h.success}/${h.hit_rate_denominator})`)
    .join(' · ');
}

function evalLine(summary: PerfSummaryLite | undefined | null): string {
  const h = horizonPerf1D(summary);
  if (!h) return '확인 불가';
  return `평가 ${h.evaluated} · 진행중 ${h.in_progress} · 미도래 ${h.not_due} · 결측 ${h.data_missing} · 상장폐지 ${h.delisted} · 방향미확정 ${h.not_judgable}`;
}

function RoomChip({ lane, room, sendingEnabled }: { lane: string; room?: LaneOverview['room']; sendingEnabled: boolean | undefined }) {
  const ok = room?.configured === true && room?.isolationOk === true;
  return (
    <span style={{
      fontFamily: PIXEL_MONO, fontSize: 11.5, padding: '2px 8px',
      border: `1px solid ${ok ? PIXEL.green : PIXEL.red}`, color: ok ? PIXEL.green : PIXEL.red,
    }}>
      {lane} 방 {ok ? '연결됨' : `미설정/격리실패${room?.missingEnvKey ? `(${room.missingEnvKey})` : ''}`}
      {ok && sendingEnabled === false ? ' · 발송 비활성' : ''}
    </span>
  );
}

function LaneOpsSection({
  lane, laneLabel, ov, targetHitNote, previewText, previewLoading, onPreview,
}: {
  lane: LaneId;
  laneLabel: string;
  ov: LaneOverview | null;
  targetHitNote: string | undefined;
  previewText: string | null;
  previewLoading: boolean;
  onPreview: () => void;
}) {
  if (!ov) {
    return (
      <section style={{ ...boxStyle, display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ fontFamily: PIXEL_MONO, fontSize: 12.5, fontWeight: 700 }}>{lane} 운영 현황 · Telegram · 성과 · 스케줄러</div>
        <div style={{ fontSize: 12.5, color: PIXEL.goldDim }}>운영 현황 데이터를 불러오지 못했습니다(확인 불가). 0으로 처리하지 않습니다.</div>
      </section>
    );
  }
  const todayTotal = ov.todaySignals?.total ?? 0;
  const delivered = ov.todayDeliveries?.DELIVERED ?? 0;
  const failed = (ov.todayDeliveries?.FAILED ?? 0) + (ov.todayDeliveries?.NOT_CONFIGURED ?? 0) + (ov.todayDeliveries?.OUTCOME_UNCONFIRMED ?? 0);
  const dry = ov.todayDeliveries?.DRY_RUN ?? 0;
  const conv = ov.conversions;
  const convTotal = conv.early_converted_to_confirm + conv.early_total + conv.confirm_total + conv.confirm_invalidated;
  return (
    <section style={{ ...boxStyle, display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
        <div style={{ fontFamily: PIXEL_MONO, fontSize: 12.5, fontWeight: 700 }}>{lane} {laneLabel} 운영 현황 · Telegram · 성과 · 스케줄러</div>
        <span style={{ fontFamily: PIXEL_MONO, fontSize: 11.5, color: PIXEL.textMuted }}>
          기준일 {ov.date} ({ov.timezone}) · 세션 {ov.session.state}
          {ov.session.exchangeCalendar ? ` · ${ov.session.exchangeCalendar}` : ''}{ov.session.dayStatus ? ` · ${ov.session.dayStatus}` : ''}
        </span>
        <span style={{ fontFamily: PIXEL_MONO, fontSize: 11.5, color: ov.room.configured && ov.room.isolationOk ? PIXEL.green : PIXEL.red }}>
          {ov.room.configured && ov.room.isolationOk ? 'Telegram 전용 방 연결됨' : `Telegram 방 미설정/격리실패${ov.room.missingEnvKey ? ` (${ov.room.missingEnvKey})` : ''}`}
        </span>
        <span style={{ fontFamily: PIXEL_MONO, fontSize: 11.5, color: PIXEL.textMuted }}>
          Bot 토큰 {ov.room.botTokenPresent ? '설정됨' : '없음'}
        </span>
        <button type="button" onClick={onPreview} disabled={previewLoading} style={{
          marginLeft: 'auto', fontFamily: PIXEL_SANS, fontSize: 12, padding: '3px 10px',
          border: `1px solid ${PIXEL.line}`, background: PIXEL.shell, color: PIXEL.text, cursor: 'pointer', opacity: previewLoading ? 0.6 : 1,
        }}>
          {previewLoading ? '보고서 생성 중…' : '일일 보고서 미리보기(발송 안 함)'}
        </button>
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, fontFamily: PIXEL_MONO, fontSize: 12 }}>
        <span>당일 신호 <b>{todayTotal}</b> (EARLY {ov.todaySignals?.EARLY ?? 0} · CONFIRM {ov.todaySignals?.CONFIRM ?? 0} · WATCH {ov.todaySignals?.WATCH ?? 0})</span>
        <span>누적 신호 <b>{ov.totalSignals}</b></span>
        <span>오늘 발송 성공 <b style={{ color: delivered > 0 ? PIXEL.green : PIXEL.text }}>{delivered}</b> · 실패 <b style={{ color: failed > 0 ? PIXEL.red : PIXEL.text }}>{failed}</b> · 드라이런 <b>{dry}</b></span>
        <span>평가 완료 <b>{ov.evalCounts.evaluated}</b> · 평가 대기 <b style={{ color: ov.evalCounts.pending > 0 ? PIXEL.gold : PIXEL.text }}>{ov.evalCounts.pending}</b> · 결측/상폐 <b>{ov.evalCounts.dataMissing}</b></span>
        <span>UNKNOWN 포함 심볼 <b>{ov.unknownSymbols === null ? '확인 불가' : ov.unknownSymbols}</b> · 판정불가 그룹 비율 <b>{fmtPercent(ov.unknownGroupRate)}</b></span>
        <span>마지막 스캔 <b>{fmtTime(ov.lastScanAtKst)}</b> ({ov.dataStatus ?? '확인 불가'})</span>
        <span>마지막 정상 보고서 <b>{ov.lastReportSentAtKst ? fmtTime(ov.lastReportSentAtKst) : '발송 기록 없음'}</b>{ov.lastReportId ? ` (${ov.lastReportId})` : ''}</span>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 3, fontFamily: PIXEL_MONO, fontSize: 11.5, borderTop: `1px solid ${PIXEL.line}`, paddingTop: 6 }}>
        <div>적중률(방향·1D) 최근 7일: <b>{hitRateText(ov.performance.d7)}</b></div>
        <div style={{ color: PIXEL.textMuted }}>  {evalLine(ov.performance.d7)}</div>
        <div>적중률(방향·1D) 최근 30일: <b>{hitRateText(ov.performance.d30)}</b></div>
        <div style={{ color: PIXEL.textMuted }}>  {evalLine(ov.performance.d30)}</div>
        <div>누적 전체(horizon별): <b>{horizonsLine(ov.performance.all)}</b></div>
        <div style={{ color: PIXEL.textMuted }}>  {evalLine(ov.performance.all)}</div>
        <div>EARLY 성과(전체): <b>{hitRateText(ov.performance.early)}</b> · CONFIRM 성과(전체): <b>{hitRateText(ov.performance.confirm)}</b></div>
        <div style={{ color: PIXEL.textMuted }}>  EARLY→CONFIRM 전환율 {conv.conversion_rate === null ? 'NOT_AVAILABLE' : `${fmtPercent(conv.conversion_rate)} (${conv.early_converted_to_confirm}/${conv.early_total})`} · CONFIRM 이후 무효화율 {conv.confirm_invalidation_rate === null ? 'NOT_AVAILABLE' : `${fmtPercent(conv.confirm_invalidation_rate)} (${conv.confirm_invalidated}/${conv.confirm_total})`} · 만료 {conv.confirm_expired}</div>
        <div style={{ color: PIXEL.textMuted }}>
          목표 도달률: NOT_AVAILABLE — {targetHitNote ?? '목표 수익률 설정 미승인'} · 적중률은 방향 일치 비율이며 수익성이 아닙니다(비용 미반영).
        </div>
      </div>

      {previewText !== null ? (
        <div style={{ borderTop: `1px solid ${PIXEL.line}`, paddingTop: 6 }}>
          <div style={{ fontFamily: PIXEL_MONO, fontSize: 11.5, color: PIXEL.textMuted, marginBottom: 4 }}>
            일일 보고서 미리보기 — 발송하지 않았습니다(dry-run).
          </div>
          <pre style={{ margin: 0, fontFamily: PIXEL_MONO, fontSize: 11, whiteSpace: 'pre-wrap', color: PIXEL.text, maxHeight: 360, overflowY: 'auto' }}>
            {previewText}
          </pre>
        </div>
      ) : null}
    </section>
  );
}

export default function BottomHunterPage(_props: { embedded?: boolean }) {
  const [market, setMarket] = useState<LaneId>('KR');
  const [topN, setTopN] = useState<number>(10);
  const [status, setStatus] = useState<StatusResponse | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [laneData, setLaneData] = useState<CandidatesResponse['lanes'][string] | null>(null);
  const [candLoading, setCandLoading] = useState<boolean>(true);
  const [population, setPopulation] = useState<PopulationResponse | null>(null);
  const [history, setHistory] = useState<Transition[]>([]);
  const [scanning, setScanning] = useState<boolean>(false);
  const [scanMessage, setScanMessage] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [popStateFilter, setPopStateFilter] = useState<string>('ALL');
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [previewText, setPreviewText] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState<boolean>(false);

  const refresh = useCallback(() => setRefreshTick((v) => v + 1), []);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await authorizedFetch('/api/bottom-hunter/overview', { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = await res.json() as OverviewResponse;
        if (!controller.signal.aborted && body.ok) setOverview(body);
      } catch {
        if (!controller.signal.aborted) setOverview(null);
      }
    })();
    return () => controller.abort();
  }, [refreshTick]);

  useEffect(() => {
    setPreviewText(null);
  }, [market]);

  const loadReportPreview = useCallback(async () => {
    if (previewLoading) return;
    setPreviewLoading(true);
    try {
      const res = await authorizedFetch(`/api/bottom-hunter/reports/preview?lane=${market}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json() as { ok?: boolean; text?: string };
      setPreviewText(body.text ?? '보고서 텍스트를 받지 못했습니다(확인 불가).');
    } catch (error) {
      setPreviewText(`보고서 미리보기 실패: ${(error as Error).message || '확인 불가'}`);
    } finally {
      setPreviewLoading(false);
    }
  }, [market, previewLoading]);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await authorizedFetch('/api/bottom-hunter/status', { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = await res.json() as StatusResponse;
        if (!controller.signal.aborted) {
          setStatus(body);
          setStatusError(null);
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          setStatus(null);
          setStatusError((error as Error).message || '확인 불가');
        }
      }
    })();
    return () => controller.abort();
  }, [refreshTick]);

  useEffect(() => {
    const controller = new AbortController();
    setCandLoading(true);
    void (async () => {
      try {
        const res = await authorizedFetch(`/api/bottom-hunter/candidates?lane=${market}&limit=${topN}`, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = await res.json() as CandidatesResponse;
        if (!controller.signal.aborted) setLaneData(body.lanes?.[market] ?? null);
      } catch {
        if (!controller.signal.aborted) setLaneData(null);
      } finally {
        if (!controller.signal.aborted) setCandLoading(false);
      }
    })();
    return () => controller.abort();
  }, [market, topN, refreshTick]);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await authorizedFetch(`/api/bottom-hunter/population?lane=${market}&limit=40`, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = await res.json() as PopulationResponse;
        if (!controller.signal.aborted) setPopulation(body);
      } catch {
        if (!controller.signal.aborted) setPopulation(null);
      }
    })();
    return () => controller.abort();
  }, [market, refreshTick]);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await authorizedFetch(`/api/bottom-hunter/history?lane=${market}&limit=60`, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = await res.json() as { transitions?: Transition[] };
        if (!controller.signal.aborted) {
          setHistory((body.transitions ?? []).filter((t) => t.to === 'INVALIDATED' || t.to === 'EXPIRED'));
        }
      } catch {
        if (!controller.signal.aborted) setHistory([]);
      }
    })();
    return () => controller.abort();
  }, [market, refreshTick]);

  const runScan = useCallback(async () => {
    if (scanning) return;
    setScanning(true);
    setScanMessage(null);
    try {
      const res = await authorizedFetch('/api/bottom-hunter/scan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lane: 'ALL' }),
      });
      const body = await res.json() as { ok?: boolean; error?: string; message?: string; lanes?: Record<string, { data_status?: string; duration_ms?: number } | null> };
      if (!res.ok || !body.ok) {
        setScanMessage(`스캔 실패: ${body.error ?? `HTTP ${res.status}`}`);
      } else {
        const parts = Object.entries(body.lanes ?? {}).map(([lane, s]) => `${lane} ${s?.data_status ?? 'UNKNOWN'}`);
        setScanMessage(`스캔 완료(${parts.join(' · ')}) — 관찰 전용, 주문 없음`);
      }
    } catch (error) {
      setScanMessage(`스캔 실패: ${(error as Error).message || '확인 불가'}`);
    } finally {
      setScanning(false);
      refresh();
    }
  }, [scanning, refresh]);

  const laneMeta = LANES.find((l) => l.id === market) ?? LANES[0];
  const summary = laneData?.summary ?? null;
  const statusLanes = status?.lanes ?? {};
  const candidates = laneData?.candidates ?? [];
  const byState = useMemo(() => ({
    EARLY: candidates.filter((c) => c.state === 'EARLY'),
    CONFIRM: candidates.filter((c) => c.state === 'CONFIRM'),
    WATCH: candidates.filter((c) => c.state === 'WATCH'),
  }), [candidates]);

  const popRows = useMemo(() => {
    const rows = population?.rows ?? [];
    if (popStateFilter === 'ALL') return rows;
    if (popStateFilter === 'DATA_MISSING' || popStateFilter === 'DATA_ERROR') {
      return rows.filter((r) => r.evaluationStatus === popStateFilter);
    }
    return rows.filter((r) => r.state === popStateFilter);
  }, [population, popStateFilter]);

  const chipStyle = (active: boolean) => ({
    fontFamily: PIXEL_SANS,
    fontSize: 12,
    padding: '3px 10px',
    border: `1px solid ${active ? PIXEL.gold : PIXEL.line}`,
    background: active ? PIXEL.gold : PIXEL.shell,
    color: active ? '#fff' : PIXEL.text,
    cursor: 'pointer',
  } as const);

  return (
    <div style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 10, fontFamily: PIXEL_SANS, color: PIXEL.text }}>
      <header style={{ ...boxStyle, display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center' }}>
        <div>
          <div style={{ fontFamily: PIXEL_MONO, fontSize: 16, fontWeight: 700 }}>Bottom Hunter 조건검색기 <span style={{ fontSize: 11, color: PIXEL.textMuted }}>S1.0 · 관찰 전용 · executionAuthority=NONE</span></div>
          <div style={{ fontSize: 11.5, color: PIXEL.textMuted }}>
            상승 초기 구조 후보를 4개 시장 전체 종목에서 찾습니다. 매수·매도 신호가 아니며 주문을 실행하지 않습니다. 수익성·적중률은 별도 검증 전입니다.
          </div>
        </div>
        <div style={{ marginLeft: 'auto', display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <span style={{ fontFamily: PIXEL_MONO, fontSize: 11.5, color: PIXEL.textMuted }}>
            마지막 스캔: {status?.dataStatus === 'NO_SCAN_YET' ? '기록 없음' : fmtTime(status?.lastScanAtKst)}
            {status ? ` · ${status.dataStatus === 'ALL_LANES_SCANNED' ? '4개 시장 전체 완료' : status.dataStatus === 'NO_SCAN_YET' ? '미실행' : `미완료: ${(status.incompleteLanes ?? []).join(', ') || '확인 불가'}`}` : ''}
          </span>
          <button type="button" onClick={refresh} style={{ ...chipStyle(false) }}>새로고침</button>
          <button type="button" onClick={() => void runScan()} disabled={scanning} style={{ ...chipStyle(false), opacity: scanning ? 0.6 : 1 }}>
            {scanning ? '전체 스캔 실행 중…' : '4개 시장 스캔 실행'}
          </button>
        </div>
        {scanMessage ? <div style={{ width: '100%', fontFamily: PIXEL_MONO, fontSize: 11.5, color: scanMessage.startsWith('스캔 실패') ? PIXEL.red : PIXEL.textMuted }}>{scanMessage}</div> : null}
        {statusError ? <div style={{ width: '100%', fontSize: 11.5, color: PIXEL.goldDim }}>상태 조회 실패({statusError}) — 확인 불가. 0으로 처리하지 않습니다.</div> : null}
      </header>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
        {LANES.map((lane) => {
          const s = statusLanes[lane.id];
          return (
            <button key={lane.id} type="button" onClick={() => setMarket(lane.id)} style={{ ...chipStyle(market === lane.id), fontFamily: PIXEL_MONO, fontSize: 12.5 }}>
              {lane.id} {lane.label}
              {s ? ` · ${s.state_counts?.EARLY ?? 0}/${s.state_counts?.CONFIRM ?? 0}/${s.state_counts?.WATCH ?? 0}` : ' · 미스캔'}
            </button>
          );
        })}
        <span style={{ marginLeft: 'auto', fontSize: 11.5, color: PIXEL.textMuted }}>Top-N</span>
        {[3, 5, 10].map((n) => (
          <button key={n} type="button" onClick={() => setTopN(n)} style={chipStyle(topN === n)}>{n}</button>
        ))}
      </div>

      <section style={{ ...boxStyle, display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
          <div style={{ fontFamily: PIXEL_MONO, fontSize: 12.5, fontWeight: 700 }}>Telegram · 스케줄러 상태</div>
          <span style={{ fontFamily: PIXEL_MONO, fontSize: 11.5, color: overview?.telegram?.sendingEnabled ? PIXEL.green : PIXEL.gold }}>
            자동 발송 {overview ? (overview.telegram?.sendingEnabled ? '활성(ENV true)' : '비활성(기본·승인 전)') : '확인 불가'}
            {' · '}WATCH {overview ? (overview.telegram?.watchSendingEnabled ? '설정됨' : '미설정') : '확인 불가'}
          </span>
          <span style={{ fontFamily: PIXEL_MONO, fontSize: 11.5, color: overview?.scheduler?.locked ? PIXEL.gold : PIXEL.textMuted }}>
            스케줄러 마지막 틱 {overview?.scheduler?.state?.last_tick_at_kst ? fmtTime(overview.scheduler.state.last_tick_at_kst) : '실행 기록 없음'}
            {overview?.scheduler?.state?.last_cycle ? ` · 마지막 사이클 ${overview.scheduler.state.last_cycle.mode}/${overview.scheduler.state.last_cycle.status}` : ''}
            {overview?.scheduler?.locked ? ` · 잠금 보유(${overview.scheduler.lock?.run_id ?? '확인 불가'})` : ' · 잠금 없음'}
            {overview?.scheduler?.state ? (overview.scheduler.state.dry_run ? ' · 드라이런 모드' : ' · 실제 발송 모드') : ''}
          </span>
        </div>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          {LANES.map((lane) => (
            <RoomChip key={lane.id} lane={lane.id} room={overview?.lanes?.[lane.id]?.room} sendingEnabled={overview?.telegram?.sendingEnabled} />
          ))}
        </div>
        <div style={{ fontSize: 11, color: PIXEL.textMuted }}>
          각 시장 방은 자기 시장 신호·보고서만 받습니다. 방이 미설정이거나 채팅방 ID 가 중복되면 임의로 대체하지 않고 미설정으로 기록합니다.
        </div>
      </section>

      <LaneOpsSection
        lane={market}
        laneLabel={laneMeta.label}
        ov={overview?.lanes?.[market] ?? null}
        targetHitNote={overview?.targetHitNote}
        previewText={previewText}
        previewLoading={previewLoading}
        onPreview={() => void loadReportPreview()}
      />

      <section style={{ ...boxStyle, display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
          <div style={{ fontFamily: PIXEL_MONO, fontSize: 12.5, fontWeight: 700 }}>코인 전용 — Bottom Hunter CRYPTO ULTIMATE (Upbit 현물 · Bitget 선물)</div>
          <span style={{ fontFamily: PIXEL_MONO, fontSize: 11, padding: '2px 6px', border: `1px solid ${PIXEL.gold}`, color: PIXEL.gold }}>모의매매 전용 · 실행권한 NONE</span>
        </div>
        <div style={{ fontSize: 11, color: PIXEL.textMuted }}>
          바닥 반전형(TYPE A)과 눌림목 돌파형(TYPE B)은 조건·신호 ID·성과를 독립 관리하며 합산하지 않습니다. 실제 계좌와 분리된 모의계좌만 표시하고 주문·발송 요청을 보내지 않습니다.
        </div>
        <BottomHunterCryptoPanel />
      </section>

      <section style={{ ...boxStyle, display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ fontFamily: PIXEL_MONO, fontSize: 12.5, fontWeight: 700 }}>최근 신호 발송 이력 (모든 시장 · 최대 20건)</div>
        {(overview?.recentDeliveries ?? []).length === 0 ? (
          <div style={{ fontSize: 12, color: PIXEL.textMuted }}>
            {overview ? '발송 이력이 없습니다(아직 신호 발송 시도 없음).' : '발송 이력 확인 불가.'}
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ borderCollapse: 'collapse', width: '100%', fontFamily: PIXEL_MONO, fontSize: 11.5 }}>
              <thead>
                <tr style={{ textAlign: 'left', color: PIXEL.textMuted }}>
                  <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>시각(KST)</th>
                  <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>시장/방</th>
                  <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>종류</th>
                  <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>신호</th>
                  <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>상태</th>
                  <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>시도</th>
                  <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>메시지 ID</th>
                  <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>오류</th>
                </tr>
              </thead>
              <tbody>
                {(overview?.recentDeliveries ?? []).map((d) => (
                  <tr key={d.delivery_id}>
                    <td style={{ padding: '2px 4px' }}>{fmtTime(d.attempted_at_kst)}</td>
                    <td style={{ padding: '2px 4px' }}>{d.market} · {d.room}</td>
                    <td style={{ padding: '2px 4px' }}>{d.kind}</td>
                    <td style={{ padding: '2px 4px', color: PIXEL.textMuted, maxWidth: 260, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.signal_id ?? '—'}</td>
                    <td style={{ padding: '2px 4px', color: DELIVERY_COLOR[d.status] ?? PIXEL.text }}>{DELIVERY_LABEL[d.status] ?? d.status}{d.dry_run ? ' · dry' : ''}</td>
                    <td style={{ padding: '2px 4px' }}>{d.attempts}</td>
                    <td style={{ padding: '2px 4px' }}>{d.message_id === null ? '—' : d.message_id}</td>
                    <td style={{ padding: '2px 4px', color: PIXEL.textMuted }}>{d.error_code ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section style={{ ...boxStyle, display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ fontFamily: PIXEL_MONO, fontSize: 12.5, fontWeight: 700 }}>스케줄러 최근 실행 이력</div>
        {(overview?.scheduler?.runs ?? []).length === 0 ? (
          <div style={{ fontSize: 12, color: PIXEL.textMuted }}>{overview ? '스케줄러 실행 이력이 없습니다(스케줄러 미기동 또는 아직 실행 전).' : '스케줄러 상태 확인 불가.'}</div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ borderCollapse: 'collapse', width: '100%', fontFamily: PIXEL_MONO, fontSize: 11.5 }}>
              <thead>
                <tr style={{ textAlign: 'left', color: PIXEL.textMuted }}>
                  <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>시각(KST)</th>
                  <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>모드</th>
                  <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>상태</th>
                  <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>스캔</th>
                  <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>신호</th>
                  <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>발송시도</th>
                  <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>보고서</th>
                  <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>오류</th>
                </tr>
              </thead>
              <tbody>
                {(overview?.scheduler?.runs ?? []).map((r) => (
                  <tr key={r.run_id}>
                    <td style={{ padding: '2px 4px' }}>{fmtTime(r.started_at_kst ?? new Date(r.started_at).toISOString())}</td>
                    <td style={{ padding: '2px 4px' }}>{r.mode}{r.dry_run ? ' · dry' : ''}</td>
                    <td style={{ padding: '2px 4px', color: r.status === 'OK' ? PIXEL.green : r.status === 'SKIPPED_LOCKED' ? PIXEL.gold : PIXEL.red }}>{r.status}</td>
                    <td style={{ padding: '2px 4px' }}>{(r.scanned_lanes ?? []).join(',') || '—'}</td>
                    <td style={{ padding: '2px 4px' }}>{r.signals_created}</td>
                    <td style={{ padding: '2px 4px' }}>{r.deliveries_attempted}</td>
                    <td style={{ padding: '2px 4px' }}>{r.reports_sent}</td>
                    <td style={{ padding: '2px 4px', color: PIXEL.textMuted }}>{(r.errors ?? []).slice(0, 2).join(' / ') || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section style={{ ...boxStyle, display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ fontFamily: PIXEL_MONO, fontSize: 12.5, fontWeight: 700 }}>{market} {laneMeta.label} · {laneMeta.timeframe}</div>
        {!summary ? (
          <div style={{ fontSize: 12.5, color: PIXEL.goldDim }}>
            {candLoading ? '불러오는 중…' : `${market} 시장 스캔 기록이 없습니다. 상단의 "4개 시장 스캔 실행"을 실행하거나 수집 상태를 확인하세요.`}
          </div>
        ) : (
          <>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, fontFamily: PIXEL_MONO, fontSize: 12 }}>
              <span>유니버스 <b>{summary.universe_count}</b></span>
              <span>평가 <b>{summary.evaluated_count}</b></span>
              <span>데이터 없음 <b style={{ color: summary.missing_data_count > 0 ? PIXEL.red : PIXEL.text }}>{summary.missing_data_count}</b></span>
              <span>EARLY <b style={{ color: PIXEL.gold }}>{summary.state_counts?.EARLY ?? 0}</b></span>
              <span>CONFIRM <b style={{ color: PIXEL.green }}>{summary.state_counts?.CONFIRM ?? 0}</b></span>
              <span>WATCH <b style={{ color: PIXEL.blue }}>{summary.state_counts?.WATCH ?? 0}</b></span>
              <span>판정불가 그룹 비율 <b>{summary.unknown.group_unknown_rate === null ? '확인 불가' : fmtPercent(summary.unknown.group_unknown_rate)}</b></span>
              <span>신선 <b>{summary.freshness.fresh_count}</b> · 지연 <b style={{ color: summary.freshness.stale_count > 0 ? PIXEL.gold : PIXEL.text }}>{summary.freshness.stale_count}</b></span>
              <span>기준봉 최신 <b>{fmtTime(summary.freshness.latest_bar_iso)}</b></span>
            </div>
            {summary.data_status !== 'OK' ? (
              <div style={{ fontSize: 12, color: PIXEL.red }}>시장 데이터 상태: {summary.data_status} {summary.data_status_detail ?? ''}</div>
            ) : null}
            {summary.scan_failures.length > 0 ? (
              <div style={{ fontSize: 11.5, color: PIXEL.red }}>스캔 오류 {summary.scan_failures.length}건: {summary.scan_failures.slice(0, 3).join(' / ')}</div>
            ) : null}
            <div style={{ fontSize: 11.5, color: PIXEL.textMuted }}>
              게이트 미달: 데이터 {summary.gate_fail_counts.data} · 유동성 {summary.gate_fail_counts.liquidity} · 가격 {summary.gate_fail_counts.price} · 과확장 {summary.gate_fail_counts.volCap}
              {' '}· 파라미터 {summary.params_version} · 스캔 {summary.scanned_at_kst} ({summary.duration_ms}ms)
            </div>
          </>
        )}
      </section>

      <section style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={{ fontFamily: PIXEL_MONO, fontSize: 13, fontWeight: 700 }}>후보 카드 (Top {topN})</div>
        {!laneData || laneData.status === 'NO_SCAN_YET' ? (
          <div style={{ ...boxStyle, fontSize: 12.5, color: PIXEL.textMuted }}>이 시장의 후보 기록이 없습니다. 후보가 0개인 경우와 스캔이 실행되지 않은 경우를 구분합니다.</div>
        ) : (
          <>
            {(['CONFIRM', 'EARLY', 'WATCH'] as const).map((state) => (
              <div key={state} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ fontFamily: PIXEL_MONO, fontSize: 12, fontWeight: 700, color: STATE_COLOR[state] }}>
                  {STATE_LABEL[state]} ({byState[state].length})
                </div>
                {byState[state].length === 0 ? (
                  <div style={{ fontSize: 12, color: PIXEL.textMuted, paddingLeft: 8 }}>현재 {STATE_LABEL[state]} 후보 없음(스캔은 완료됨)</div>
                ) : (
                  byState[state].slice(0, topN).map((card) => <CandidateCardView key={card.card_id} card={card} />)
                )}
              </div>
            ))}
          </>
        )}
      </section>

      <section style={{ ...boxStyle, display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ fontFamily: PIXEL_MONO, fontSize: 13, fontWeight: 700 }}>스캔 모집단 · 탈락 사유</div>
        {!population || population.status === 'NO_SCAN_YET' ? (
          <div style={{ fontSize: 12.5, color: PIXEL.textMuted }}>{population?.message ?? '모집단 기록이 없습니다.'}</div>
        ) : (
          <>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
              {[
                ['ALL', '전체'],
                ['EARLY', 'EARLY'],
                ['CONFIRM', 'CONFIRM'],
                ['WATCH', 'WATCH'],
                ['NONE', '해당없음(NONE)'],
                ['DATA_MISSING', '데이터 없음'],
                ['DATA_ERROR', '데이터 오류'],
              ].map(([id, label]) => (
                <button key={id} type="button" onClick={() => setPopStateFilter(id)} style={chipStyle(popStateFilter === id)}>{label}</button>
              ))}
              <span style={{ marginLeft: 'auto', fontFamily: PIXEL_MONO, fontSize: 11.5, color: PIXEL.textMuted }}>
                평가 {population.evaluationStatusCounts?.EVALUATED ?? '확인 불가'} · 데이터 없음 {population.evaluationStatusCounts?.DATA_MISSING ?? '확인 불가'} · 오류 {population.evaluationStatusCounts?.DATA_ERROR ?? '확인 불가'}
              </span>
            </div>
            {summary && summary.top_reject_reasons.length > 0 ? (
              <div style={{ fontSize: 11.5, color: PIXEL.textMuted }}>
                주요 탈락 사유: {summary.top_reject_reasons.map((r) => `${r.code} ${r.count}`).join(' · ')}
              </div>
            ) : null}
            <div style={{ overflowX: 'auto' }}>
              <table style={{ borderCollapse: 'collapse', width: '100%', fontFamily: PIXEL_MONO, fontSize: 11.5 }}>
                <thead>
                  <tr style={{ textAlign: 'left', color: PIXEL.textMuted }}>
                    <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>심볼</th>
                    <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>상태</th>
                    <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>그룹(E1~E6)</th>
                    <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>점수</th>
                    <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>사유</th>
                    <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>기준봉</th>
                  </tr>
                </thead>
                <tbody>
                  {popRows.map((row) => (
                    <tr key={row.symbol}>
                      <td style={{ padding: '2px 4px' }}>{row.symbol} {row.name ?? ''}</td>
                      <td style={{ padding: '2px 4px', color: row.evaluationStatus === 'EVALUATED' ? STATE_COLOR[row.state] ?? PIXEL.text : PIXEL.red }}>
                        {row.evaluationStatus === 'EVALUATED' ? (STATE_LABEL[row.state] ?? row.state) : row.evaluationStatus === 'DATA_MISSING' ? '데이터 없음' : '데이터 오류'}
                      </td>
                      <td style={{ padding: '2px 4px' }}>
                        {row.evaluationStatus === 'EVALUATED'
                          ? ['E1', 'E2', 'E3', 'E4', 'E5', 'E6'].map((g) => `${g[1]}:${row.groups[g] ?? '?'}`).join(' ')
                          : '—'}
                      </td>
                      <td style={{ padding: '2px 4px' }}>{row.scoreTotal === null ? '—' : row.scoreTotal.toFixed(1)}</td>
                      <td style={{ padding: '2px 4px', color: PIXEL.textMuted }}>{row.reasonCodes.join(', ')}</td>
                      <td style={{ padding: '2px 4px', color: PIXEL.textMuted }}>{fmtTime(row.asofBarTimeIso)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div style={{ fontSize: 11, color: PIXEL.textMuted }}>
              전체 {population.populationTotal ?? '확인 불가'}종목 중 필터 {population.total ?? '확인 불가'}종목 표시(최대 40행). 탈락한 종목도 모집단에 그대로 기록됩니다.
            </div>
          </>
        )}
      </section>

      <section style={{ ...boxStyle, display: 'flex', flexDirection: 'column', gap: 6 }}>
        <div style={{ fontFamily: PIXEL_MONO, fontSize: 13, fontWeight: 700 }}>무효화 · 만료 이력 ({market})</div>
        {history.length === 0 ? (
          <div style={{ fontSize: 12, color: PIXEL.textMuted }}>최근 무효화·만료 기록이 없습니다(또는 아직 스캔 전).</div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table style={{ borderCollapse: 'collapse', width: '100%', fontFamily: PIXEL_MONO, fontSize: 11.5 }}>
              <thead>
                <tr style={{ textAlign: 'left', color: PIXEL.textMuted }}>
                  <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>시각(KST)</th>
                  <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>심볼</th>
                  <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>변화</th>
                  <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>사유</th>
                  <th style={{ borderBottom: `1px solid ${PIXEL.line}`, padding: '2px 4px' }}>가격</th>
                </tr>
              </thead>
              <tbody>
                {history.slice(0, 40).map((t, idx) => (
                  <tr key={`${t.at_iso}-${t.symbol}-${idx}`}>
                    <td style={{ padding: '2px 4px' }}>{fmtTime(t.at_iso)}</td>
                    <td style={{ padding: '2px 4px' }}>{t.symbol} {t.name ?? ''}</td>
                    <td style={{ padding: '2px 4px', color: STATE_COLOR[t.to] ?? PIXEL.text }}>{STATE_LABEL[t.from] ?? t.from} → {STATE_LABEL[t.to] ?? t.to}</td>
                    <td style={{ padding: '2px 4px', color: PIXEL.textMuted }}>{t.reason_codes.join(', ')}</td>
                    <td style={{ padding: '2px 4px' }}>{t.price === null ? '—' : fmtNumber(t.price, 8)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
