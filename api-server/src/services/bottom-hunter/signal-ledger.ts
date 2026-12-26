/**
 * Bottom Hunter ULTIMATE — 신호 원장(append-only JSONL).
 *
 * - 모든 검색 신호(발송 여부와 무관)를 영구 식별자(signal_id)로 기록한다.
 * - 텔레그램 발송 결과, 가격 성과 평가, 일일 보고서, 스케줄러 실행 이력을 각각 별도 파일로 남긴다.
 * - 파일이 없거나 일부 라인이 손상돼도 나머지 기록을 잃지 않는다(손상 라인만 건너뛰고 계수).
 * - 신규 DB 테이블을 만들지 않는다. 주문·체결 권한 없음(executionAuthority=NONE).
 */
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { LaneId } from './config';
import { resolveStateDir } from './adapter';
import type { CandidateCard, TransitionRecord } from './scan-service';

export const EVALUATION_VERSION = 'bh-eval-v1';
export const LEDGER_VERSION = 'bh-ledger-v1';

export type SignalType = 'EARLY' | 'CONFIRM' | 'WATCH';
export type SignalDirection = 'LONG' | 'SHORT' | 'UNSPECIFIED';

export type DeliveryStatus =
  | 'PENDING'
  | 'DELIVERED'
  | 'FAILED'
  | 'NOT_CONFIGURED'
  | 'SKIPPED_DISABLED'
  | 'SKIPPED_DUPLICATE'
  | 'OUTCOME_UNCONFIRMED'
  | 'DRY_RUN';

export interface InvalidationRule {
  swing_low: number | null;
  atr: number | null;
  anchor_base: number;
  fail_pct: number;
  fail_atr_mult: number;
  swing_atr_mult: number;
  /** 이 가격 아래로 종가가 내려가면 무효화(엔진의 OR 규칙을 단일 임계가로 환산). */
  invalidation_price: number | null;
  description: string[];
}

export interface SignalRecord {
  signal_id: string;
  ledger_version: string;
  market: LaneId;
  symbol: string;
  name: string | null;
  signal_type: SignalType;
  direction: SignalDirection;
  direction_basis: string;
  emitted_at: number;
  emitted_at_kst: string;
  reference_price: number;
  reference_timeframe: string;
  reference_bar_time: number;
  reference_bar_close_time: number;
  score: { total: number; confidence: number; rank: number } | null;
  confirmed_evidence: Array<{ group: string; label: string; detail: string }>;
  unknown_evidence: Array<{ group: string; label: string; detail: string }>;
  /** 그룹별 3값 상태(T/F/U). 메시지에서 UNKNOWN 을 확인 근거처럼 쓰지 않기 위해 전체를 보존한다. */
  evidence_status: Array<{ group: string; label: string; status: string; detail: string; threshold: string }>;
  missing_evidence: Array<{ code: string; label: string; status: string; detail: string }>;
  invalidation_rule: InvalidationRule;
  invalidation_rule_summary: string[];
  telegram_delivery_status: DeliveryStatus;
  telegram_message_id: number | null;
  telegram_room: string | null;
  telegram_error: string | null;
  price_snapshots: Array<{ at: number; bar_time: number | null; price: number | null; source: string }>;
  outcome_status: 'PENDING' | 'IN_PROGRESS' | 'EVALUATED' | 'DATA_MISSING';
  evaluation_version: string;
  params_version: string;
  spec_version: string;
  created_at: number;
}

export interface DeliveryRecord {
  delivery_id: string;
  dedupe_key: string;
  signal_id: string | null;
  market: LaneId;
  room: string;
  kind: 'SIGNAL' | 'INVALIDATED' | 'EXPIRED' | 'DAILY_REPORT';
  attempted_at: number;
  attempted_at_kst: string;
  status: DeliveryStatus;
  message_id: number | null;
  error_code: string | null;
  attempts: number;
  dry_run: boolean;
  report_date?: string;
}

export interface SignalEventRecord {
  event_id: string;
  signal_id: string | null;
  market: LaneId;
  symbol: string;
  kind: 'INVALIDATED' | 'EXPIRED';
  at: number;
  at_kst: string;
  bar_time: number | null;
  price: number | null;
  reason_codes: string[];
}

export type Horizon = '1D' | '3D' | '7D' | '14D' | '30D';

export type EvaluationStatus = 'EVALUATED' | 'NOT_DUE' | 'IN_PROGRESS' | 'DATA_MISSING' | 'DELISTED';

export interface PriceSnapshotPoint {
  horizon: Horizon;
  bar_time: number;
  close: number;
  high: number;
  low: number;
  return_pct: number;
}

export interface EvaluationRecord {
  evaluation_id: string; // `${signal_id}:${horizon}`
  signal_id: string;
  market: LaneId;
  symbol: string;
  signal_type: SignalType;
  timeframe: string;
  horizon: Horizon;
  horizon_days: number;
  horizon_bars: number;
  evaluated_at: number;
  evaluated_at_kst: string;
  status: EvaluationStatus;
  direction: SignalDirection;
  direction_judgable: boolean;
  direction_correct: boolean | null;
  return_pct: number | null;
  mfe: number | null;
  mae: number | null;
  invalidation_hit: boolean | null;
  invalidation_hit_bar: number | null;
  bars_available: number;
  target_hit: null;
  target_hit_note: string;
  price_snapshots: PriceSnapshotPoint[];
  evaluation_version: string;
}

