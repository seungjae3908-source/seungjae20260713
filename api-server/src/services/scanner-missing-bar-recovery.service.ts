import { createHash } from 'node:crypto';
import { barDurationMs } from './scanner-natural-signal.service';
import {
  collectScannerPostBars,
  continuityCandidatesOf,
  countBarGaps,
  ratioDiagnosticsOf,
  isValidCandle,
  turnoverUnitOf,
  volumeStateOf,
  volumeUnitOf,
  type TurnoverUnit,
  type VolumeUnit,
  type VolumeValueState,
  type PostBarProvenance,
  type PostBarsBatchResult,
  type PostBarsFetcher,
  type RawSourceBar,
} from './scanner-post-bars.service';
import { runScannerOutcomeBatch } from './scanner-signal-outcome-batch.service';
import { granularityIsolationFromProvenance } from './signal-granularity-isolation.service';
import type { PersistentSignalEvent, SignalPerformanceRepository } from './signal-performance-persistence.service';
import { expectedSlotStarts, type ExchangeCalendarId } from './market-trading-calendar';
import type { SignalOutcomeBar } from './signal-performance-learning.service';
import {
  rawBarsFromRecord,
  recoveryReportFromRecord,
  type RecoveryLedgerRecord,
} from './scanner-recovery-ledger.service';

/** 복구 원장 저장소의 최소 인터페이스(테스트/오프라인에서 교체 가능). */
export type RecoveryLedgerPort = Readonly<{
  get(idempotencyKey: string): RecoveryLedgerRecord | null;
  append(input: { report: BarRecoveryReport; bars: readonly RawSourceBar[]; barMs: number; source?: string | null }): { inserted: boolean; record: RecoveryLedgerRecord };
}>;

/**
 * P3-SIGNAL-EVAL-MISSING-BAR-RECOVERY — 달력이 지목한 MISSING 봉의 읽기 전용 재조회.
 *
 * 원칙
 *  1. 달력·세션 근거로 **MISSING으로 판정된 구간만** 재조회한다(SESSION_BREAK/UNKNOWN은 재조회하지 않는다).
 *  2. 재조회 결과에서도 합성·보간은 없다. 원천이 준 봉만 쓰고, 원본 timestamp와 정규화 timestamp를 함께 남긴다.
 *  3. 조회 실패(타임아웃·HTTP 오류·원천 미제공)는 **실제 결측과 분리**한다. 실패 구간은 '판정 보류'다.
 *  4. 부분 복구를 정확히 센다: 복구 수 / 잔여 결측 수 / 조회 실패로 미판정 수.
 *  5. 재조회는 멱등하다: 같은 이벤트·같은 슬롯 집합이면 결정론적 키가 같고, 원장/Outcome에 중복 삽입되지 않는다.
 */

export type RecoveryAttempt = Readonly<{ label: string; fromMs: number; toMs: number; limit: number }>;

export type RecoveryAttemptResult = Readonly<{
  label: string;
  fromIso: string;
  toIso: string;
  limit: number;
  fetchFailed: boolean;
  fetchError: string | null;
  /** 23차: 조회 실패 원인 분류(레이트리밋·점검/장애·타임아웃·네트워크·기타). 실제 결측과 구분한다. */
  fetchFailureKind?: RecoverySourceFailureKind | null;
  returned: number;
  accepted: number;
}>;

/** 조회 실패의 원인 분류 — '결측'이 아니라 '판정 보류' 사유다. */
export type RecoverySourceFailureKind = 'RATE_LIMITED' | 'SOURCE_MAINTENANCE' | 'TIMEOUT' | 'NETWORK' | 'HTTP_ERROR' | 'UNKNOWN';

export function classifySourceFailure(message: string | null | undefined): RecoverySourceFailureKind {
  const text = String(message ?? '');
  if (/429|rate.?limit|too many requests/iu.test(text)) return 'RATE_LIMITED';
  if (/maintenance|503|502|service unavailable|under maintenance|점검/iu.test(text)) return 'SOURCE_MAINTENANCE';
  if (/timeout|timed out|ETIMEDOUT|deadline/iu.test(text)) return 'TIMEOUT';
  if (/ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|network|fetch failed/iu.test(text)) return 'NETWORK';
  if (/\b(4\d\d|5\d\d)\b/u.test(text)) return 'HTTP_ERROR';
  return 'UNKNOWN';
}