export interface ReportRecord {
  report_id: string; // `${market}:${report_date}`
  market: LaneId;
  report_date: string;
  timezone: string;
  generated_at: number;
  generated_at_kst: string;
  status: DeliveryStatus;
  message_id: number | null;
  error_code: string | null;
  text_hash: string;
  dry_run: boolean;
}

export interface SchedulerRunRecord {
  run_id: string;
  mode: string;
  started_at: number;
  finished_at: number;
  status: 'OK' | 'PARTIAL' | 'FAILED' | 'SKIPPED_LOCKED';
  lanes: LaneId[];
  scanned_lanes: LaneId[];
  signals_created: number;
  deliveries_attempted: number;
  evaluations: number;
  reports_sent: number;
  errors: string[];
  dry_run?: boolean;
  started_at_kst?: string;
  note?: string | null;
}

export interface LedgerPaths {
  stateDir: string;
  signals: string;
  deliveries: string;
  events: string;
  evaluations: string;
  reports: string;
  schedulerRuns: string;
}

export function ledgerPaths(stateDir = resolveStateDir()): LedgerPaths {
  return {
    stateDir,
    signals: path.join(stateDir, 'signals.jsonl'),
    deliveries: path.join(stateDir, 'deliveries.jsonl'),
    events: path.join(stateDir, 'signal-events.jsonl'),
    evaluations: path.join(stateDir, 'evaluations.jsonl'),
    reports: path.join(stateDir, 'reports.jsonl'),
    schedulerRuns: path.join(stateDir, 'scheduler-runs.jsonl'),
  };
}

export async function appendJsonl(filePath: string, records: unknown[]): Promise<void> {
  if (records.length === 0) return;
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const text = records.map((r) => JSON.stringify(r)).join('\n') + '\n';
  await fsp.appendFile(filePath, text, 'utf8');
}

export interface JsonlReadResult<T> {
  records: T[];
  corruptLines: number;
  found: boolean;
}

/** 손상 라인은 건너뛰고 계수만 남긴다(파일 없음과 손상 구분). */
export async function readJsonl<T>(filePath: string): Promise<JsonlReadResult<T>> {
  let raw: string;
  try {
    raw = await fsp.readFile(filePath, 'utf8');
  } catch {
    return { records: [], corruptLines: 0, found: false };
  }
  const records: T[] = [];
  let corruptLines = 0;
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      records.push(JSON.parse(trimmed) as T);
    } catch {
      corruptLines++;
    }
  }
  return { records, corruptLines, found: true };
}