/** 23차: 3단계 판정 요약 — 후보(GAP_DETECTED) → 원천 확인(SOURCE_VERIFIED) → 확정/미확인. */
export type RecoveryStageSummary = Readonly<{
  detected: number;
  sourceVerified: number;
  missingConfirmed: number;
  /** 24차: 원천이 '명시적 0 거래' 봉으로 보고한 슬롯(결측 아님, 봉은 존재). */
  noTrade: number;
  unverified: number;
  sourceUnavailable: number;
  evidenceKind: RecoveryEvidenceKind;
}>;

/** 24차: 복구 단계에서 관측한 거래량 증거(합성·보간 없음). */
export type RecoveryVolumeEvidence = Readonly<{
  recoveredWithVolume: number;
  recoveredZeroVolume: number;
  recoveredNullVolume: number;
  recoveredMissingField: number;
  turnoverProvidedRecovered: number;
  /** 연속성 후보 슬롯 중 양옆 봉 volume이 명시적 0 → 무거래 가능성(확정 아님)으로 남은 수. */
  neighborZeroVolumeCandidates: number;
  volumeUnit: VolumeUnit;
  turnoverUnit: TurnoverUnit | null;
}>;

export type RecoveryEvidenceKind = 'CALENDAR' | 'CONTINUITY';

export type RecoveredBar = Readonly<{
  slotIso: string;
  /** 원천 응답의 원본 timestamp(가공 전). */
  sourceTimestamp: string | number | null;
  /** 정규화(UTC ISO) timestamp. */
  normalizedIso: string;
  open: number;
  high: number;
  low: number;
  close: number;
  /** 24차: 원천 volume 원본 값(undefined=미제공, null=무효/null, 0=명시적 0). */
  volume?: number | null;
  /** 24차: 원천 turnover 원본 값(미제공이면 undefined). */
  turnover?: number | null;
  /** 24차: 거래량 값 상태. */
  volumeState?: VolumeValueState;
}>;

export type BarRecoveryReport = Readonly<{
  signalId: string;
  symbol: string;
  market: string;
  granularity: string;
  calendarId: ExchangeCalendarId | null;
  evaluatedAtIso: string;
  missingSlotsBefore: number;
  attempts: readonly RecoveryAttemptResult[];
  recovered: readonly RecoveredBar[];
  residualSlots: readonly string[];
  unresolvedByFetchFailure: readonly string[];
  /** 조회는 성공했지만 여전히 봉이 없는 슬롯(=확인된 결측). */
  residualCount: number;
  recoveredCount: number;
  /** 조회 실패로 판정을 보류한 슬롯 수. */
  unresolvedCount: number;
  idempotencyKey: string;
  /** 23차: 판정 근거(달력 증명 vs 봉 연속성). */
  evidenceKind?: RecoveryEvidenceKind;
  /** 23차: 3단계 판정 요약(detected = missingConfirmed + noTrade + unverified + sourceUnavailable). */
  stages?: RecoveryStageSummary;
  /** 24차: 거래량 증거 요약(0/null/미제공·turnover 단위). */
  volumeEvidence?: RecoveryVolumeEvidence;
}>;