export function kstIsoOf(epochMs: number): string {
  const d = new Date(epochMs + 9 * 3600 * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}+09:00`;
}

export function signalIdFor(market: LaneId, symbol: string, barTime: number, signalType: SignalType): string {
  return `${market}:${symbol}:${barTime}:${signalType}`;
}

export function directionForLane(lane: LaneId): { direction: SignalDirection; basis: string } {
  if (lane === 'FUTURES') {
    // OI·CVD·펀딩·Taker Flow 미연결 → 방향 판정 근거 없음. 임의로 LONG/SHORT 를 만들지 않는다.
    return {
      direction: 'UNSPECIFIED',
      basis: 'OI/CVD/펀딩/Taker Flow 미연결로 LONG/SHORT 판정 근거 없음(방향 미확정)',
    };
  }
  return {
    direction: 'LONG',
    basis: '상승 초기 구조 후보 탐지기(하방 구조 붕괴 아님을 전제로 한 상방 후보)',
  };
}

export function buildInvalidationRule(card: CandidateCard, failPct: number, failAtrMult: number): InvalidationRule {
  const swingLow = card.price.swing_low;
  const atr = card.price.atr;
  const base = card.price.close;
  const levels: number[] = [];
  if (swingLow !== null && atr !== null) levels.push(swingLow - 0.5 * atr);
  levels.push(base * (1 - failPct));
  if (atr !== null) levels.push(base - failAtrMult * atr);
  const invalidationPrice = levels.length ? Math.max(...levels) : null;
  return {
    swing_low: swingLow,
    atr,
    anchor_base: base,
    fail_pct: failPct,
    fail_atr_mult: failAtrMult,
    swing_atr_mult: 0.5,
    invalidation_price: invalidationPrice === null ? null : Math.round(invalidationPrice * 1e8) / 1e8,
    description: [
      `종가 < 구조저점(${swingLow ?? 'UNKNOWN'}) - 0.5×ATR(${atr ?? 'UNKNOWN'})`,
      `종가 < 기준가(${base}) × (1 - ${failPct})`,
      `종가 < 기준가(${base}) - ${failAtrMult}×ATR(${atr ?? 'UNKNOWN'})`,
    ],
  };
}

export function buildSignalRecord(card: CandidateCard, opts: {
  failPct: number;
  failAtrMult: number;
  paramsVersion: string;
  specVersion: string;
  now: number;
}): SignalRecord {
  const signalType = card.state as SignalType;
  const dir = directionForLane(card.market);
  const rule = buildInvalidationRule(card, opts.failPct, opts.failAtrMult);
  const barClose = card.asof_bar_close_kst ? Date.parse(card.asof_bar_close_kst) : card.detected_at_kst ? Date.parse(card.detected_at_kst) : opts.now;
  const barTime = barTimeFromCard(card, barClose);
  return {
    signal_id: signalIdFor(card.market, card.symbol, barTime, signalType),
    ledger_version: LEDGER_VERSION,
    market: card.market,
    symbol: card.symbol,
    name: card.name,
    signal_type: signalType,
    direction: dir.direction,
    direction_basis: dir.basis,
    emitted_at: opts.now,
    emitted_at_kst: kstIsoOf(opts.now),
    reference_price: card.price.close,
    reference_timeframe: card.timeframe,
    reference_bar_time: barTime,
    reference_bar_close_time: barClose,
    score: { total: card.score.total, confidence: card.score.confidence, rank: card.score.rank },
    confirmed_evidence: card.evidence
      .filter((e) => e.status === 'T')
      .map((e) => ({ group: e.group, label: e.label, detail: e.detail })),
    unknown_evidence: card.evidence
      .filter((e) => e.status === 'U')
      .map((e) => ({ group: e.group, label: e.label, detail: e.detail })),
    evidence_status: card.evidence.map((e) => ({
      group: e.group,
      label: e.label,
      status: e.status,
      detail: e.detail,
      threshold: e.threshold,
    })),
    missing_evidence: card.missing_confirmations.map((m) => ({
      code: m.code,
      label: m.label,
      status: m.status,
      detail: m.detail,
    })),
    invalidation_rule: rule,
    invalidation_rule_summary: card.invalidation_condition_summary,
    telegram_delivery_status: 'PENDING',
    telegram_message_id: null,
    telegram_room: null,
    telegram_error: null,
    price_snapshots: [],
    outcome_status: 'PENDING',
    evaluation_version: EVALUATION_VERSION,
    params_version: opts.paramsVersion,
    spec_version: opts.specVersion,
    created_at: opts.now,
  };
}

const TF_MS_MAP: Record<string, number> = { '1D': 86400000, '60m': 3600000, '4H': 14400000 };

export function barTimeFromCard(card: CandidateCard, barCloseMs: number): number {
  const tf = TF_MS_MAP[card.timeframe] ?? 86400000;
  const close = Number.isFinite(barCloseMs) ? barCloseMs : Date.now();
  return close - tf;
}

/** 같은 signal_id 는 최초 기록 1건만 유효(재기록 무시). */
export async function appendSignalsOnce(stateDir: string, records: SignalRecord[]): Promise<SignalRecord[]> {
  const paths = ledgerPaths(stateDir);
  const existing = await readJsonl<SignalRecord>(paths.signals);
  const seen = new Set(existing.records.map((r) => r.signal_id));
  const fresh: SignalRecord[] = [];
  for (const record of records) {
    if (seen.has(record.signal_id)) continue;
    seen.add(record.signal_id);
    fresh.push(record);
  }
  await appendJsonl(paths.signals, fresh);
  return fresh;
}

/** 최신 평가만 남긴다(evaluation_id 별 evaluated_at 최대). */
export function latestEvaluations(records: EvaluationRecord[]): Map<string, EvaluationRecord> {
  const map = new Map<string, EvaluationRecord>();
  for (const record of records) {
    const prev = map.get(record.evaluation_id);
    if (!prev || record.evaluated_at >= prev.evaluated_at) map.set(record.evaluation_id, record);
  }
  return map;
}

/** 신호별 최신 상태(텔레그램 발송 결과) — deliveries 에서 계산. */
export function deliveryStatusBySignal(deliveries: DeliveryRecord[]): Map<string, DeliveryRecord> {
  const map = new Map<string, DeliveryRecord>();
  for (const d of deliveries) {
    if (!d.signal_id || d.kind !== 'SIGNAL') continue;
    const prev = map.get(d.signal_id);
    if (!prev || d.attempted_at >= prev.attempted_at) map.set(d.signal_id, d);
  }
  return map;
}

export function eventKeyForTransition(t: TransitionRecord): string {
  return `${t.lane}:${t.symbol}:${t.bar_time ?? 0}:${t.to}`;
}

/** 전이 → 신호 후보(EARLY/CONFIRM/WATCH) 필터 */
export function isSignalTransition(t: TransitionRecord, watchEnabled: boolean): boolean {
  if (t.to === 'EARLY' || t.to === 'CONFIRM') return true;
  if (t.to === 'WATCH' && watchEnabled) return true;
  return false;
}

export function isExitTransition(t: TransitionRecord): boolean {
  return t.to === 'INVALIDATED' || t.to === 'EXPIRED';
}