function finite(value: unknown): number | null {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function timeOf(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    if (/^\d+$/u.test(value)) return Number(value);
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** MISSING 갭에서 '있어야 했던' 봉 슬롯(UTC ms) 목록. SESSION_BREAK/UNVERIFIED는 제외한다. */
export function missingSlotsOf(provenance: PostBarProvenance): {
  slots: readonly number[];
  missingGaps: number;
  unverifiedGaps: number;
  evidenceKind: RecoveryEvidenceKind | null;
  continuityGaps: number;
  phaseMismatchGaps: number;
  preListingBoundary: boolean;
} {
  const empty = {
    slots: Object.freeze([]) as readonly number[], missingGaps: 0, unverifiedGaps: 0,
    evidenceKind: null as RecoveryEvidenceKind | null, continuityGaps: 0, phaseMismatchGaps: 0, preListingBoundary: false,
  };
  if (provenance.bars.length < 2) return empty;
  let barMs: number;
  try {
    barMs = barDurationMs(provenance.granularity);
  } catch {
    return empty;
  }
  // 23차 — 달력이 없는 24시간 시장: 봉 연속성만으로 '후보'를 만든다(GAP_DETECTED, 결측 확정 아님).
  if (!provenance.calendarId) {
    if (provenance.sessionModel !== 'ALWAYS_OPEN') return empty;
    const scan = continuityCandidatesOf(provenance.bars, barMs, { requestedFromIso: provenance.requestedFromIso });
    return {
      slots: Object.freeze(scan.candidates.map((row) => row.slotMs).sort((left, right) => left - right)),
      missingGaps: 0,
      unverifiedGaps: scan.gaps,
      evidenceKind: 'CONTINUITY',
      continuityGaps: scan.gaps,
      phaseMismatchGaps: scan.phaseMismatchGaps,
      preListingBoundary: scan.preListingBoundary,
    };
  }
  const gaps = countBarGaps(provenance.bars, barMs, provenance.calendarId, 1_000);
  const slots: number[] = [];
  for (const gap of gaps.samples) {
    if (gap.classification !== 'MISSING') continue;
    for (const slot of expectedSlotStarts(provenance.calendarId, Date.parse(gap.fromIso), Date.parse(gap.toIso), barMs)) slots.push(slot);
  }
  // 샘플 상한(1,000)에 걸리지 않았더라도 카운트는 정직하게 원본 집계를 쓴다.
  return {
    slots: Object.freeze([...new Set(slots)].sort((left, right) => left - right)),
    missingGaps: gaps.missingGaps,
    unverifiedGaps: gaps.unverifiedGaps,
    evidenceKind: 'CALENDAR',
    continuityGaps: 0,
    phaseMismatchGaps: gaps.phaseMismatchGaps,
    preListingBoundary: provenance.preListingBoundary ?? false,
  };
}

/** 기본 재조회 계획: 첫 누락 슬롯 이전 1봉 ~ 마지막 누락 슬롯 이후 2봉, 봉 수+2개 상한. */
export function defaultRecoveryAttempts(slots: readonly number[], barMs: number): readonly RecoveryAttempt[] {
  if (slots.length === 0) return Object.freeze([]);
  const first = slots[0]!;
  const last = slots.at(-1)!;
  return Object.freeze([Object.freeze({
    label: 'primary',
    fromMs: first - barMs,
    toMs: last + barMs * 2,
    limit: Math.min(200, slots.length + 2),
  })]);
}

export type RecoverMissingBarsInput = Readonly<{
  provenance: PostBarProvenance;
  fetchCandles: PostBarsFetcher;
  evaluatedAtIso: string;
  attempts?: readonly RecoveryAttempt[];
  observedAtIso?: string;
  /** 복구 원장(영속). 이미 검증된 복구는 재조회 없이 재사용한다. */
  ledger?: RecoveryLedgerPort | null;
}>;

export type RecoveryLedgerStatus = Readonly<{ recorded: boolean; reused: boolean; error: string | null }>;

/**
 * MISSING 슬롯에 대해 공개 원천을 재조회한다. 반환된 봉만 채택하며(보간 없음),
 * 조회 실패 구간은 '잔여 결측'이 아니라 '판정 보류'로 분리한다.
 */
export async function recoverMissingBars(input: RecoverMissingBarsInput): Promise<{ report: BarRecoveryReport; recoveredBars: readonly RawSourceBar[]; ledger: RecoveryLedgerStatus }> {
  const { provenance } = input;
  const evaluatedMs = Date.parse(input.evaluatedAtIso);
  if (!Number.isFinite(evaluatedMs)) throw new Error('SCANNER_RECOVERY_EVALUATED_AT_INVALID');
  let barMs: number;
  try {
    barMs = barDurationMs(provenance.granularity);
  } catch {
    throw new Error('SCANNER_RECOVERY_GRANULARITY_UNSUPPORTED');
  }
  const floorMs = Date.parse(provenance.requestedFromIso ?? '') || Date.parse(provenance.bars[0]?.timestamp ?? '') || 0;

  const slotInfo = missingSlotsOf(provenance);
  const { slots } = slotInfo;
  const evidenceKind = slotInfo.evidenceKind;
  const slotSet = new Set(slots);
  // 22차 달력 키는 바이트 그대로 유지하고, 연속성 후보는 근거 종류를 키에 포함해 충돌을 막는다.
  const keyParts = [provenance.signalId, provenance.calendarId ?? 'none', slots.join(',')];
  if (evidenceKind === 'CONTINUITY') keyParts.push('continuity');
  const plannedKey = `recover-${sha256(keyParts.join('|')).slice(0, 32)}`;

  // 이미 검증된 복구가 원장에 있으면 재조회하지 않는다(재시작 후에도 동일 결과).
  if (input.ledger && slots.length > 0) {
    const stored = input.ledger.get(plannedKey);
    if (stored && stored.dataIntegrity === 'VERIFIED') {
      return {
        report: recoveryReportFromRecord(stored),
        recoveredBars: rawBarsFromRecord(stored),
        ledger: { recorded: false, reused: true, error: null },
      };
    }
  }
  const recovered = new Map<number, { bar: RecoveredBar; raw: RawSourceBar }>();
  /** 24차: 원천이 명시적 0 거래로 보고한 슬롯(결측 아님). */
  const noTradeSlots = new Set<number>();
  const failedSlots = new Set<number>();
  const attempts: RecoveryAttemptResult[] = [];

  const plan = input.attempts ?? defaultRecoveryAttempts(slots, barMs);
  for (const attempt of slots.length === 0 ? [] : plan) {
    const remaining = slots.filter((slot) => !recovered.has(slot) && !failedSlots.has(slot));
    if (remaining.length === 0) break;
    let raw: readonly RawSourceBar[];
    try {
      raw = await input.fetchCandles({
        symbol: provenance.symbol,
        market: provenance.market,
        granularity: provenance.granularity,
        limit: Math.max(1, Math.min(200, attempt.limit)),
        fromMs: attempt.fromMs,
        toMs: attempt.toMs,
      });
    } catch (error) {
      for (const slot of remaining) failedSlots.add(slot);
      const fetchError = error instanceof Error ? error.message : 'SCANNER_RECOVERY_FETCH_FAILED';
      attempts.push(Object.freeze({
        label: attempt.label,
        fromIso: new Date(attempt.fromMs).toISOString(),
        toIso: new Date(attempt.toMs).toISOString(),
        limit: attempt.limit,
        fetchFailed: true,
        fetchError,
        fetchFailureKind: classifySourceFailure(fetchError),
        returned: 0,
        accepted: 0,
      }));
      continue;
    }
    let accepted = 0;
    for (const bar of raw) {
      const ms = timeOf(bar.timestamp);
      // 원천 오염·무효 OHLC는 채택하지 않는다(합성·보간 금지).
      if (ms == null || !isValidCandle(bar)) continue;
      // look-ahead 차단: 확정봉 이전(같은 봉 포함)과 평가 시각 이후(형성 중) 봉은 사후 증거가 아니다.
      if (ms <= floorMs) continue;
      if (ms + barMs > evaluatedMs) continue;
      accepted += 1;
      if (!slotSet.has(ms) || recovered.has(ms)) continue;
      const volumeState = volumeStateOf(bar);
      // 원천이 '명시적 0' 거래 봉을 준 경우: 봉은 존재하고 결측이 아니지만 무거래로 보고된 것이다.
      // (volume 미제공/null은 0으로 바꾸지 않으며 NO_TRADE로도 확정하지 않는다.)
      if (volumeState === 'ZERO') noTradeSlots.add(ms);
      recovered.set(ms, {
        bar: Object.freeze({
          slotIso: new Date(ms).toISOString(),
          sourceTimestamp: bar.sourceTimestamp ?? null,
          normalizedIso: new Date(ms).toISOString(),
          open: bar.open, high: bar.high, low: bar.low, close: bar.close,
          volume: bar.volume,
          turnover: bar.turnover,
          volumeState,
        }),
        raw: bar,
      });
    }
    attempts.push(Object.freeze({
      label: attempt.label,
      fromIso: new Date(attempt.fromMs).toISOString(),
      toIso: new Date(attempt.toMs).toISOString(),
      limit: attempt.limit,
      fetchFailed: false,
      fetchError: null,
      returned: raw.length,
      accepted,
    }));
  }

  const residualSlots = slots.filter((slot) => !recovered.has(slot) && !failedSlots.has(slot));
  const unresolved = slots.filter((slot) => failedSlots.has(slot) && !recovered.has(slot));
  const idempotencyKey = plannedKey;

  // 23·24차 — 3단계 판정 요약.
  //   detected(후보) = missingConfirmed(봉 확인·복구) + noTrade(원천이 0 거래로 보고) + unverified(원천에도 없음) + sourceUnavailable(조회 실패)
  //   recoveredCount(항등식용) = missingConfirmed + noTrade (봉을 실제로 얻은 슬롯)
  const recoveredBarsAll = [...recovered.values()];
  const noTradeCount = recoveredBarsAll.filter((row) => row.bar.volumeState === 'ZERO').length;
  const stages: RecoveryStageSummary = Object.freeze({
    detected: slots.length,
    sourceVerified: slots.length - unresolved.length,
    missingConfirmed: recovered.size - noTradeCount,
    noTrade: noTradeCount,
    unverified: residualSlots.length,
    sourceUnavailable: unresolved.length,
    evidenceKind: evidenceKind ?? 'CALENDAR',
  });
  const volumeEvidence: RecoveryVolumeEvidence = Object.freeze({
    recoveredWithVolume: recoveredBarsAll.filter((row) => row.bar.volumeState === 'POSITIVE').length,
    recoveredZeroVolume: noTradeCount,
    recoveredNullVolume: recoveredBarsAll.filter((row) => row.bar.volumeState === 'NULL').length,
    recoveredMissingField: recoveredBarsAll.filter((row) => row.bar.volumeState === 'MISSING').length,
    turnoverProvidedRecovered: recoveredBarsAll.filter((row) => row.bar.turnover !== undefined && row.bar.turnover !== null).length,
    neighborZeroVolumeCandidates: provenance.volumeEvidence?.neighborZeroVolumeCandidates ?? 0,
    volumeUnit: volumeUnitOf(provenance.market),
    turnoverUnit: turnoverUnitOf(provenance.market),
  });

  const report: BarRecoveryReport = Object.freeze({
    signalId: provenance.signalId,
    symbol: provenance.symbol,
    market: provenance.market,
    granularity: provenance.granularity,
    calendarId: provenance.calendarId,
    evaluatedAtIso: input.evaluatedAtIso,
    missingSlotsBefore: slots.length,
    attempts: Object.freeze(attempts),
    recovered: Object.freeze([...recovered.values()].map((row) => row.bar).sort((left, right) => Date.parse(left.slotIso) - Date.parse(right.slotIso))),
    residualSlots: Object.freeze(residualSlots.map((slot) => new Date(slot).toISOString())),
    unresolvedByFetchFailure: Object.freeze(unresolved.map((slot) => new Date(slot).toISOString())),
    residualCount: residualSlots.length,
    recoveredCount: recovered.size,
    unresolvedCount: unresolved.length,
    idempotencyKey,
    evidenceKind: evidenceKind ?? 'CALENDAR',
    stages,
    volumeEvidence,
  });
  // 평가에 쓸 봉은 원천이 준 실제 OHLC 그대로다(0으로 채우거나 보간하지 않는다).
  const recoveredBars: RawSourceBar[] = [...recovered.values()]
    .sort((left, right) => Date.parse(left.bar.slotIso) - Date.parse(right.bar.slotIso))
    .map((row) => row.raw);

  // 원장 기록: 데이터 해시 대조에 실패하면 '성공'으로 저장하지 않고 사유를 남긴다.
  let ledger: RecoveryLedgerStatus = { recorded: false, reused: false, error: null };
  if (input.ledger && slots.length > 0) {
    try {
      const result = input.ledger.append({ report, bars: recoveredBars, barMs, source: provenance.source });
      ledger = { recorded: result.inserted, reused: !result.inserted, error: null };
    } catch (error) {
      ledger = { recorded: false, reused: false, error: error instanceof Error ? error.message : 'SCANNER_RECOVERY_LEDGER_WRITE_FAILED' };
    }
  }
  return { report, recoveredBars, ledger };
}

/** 복구 봉을 기존 봉과 병합한다(중복 시각은 기존 봉 유지, 정렬 보장). */
export function mergeRecoveredBars(
  existing: readonly SignalOutcomeBar[],
  recovered: readonly RawSourceBar[],
  barMs: number,
  floorMs: number,
  evaluatedMs: number,
): readonly SignalOutcomeBar[] {
  const byTime = new Map<number, SignalOutcomeBar>();
  for (const bar of existing) {
    const ms = timeOf(bar.timestamp);
    if (ms != null) byTime.set(ms, bar);
  }
  for (const bar of recovered) {
    const ms = timeOf(bar.timestamp);
    if (ms == null || !isValidCandle(bar)) continue;
    if (ms <= floorMs || ms + barMs > evaluatedMs) continue;
    if (byTime.has(ms)) continue;
    byTime.set(ms, { timestamp: new Date(ms).toISOString(), high: bar.high, low: bar.low, close: bar.close });
  }
  return Object.freeze([...byTime.entries()].sort((left, right) => left[0] - right[0]).map(([, bar]) => bar));
}

export type RecoveryTotals = Readonly<{
  signalsWithMissingGaps: number;
  signalsRecovered: number;
  missingSlotsBefore: number;
  recoveredBars: number;
  residualMissingSlots: number;
  unresolvedByFetchFailure: number;
}>;

/**
 * 사후 봉 조회 + MISSING 재조회 + 배치를 한 번에 수행한다.
 * 재조회로 봉이 보강되면 평가에 쓰이는 봉 집합만 넓어지고, 원장/Outcome 계약(멱등·보존)은 16차 배치 그대로다.
 */
export async function runScannerOutcomeBatchWithRecovery(input: {
  repository: SignalPerformanceRepository;
  ownerId: string;
  events: readonly PersistentSignalEvent[];
  evaluatedAtIso: string;
  fetchCandles: PostBarsFetcher;
  resolutionSource?: string;
  source?: string;
  maxEvents?: number;
  maxBarsPerEvent?: number;
  maxLookbackMs?: number;
  concurrency?: number;
  deadlineMs?: number;
  itemTimeoutMs?: number;
  signal?: AbortSignal;
  now?: () => number;
  /** 재조회 대상 신호 수 상한(부하 제한). */
  maxRecoverySignals?: number;
  attempts?: (provenance: PostBarProvenance, slots: readonly number[]) => readonly RecoveryAttempt[];
  /** 복구 원장(영속). 있으면 이미 검증된 복구를 재조회 없이 재사용한다. */
  ledger?: RecoveryLedgerPort | null;
}): Promise<PostBarsBatchResult & { recovery: readonly BarRecoveryReport[]; recoveryTotals: RecoveryTotals; ledgerTotals: { recorded: number; reused: number; failed: number } }> {
  const collected = await collectScannerPostBars({
    events: input.events,
    fetchCandles: input.fetchCandles,
    evaluatedAtIso: input.evaluatedAtIso,
    source: input.source,
    maxEvents: input.maxEvents,
    maxBarsPerEvent: input.maxBarsPerEvent,
    maxLookbackMs: input.maxLookbackMs,
    concurrency: input.concurrency,
    deadlineMs: input.deadlineMs,
    itemTimeoutMs: input.itemTimeoutMs,
    signal: input.signal,
    now: input.now,
  });

  const barsBySignalId = new Map(collected.barsBySignalId);
  const recovery: BarRecoveryReport[] = [];
  let signalsWithMissingGaps = 0;
  let signalsRecovered = 0;
  let missingSlotsBefore = 0;
  let recoveredBars = 0;
  let residualMissingSlots = 0;
  let unresolvedByFetchFailure = 0;
  let ledgerRecorded = 0;
  let ledgerReused = 0;
  let ledgerFailed = 0;
  const maxSignals = Math.max(0, input.maxRecoverySignals ?? 10);
  let handled = 0;

  for (const provenance of collected.provenance) {
    if (provenance.fetchFailed) continue;
    const slotInfo = missingSlotsOf(provenance);
    const isCalendarMissing = Boolean(provenance.calendarId) && provenance.missingGaps > 0;
    // 23차: 달력 증명이 없는 24시간 시장은 '연속성 후보'만 재조회한다(후보 ≠ 결측 확정).
    const isContinuityCandidate = slotInfo.evidenceKind === 'CONTINUITY' && slotInfo.continuityGaps > 0;
    if (!isCalendarMissing && !isContinuityCandidate) continue;
    const { slots } = slotInfo;
    if (slots.length === 0) continue;
    signalsWithMissingGaps += 1;
    // 재사용 판단은 maxSignals 예산과 무관하게 원장 조회로만 한다(재조회 없음).
    if (handled >= maxSignals) continue;
    handled += 1;
    const result = await recoverMissingBars({
      provenance,
      fetchCandles: input.fetchCandles,
      evaluatedAtIso: input.evaluatedAtIso,
      attempts: input.attempts?.(provenance, slots),
      ledger: input.ledger ?? null,
    });
    if (result.ledger.recorded) ledgerRecorded += 1;
    if (result.ledger.reused) ledgerReused += 1;
    if (result.ledger.error) ledgerFailed += 1;
    recovery.push(result.report);
    missingSlotsBefore += result.report.missingSlotsBefore;
    recoveredBars += result.report.recoveredCount;
    residualMissingSlots += result.report.residualCount;
    unresolvedByFetchFailure += result.report.unresolvedCount;
    if (result.report.recoveredCount > 0) {
      signalsRecovered += 1;
      const barMs = barDurationMs(provenance.granularity);
      const floorMs = Date.parse(provenance.requestedFromIso ?? provenance.bars[0]?.timestamp ?? '') || 0;
      barsBySignalId.set(provenance.signalId, mergeRecoveredBars(
        provenance.bars, result.recoveredBars, barMs, floorMs, Date.parse(input.evaluatedAtIso),
      ));
    }
  }

  const report = await runScannerOutcomeBatch({
    repository: input.repository,
    ownerId: input.ownerId,
    events: input.events,
    barsFor: (event) => barsBySignalId.get(event.signalId) ?? [],
    evaluatedAtIso: input.evaluatedAtIso,
    resolutionSource: input.resolutionSource,
  });

  return Object.freeze({
    ...collected,
    report,
    ratioDiagnostics: ratioDiagnosticsOf(collected.provenance),
    // 29차 — granularity별 분리 집계(5m/15m/1h 표본을 한 덩어리로 합치지 않는다).
    granularityIsolation: granularityIsolationFromProvenance(collected.provenance),
    recovery: Object.freeze(recovery),
    recoveryTotals: Object.freeze({
      signalsWithMissingGaps,
      signalsRecovered,
      missingSlotsBefore,
      recoveredBars,
      residualMissingSlots,
      unresolvedByFetchFailure,
    }),
    ledgerTotals: Object.freeze({ recorded: ledgerRecorded, reused: ledgerReused, failed: ledgerFailed }),
  });
}
