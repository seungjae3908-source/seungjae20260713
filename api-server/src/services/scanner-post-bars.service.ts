import { createHash } from 'node:crypto';
import type { SignalOutcomeBar, SignalPerformanceMarket } from './signal-performance-learning.service';
import { directionPolicyOf } from './signal-performance-persistence.service';
import { barDurationMs } from './scanner-natural-signal.service';
import {
  calendarSpecOf,
  classifyWithCalendar,
  expectedMissingBars,
  expectedSlotStarts,
  resolveExchangeCalendar,
  tradingMinutesBetween,
  type CalendarConfidence,
  type ExchangeCalendarId,
} from './market-trading-calendar';
import { runBoundedWorkPool } from '../lib/bounded-work-pool';
import {
  runScannerOutcomeBatch,
  type ScannerOutcomeBatchReport,
} from './scanner-signal-outcome-batch.service';
import {
  type PersistentSignalEvent,
  type SignalPerformanceRepository,
} from './signal-performance-persistence.service';

/**
 * P3-SIGNAL-EVAL-POST-BARS-SOURCE — 공개 캔들 원천 → 사후 Outcome 배치.
 *
 * 원칙
 *  1. 공개 OHLC만 쓴다. 합성·보간·체결 추정 캔들을 만들지 않는다.
 *  2. 신호 확정봉(featureCutoff = max(signalTimestamp, dataTimestamp)) **이후**이면서
 *     평가 시각까지 **완전히 마감된** 봉만 인정한다(형성 중 봉·미래 봉 차단).
 *  3. 중복·순서·유효성(high≥low, high≥open/close, low≤open/close, 양수)을 정규화하고
 *     버린 이유를 원천 추적(provenance)에 남긴다.
 *  4. 조회는 이벤트 수·봉 수·조회 기간·동시성·호출 간격으로 제한한다.
 *  5. 조회 실패나 봉 부재는 PENDING으로 남기고 확정·0으로 대체하지 않는다.
 */

export const POST_BARS_LIMITS = Object.freeze({
  maxEvents: 50,
  maxBarsPerEvent: 200,
  concurrency: 2,
  deadlineMs: 20_000,
  itemTimeoutMs: 15_000,
  minIntervalMs: 150,
  timeoutMs: 8_000,
  maxLookbackMs: 72 * 60 * 60 * 1_000,
});

export const BITGET_POST_BARS_SOURCE = 'bitget-public:history-candles?productType=USDT-FUTURES' as const;
export const UPBIT_POST_BARS_SOURCE = 'upbit-public:candles' as const;
export const YAHOO_POST_BARS_SOURCE = 'yahoo-public:chart' as const;

export type MarketSessionModel = 'ALWAYS_OPEN' | 'KR_REGULAR' | 'US_REGULAR';

/** 시장별 거래 시간 모델. 공휴일 달력은 이 모듈이 알지 못하므로 '장중 공백'은 미확인으로 남긴다. */
export function sessionModelOf(market: string): MarketSessionModel {
  if (market === 'KR_STOCK') return 'KR_REGULAR';
  if (market === 'US_STOCK') return 'US_REGULAR';
  return 'ALWAYS_OPEN';
}

export function postBarsSourceLabelOf(market: string): string {
  if (market === 'CRYPTO_FUTURES') return BITGET_POST_BARS_SOURCE;
  if (market === 'CRYPTO_SPOT') return UPBIT_POST_BARS_SOURCE;
  return YAHOO_POST_BARS_SOURCE;
}

const SESSION_SPEC: Record<Exclude<MarketSessionModel, 'ALWAYS_OPEN'>, { timeZone: string; openMinute: number; closeMinute: number }> = {
  // KRX 정규장 09:00–15:30 (KST). 장전/장후/주말/공휴일 공백은 '장외'다.
  KR_REGULAR: { timeZone: 'Asia/Seoul', openMinute: 9 * 60, closeMinute: 15 * 60 + 30 },
  // NYSE/Nasdaq 정규장 09:30–16:00 (America/New_York, DST 자동 반영).
  US_REGULAR: { timeZone: 'America/New_York', openMinute: 9 * 60 + 30, closeMinute: 16 * 60 },
};

function zonedClock(ms: number, timeZone: string): { weekday: string; minuteOfDay: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hour12: false, weekday: 'short', hour: '2-digit', minute: '2-digit',
  }).formatToParts(new Date(ms));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  const hour = Number(get('hour')) % 24;
  const minute = Number(get('minute'));
  return { weekday: get('weekday'), minuteOfDay: (Number.isFinite(hour) ? hour : 0) * 60 + (Number.isFinite(minute) ? minute : 0) };
}

export type MarketTimeBucket = 'SESSION' | 'OUTSIDE_SESSION' | 'UNKNOWN_CALENDAR';

/**
 * 해당 시각이 정규장 안인지 밖인지.
 *  - 20차: 거래 달력(휴장일·조기폐장)을 반영한다. US는 거래소 미상 시 NYSE 달력으로 판정(추정).
 *  - 달력 커버리지 밖 연도는 추측하지 않고 UNKNOWN_CALENDAR로 돌려준다.
 */
export function classifyMarketTime(ms: number, model: MarketSessionModel, calendarId?: ExchangeCalendarId): MarketTimeBucket {
  if (model === 'ALWAYS_OPEN') return 'SESSION';
  const resolved = calendarId ?? (model === 'KR_REGULAR' ? 'KRX' : 'NYSE');
  return classifyWithCalendar(resolved, ms);
}

/** 23차: 공백 판정 근거. 달력이 없는 24시간 시장은 봉 연속성(CONTINUITY)만 쓸 수 있다. */
export type GapEvidenceKind = 'CALENDAR' | 'CONTINUITY';
/** 23차: 3단계 판정. GAP_DETECTED → (원천 확인) → MISSING | UNVERIFIED_MISSING. */
export type GapStage = 'GAP_DETECTED' | 'SOURCE_VERIFIED' | 'MISSING' | 'UNVERIFIED_MISSING';

export type BarGap = Readonly<{
  fromIso: string;
  toIso: string;
  classification: 'SESSION_BREAK' | 'MISSING' | 'UNVERIFIED_MISSING';
  calendarId: ExchangeCalendarId | null;
  expectedBars: number;
  reason: string | null;
  /** 판정 근거(달력 vs 봉 연속성). */
  evidenceKind?: GapEvidenceKind;
  /** 3단계 판정 단계. GAP_DETECTED는 아직 '후보'이며 결측 확정이 아니다. */
  stage?: GapStage;
  /** 관측된 인접 봉 간격(ms). */
  observedDeltaMs?: number;
  /** 관측 간격이 봉 간격의 정수배가 아니면 위상 불일치 — 슬롯을 추측하지 않는다. */
  phaseMismatch?: boolean;
}>;

export type ContinuityCandidate = Readonly<{ slotMs: number; previousBarMs: number; nextBarMs: number }>;

export type ContinuityScan = Readonly<{
  /** GAP_DETECTED 슬롯(아직 결측 확정 아님 — 원천 재조회로만 확인한다). */
  candidates: readonly ContinuityCandidate[];
  /** 관측 간격이 봉 간격보다 큰 인접 쌍 수. */
  gaps: number;
  candidateSlots: number;
  phaseMismatchGaps: number;
  /** 첫 관측 봉이 요청 구간 시작보다 늦으면 true — 상장/데이터 시작 경계는 사후 확정 불가라 누락으로 세지 않는다. */
  preListingBoundary: boolean;
  firstBarIso: string | null;
  lastBarIso: string | null;
  maxObservedDeltaMs: number;
}>;

/**
 * 23차 — 24시간 시장의 봉 연속성 스캔.
 *
 * 규칙
 *  1. 관측된 두 봉 사이 간격이 봉 간격의 정수배일 때만 중간 슬롯을 **후보**로 열거한다(위상 불일치면 추측하지 않는다).
 *  2. 첫 관측 봉 이전 구간은 상장·데이터 시작 경계일 수 있으므로 후보를 만들지 않는다(누락 오판 방지).
 *  3. 후보는 데이터가 아니라 '시각 슬롯'이다. 봉 생성·보간은 여기서도 하지 않는다.
 */
export function continuityCandidatesOf(
  bars: readonly SignalOutcomeBar[],
  barMs: number,
  options: { requestedFromIso?: string | null; maxCandidates?: number } = {},
): ContinuityScan {
  const maxCandidates = Math.max(0, options.maxCandidates ?? 2_000);
  const candidates: ContinuityCandidate[] = [];
  let gaps = 0;
  let phaseMismatchGaps = 0;
  let maxObservedDeltaMs = 0;
  if (!Number.isFinite(barMs) || barMs <= 0) {
    return Object.freeze({
      candidates: Object.freeze([]), gaps: 0, candidateSlots: 0, phaseMismatchGaps: 0,
      preListingBoundary: false, firstBarIso: null, lastBarIso: null, maxObservedDeltaMs: 0,
    });
  }
  for (let index = 1; index < bars.length; index += 1) {
    const previousMs = Date.parse(bars[index - 1]!.timestamp);
    const currentMs = Date.parse(bars[index]!.timestamp);
    if (!Number.isFinite(previousMs) || !Number.isFinite(currentMs)) continue;
    const delta = currentMs - previousMs;
    if (delta <= 0) continue; // 역순/중복은 normalize 단계에서 이미 정렬·접기 되었다.
    maxObservedDeltaMs = Math.max(maxObservedDeltaMs, delta);
    if (delta <= barMs) continue;
    gaps += 1;
    // 봉 간격의 정수배가 아니면 granularity가 섞였거나 위상이 어긋난 것이다 → 슬롯 추측 금지.
    if (delta % barMs !== 0) { phaseMismatchGaps += 1; continue; }
    for (let step = 1; step < delta / barMs; step += 1) {
      if (candidates.length >= maxCandidates) break;
      candidates.push(Object.freeze({ slotMs: previousMs + step * barMs, previousBarMs: previousMs, nextBarMs: currentMs }));
    }
  }
  const firstMs = bars.length > 0 ? Date.parse(bars[0]!.timestamp) : NaN;
  const requestedFromMs = options.requestedFromIso ? Date.parse(options.requestedFromIso) : NaN;
  const preListingBoundary = Number.isFinite(firstMs) && Number.isFinite(requestedFromMs) && firstMs - requestedFromMs >= barMs;
  return Object.freeze({
    candidates: Object.freeze(candidates),
    gaps,
    candidateSlots: candidates.length,
    phaseMismatchGaps,
    preListingBoundary,
    firstBarIso: Number.isFinite(firstMs) ? new Date(firstMs).toISOString() : null,
    lastBarIso: bars.length > 0 ? bars.at(-1)!.timestamp : null,
    maxObservedDeltaMs,
  });
}

const CALENDAR_IDS: readonly ExchangeCalendarId[] = ['KRX', 'NYSE', 'NASDAQ'];

function calendarForSession(session: MarketSessionModel | ExchangeCalendarId): ExchangeCalendarId | null {
  if (CALENDAR_IDS.includes(session as ExchangeCalendarId)) return session as ExchangeCalendarId;
  if (session === 'KR_REGULAR') return 'KRX';
  if (session === 'US_REGULAR') return 'NYSE';
  return null;
}

/**
 * 인접 봉 사이의 공백을 3분류한다(20차 — 거래 달력 반영).
 *  - SESSION_BREAK: 공백 구간에 거래 시간이 없음(주말·휴장일·조기폐장 이후·야간)
 *  - MISSING: 공백 구간에 거래 시간이 있고 달력이 커버하는 연도 → 실제 봉 누락
 *  - UNVERIFIED_MISSING: 달력 커버리지 밖 연도이거나 24시간 시장 → 근거 부족으로 누락 단정 불가
 */
export function countBarGaps(
  bars: readonly SignalOutcomeBar[],
  barMs: number,
  session: MarketSessionModel | ExchangeCalendarId,
  maxSamples = 8,
): { sessionBreakGaps: number; missingGaps: number; unverifiedGaps: number; continuityGaps: number; phaseMismatchGaps: number; samples: readonly BarGap[] } {
  let sessionBreakGaps = 0;
  let missingGaps = 0;
  let unverifiedGaps = 0;
  const continuity = { gaps: 0, phaseMismatch: 0 };
  const calendarId = calendarForSession(session);
  const samples: BarGap[] = [];
  for (let index = 1; index < bars.length; index += 1) {
    const previousMs = Date.parse(bars[index - 1]!.timestamp);
    const currentMs = Date.parse(bars[index]!.timestamp);
    if (!Number.isFinite(previousMs) || !Number.isFinite(currentMs)) continue;
    if (currentMs - previousMs <= barMs) continue;
    const gapStart = previousMs + barMs;
    const observedDeltaMs = currentMs - previousMs;
    if (!calendarId) {
      // 24시간 시장: 달력이 없으므로 '연속성'만 근거가 된다. 단 이 단계는 GAP_DETECTED(후보)일 뿐
      // 결측 확정이 아니다 — 원천 재조회로 확인해야 한다(21·23차 계약).
      continuity.gaps += 1;
      const phaseMismatch = observedDeltaMs % barMs !== 0;
      if (phaseMismatch) continuity.phaseMismatch += 1;
      unverifiedGaps += 1;
      if (samples.length < maxSamples) {
        samples.push(Object.freeze({
          fromIso: new Date(gapStart).toISOString(), toIso: new Date(currentMs).toISOString(),
          classification: 'UNVERIFIED_MISSING' as const, calendarId: null,
          expectedBars: phaseMismatch ? 0 : observedDeltaMs / barMs - 1,
          reason: phaseMismatch
            ? `bar spacing ${observedDeltaMs}ms is not a multiple of ${barMs}ms (phase mismatch) — slots are not guessed`
            : 'continuity gap — source re-query required before calling it missing',
          evidenceKind: 'CONTINUITY',
          stage: phaseMismatch ? 'UNVERIFIED_MISSING' : 'GAP_DETECTED',
          observedDeltaMs,
          phaseMismatch,
        }));
      }
      continue;
    }
    const { expectedBars, unknownDays } = expectedMissingBars(calendarId, gapStart, currentMs, barMs);
    const window = tradingMinutesBetween(calendarId, gapStart, currentMs);
    const classification: BarGap['classification'] = unknownDays > 0
      ? 'UNVERIFIED_MISSING'
      : expectedBars > 0
        ? 'MISSING'
        : 'SESSION_BREAK';
    if (classification === 'MISSING') missingGaps += 1;
    else if (classification === 'SESSION_BREAK') sessionBreakGaps += 1;
    else unverifiedGaps += 1;
    if (samples.length < maxSamples) {
      samples.push(Object.freeze({
        fromIso: new Date(gapStart).toISOString(),
        toIso: new Date(currentMs).toISOString(),
        classification,
        calendarId,
        expectedBars,
        reason: unknownDays > 0
          ? 'calendar coverage missing'
          : classification === 'MISSING'
            ? `trading minutes=${Math.round(window.minutes)}`
            : 'no trading minutes in gap',
        evidenceKind: 'CALENDAR',
        stage: classification === 'SESSION_BREAK' ? undefined : classification,
        observedDeltaMs,
      }));
    }
  }
  return {
    sessionBreakGaps, missingGaps, unverifiedGaps,
    continuityGaps: continuity.gaps, phaseMismatchGaps: continuity.phaseMismatch,
    samples: Object.freeze(samples),
  };
}

export type RawSourceBar = Readonly<{
  /** 원천 응답의 원본 timestamp(가공 전). Timestamp 정규화 근거를 남기기 위해 보존한다. */
  sourceTimestamp?: string | number;
  timestamp: string | number;
  open: number;
  high: number;
  low: number;
  close: number;
  /**
   * 24차: 원천이 준 volume 원본 값. **undefined = 필드 미제공**, null = 필드는 있으나 null/무효, 0 = 명시적 0.
   * null/미제공을 0으로 바꾸지 않는다(임의 변환 금지).
   */
  volume?: number | null;
  /** 24차: 원천이 준 turnover(quote volume). volume과 단위·의미가 다르다. undefined = 미제공. */
  turnover?: number | null;
}>;

/** 24차: 거래량 값의 상태. MISSING(필드 없음) / NULL(제공되었으나 null·무효) / ZERO(명시적 0) / POSITIVE. */
export type VolumeValueState = 'POSITIVE' | 'ZERO' | 'NULL' | 'MISSING';

/**
 * 거래량 원본 값 파서. `Number(null)===0` 함정을 피하려고 별도로 둔다:
 * undefined = 필드 미제공, null = 제공되었으나 null/빈 문자열/비수치 → 'NULL'(0으로 바꾸지 않는다).
 */
export function volumeValueOf(value: unknown): number | undefined | null {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return null;
    const numeric = Number(trimmed);
    return Number.isFinite(numeric) ? numeric : null;
  }
  return null;
}

export function volumeStateOf(bar: Pick<RawSourceBar, 'volume'>): VolumeValueState {
  if (!('volume' in bar) || bar.volume === undefined) return 'MISSING';
  const value = bar.volume;
  if (value === null || !Number.isFinite(value)) return 'NULL';
  if (value === 0) return 'ZERO';
  return value > 0 ? 'POSITIVE' : 'NULL';
}

/** volume/turnover 원본 값의 단위 — 거래소별로 다르므로 섞어 비교하지 않는다. */
export type VolumeUnit = 'BASE_ASSET' | 'SHARES' | 'UNKNOWN';

export function volumeUnitOf(market: string): VolumeUnit {
  if (market === 'CRYPTO_FUTURES' || market === 'CRYPTO_SPOT') return 'BASE_ASSET';
  if (market === 'KR_STOCK' || market === 'US_STOCK') return 'SHARES';
  return 'UNKNOWN';
}

export type TurnoverUnit = 'QUOTE_ASSET' | 'UNKNOWN';

export function turnoverUnitOf(market: string): TurnoverUnit | null {
  if (market === 'CRYPTO_FUTURES') return 'QUOTE_ASSET'; // USDT
  if (market === 'CRYPTO_SPOT') return 'QUOTE_ASSET';    // KRW
  return null; // 주식 원천(Yahoo chart)은 turnover를 주지 않는다.
}

/**
 * 거래량 증거 해시 — 기존 barHash(OHLC+timestamp) 계약은 건드리지 않고 별도로 둔다.
 * 같은 봉의 volume/turnover 원본 값이 바뀌면 이 해시만 달라진다.
 */
export function volumeEvidenceHashOf(bar: Pick<RawSourceBar, 'sourceTimestamp' | 'timestamp' | 'volume' | 'turnover'>): string {
  const raw = bar.sourceTimestamp ?? bar.timestamp;
  const volume = bar.volume === undefined ? 'missing' : bar.volume === null ? 'null' : String(bar.volume);
  const turnover = bar.turnover === undefined ? 'missing' : bar.turnover === null ? 'null' : String(bar.turnover);
  return createHash('sha256').update([String(raw), volumeStateOf(bar), volume, turnover].join('|')).digest('hex');
}

/**
 * 24차: 거래량 증거 요약. `positive + zero + nullValue + missingField === checkedBars`.
 * volume > 0이 캔들 유효성을 보증하지 않으며(무효 OHLC는 별도로 버린다), turnover는 volume과 단위가 다르다.
 */
export type VolumeEvidence = Readonly<{
  checkedBars: number;
  provided: number;
  positive: number;
  zero: number;
  nullValue: number;
  missingField: number;
  turnoverProvided: number;
  turnoverMissingField: number;
  volumeUnit: VolumeUnit;
  turnoverUnit: TurnoverUnit | null;
  /** 연속성 후보 슬롯 중 양옆 봉의 volume이 **명시적 0**인 슬롯 수(무거래 가능성 근거, 확정 아님). */
  neighborZeroVolumeCandidates: number;
}>;

function emptyVolumeEvidence(market: string): VolumeEvidence {
  return Object.freeze({
    checkedBars: 0, provided: 0, positive: 0, zero: 0, nullValue: 0, missingField: 0,
    turnoverProvided: 0, turnoverMissingField: 0,
    volumeUnit: volumeUnitOf(market), turnoverUnit: turnoverUnitOf(market),
    neighborZeroVolumeCandidates: 0,
  });
}

/**
 * 26차 — tradableBarRatio: 사후 데이터 근거 비율.
 *  - 분모: 평가 구간(확정봉 이후 ~ 평가 시각)에 속하는 **고유 원천 봉 슬롯**. 관측되지 않은 MISSING 슬롯도 포함한다.
 *  - 분자: 그 슬롯 중 volume POSITIVE + 유효 OHLC 봉.
 *  - 주 분류(positive/zero/nullValue/missingVolumeField/invalidOhlc/missing)는 상호 배타적이며 합이 분모와 같다.
 *  - 중복·미래/미확정·구간 밖 봉은 분모/분자에서 제외하고 별도로 센다.
 * 이 값은 **데이터 근거 비율**일 뿐 체결 확률·유동성·호가 잔량·스프레드·시장 충격 비용이 아니며,
 * 승률·수익성의 증거로 해석하지 않는다.
 */
export const TRADABLE_BAR_RATIO_MEANING = 'POST_HOC_DATA_EVIDENCE_ONLY' as const;

export type TradableBarRatioUnavailableReason =
  | 'NO_EXPECTED_SLOTS'
  | 'EVALUATION_WINDOW_TOO_WIDE'
  | 'CALENDAR_WINDOW_TOO_WIDE';

export type TradableBarRatio = Readonly<{
  /** 분자/분모. 분모가 0이거나 구간이 너무 넓어 셀 수 없으면 null(0%로 대체하지 않는다). */
  ratio: number | null;
  /** true 분모. 계수 자체가 불가능한 구간(달력 범위 초과)이면 null — 0으로 대체하지 않는다. */
  denominatorSlots: number | null;
  numeratorTradable: number;
  positive: number;
  zero: number;
  nullValue: number;
  missingVolumeField: number;
  invalidOhlcSlots: number;
  /** 분모가 확정된 경우에만 계산된다(불명이면 null). */
  missingSlots: number | null;
  duplicateSlotsCollapsed: number;
  futureOrUnclosedBars: number;
  outsideWindowBars: number;
  unavailableReason: TradableBarRatioUnavailableReason | null;
  /** 분모를 산술로 셌는지(ARITHMETIC), 열거했는지(ENUMERATED), 계산 불가인지(NOT_COMPUTED). */
  slotCounting: 'ARITHMETIC' | 'ENUMERATED' | 'NOT_COMPUTED';
  meaning: typeof TRADABLE_BAR_RATIO_MEANING;
}>;

/** 분모 상한 — 이보다 넓은 구간은 슬롯을 추측하지 않고 null + 사유로 남긴다. */
export const TRADABLE_BAR_RATIO_MAX_SLOTS = 2_000;

/** 28차 — 슬롯 격자를 배열로 만들지 않고 '개수 + 소속 판정'만으로 표현한다(광폭 구간 메모리 보호). */
export type SlotSchedule = Readonly<{
  slotCount: number | null;
  counting: 'ARITHMETIC' | 'ENUMERATED' | 'NOT_COMPUTED';
  isExpectedSlot: (ms: number) => boolean;
  unavailableReason: TradableBarRatioUnavailableReason | null;
}>;

const NOT_COMPUTED_SCHEDULE: SlotSchedule = Object.freeze({
  slotCount: null,
  counting: 'NOT_COMPUTED' as const,
  isExpectedSlot: () => false,
  unavailableReason: 'NO_EXPECTED_SLOTS' as const,
});

/**
 * 24시간 시장의 연속 격자. 슬롯 수를 산술로 먼저 계산하므로 구간이 아무리 넓어도 배열을 만들지 않는다.
 * 슬롯 조건: floorMs < slotStart 이고 slotStart + barMs <= evaluatedMs.
 */
export function continuousSlotSchedule(input: { floorMs: number; evaluatedMs: number; barMs: number; phaseMs?: number }): SlotSchedule {
  const { floorMs, evaluatedMs, barMs } = input;
  if (![floorMs, evaluatedMs, barMs].every((value) => Number.isFinite(value)) || barMs <= 0 || evaluatedMs < floorMs) {
    return NOT_COMPUTED_SCHEDULE;
  }
  const phase = Number.isFinite(input.phaseMs) ? (input.phaseMs as number) : floorMs;
  const kMin = Math.floor((floorMs - phase) / barMs) + 1;
  const kMax = Math.floor((evaluatedMs - barMs - phase) / barMs);
  const slotCount = Math.max(0, kMax - kMin + 1);
  const isExpectedSlot = (ms: number) => {
    if (!Number.isFinite(ms) || ms <= floorMs || ms + barMs > evaluatedMs) return false;
    const offset = ms - phase;
    return ((offset % barMs) + barMs) % barMs === 0;
  };
  return Object.freeze({ slotCount, counting: 'ARITHMETIC' as const, isExpectedSlot, unavailableReason: null });
}

/**
 * 달력 시장의 세션 슬롯. 세션·휴장·조기폐장은 기존 달력 계약(expectedSlotStarts)을 그대로 쓴다.
 * 달력 구현의 일수 가드(400일)를 넘는 구간은 조용히 잘라 세지 않고 CALENDAR_WINDOW_TOO_WIDE로 남긴다.
 */
export function calendarSlotSchedule(input: { calendarId: ExchangeCalendarId; floorMs: number; evaluatedMs: number; barMs: number; maxDays?: number }): SlotSchedule {
  const { calendarId, floorMs, evaluatedMs, barMs } = input;
  if (![floorMs, evaluatedMs, barMs].every((value) => Number.isFinite(value)) || barMs <= 0 || evaluatedMs < floorMs) {
    return NOT_COMPUTED_SCHEDULE;
  }
  const maxDays = Math.max(1, Math.floor(input.maxDays ?? 400));
  const daySpan = Math.ceil((evaluatedMs - floorMs) / 86_400_000);
  if (daySpan > maxDays) {
    return Object.freeze({ slotCount: null, counting: 'NOT_COMPUTED' as const, isExpectedSlot: () => false, unavailableReason: 'CALENDAR_WINDOW_TOO_WIDE' as const });
  }
  const slots = expectedSlotStarts(calendarId, floorMs, evaluatedMs, barMs).filter((ms) => ms > floorMs);
  const set = new Set(slots);
  return Object.freeze({
    slotCount: slots.length,
    counting: 'ENUMERATED' as const,
    isExpectedSlot: (ms: number) => set.has(ms),
    unavailableReason: null,
  });
}

/** 슬롯 격자(개수+소속 판정)로 비율을 계산한다. 분모를 모르면 0으로 만들지 않고 null로 남긴다. */
export function tradableBarRatioFromSchedule(input: {
  schedule: SlotSchedule;
  observed: readonly Readonly<{ ms: number; volumeState: VolumeValueState }>[];
  invalidSlots?: readonly number[];
  duplicateSlotsCollapsed?: number;
  futureOrUnclosedBars?: number;
  outsideWindowBars?: number;
  maxSlots?: number;
}): TradableBarRatio {
  const maxSlots = Math.max(1, Math.floor(input.maxSlots ?? TRADABLE_BAR_RATIO_MAX_SLOTS));
  const observedByMs = new Map<number, VolumeValueState>();
  for (const row of input.observed) if (input.schedule.isExpectedSlot(row.ms)) observedByMs.set(row.ms, row.volumeState);
  const invalid = new Set<number>();
  for (const ms of input.invalidSlots ?? []) {
    if (input.schedule.isExpectedSlot(ms) && !observedByMs.has(ms)) invalid.add(ms);
  }

  let positive = 0; let zero = 0; let nullValue = 0; let missingVolumeField = 0;
  for (const state of observedByMs.values()) {
    if (state === 'POSITIVE') positive += 1;
    else if (state === 'ZERO') zero += 1;
    else if (state === 'NULL') nullValue += 1;
    else missingVolumeField += 1;
  }
  const denominatorSlots = input.schedule.slotCount;
  const invalidOhlcSlots = invalid.size;
  const missingSlots = denominatorSlots == null
    ? null
    : Math.max(0, denominatorSlots - observedByMs.size - invalidOhlcSlots);
  const tooWide = denominatorSlots != null && denominatorSlots > maxSlots;
  const ratio = denominatorSlots == null || denominatorSlots === 0 || tooWide
    ? null
    : Math.round((positive / denominatorSlots) * 10_000) / 10_000;
  const unavailableReason: TradableBarRatioUnavailableReason | null = input.schedule.unavailableReason
    ?? (denominatorSlots == null
      ? 'CALENDAR_WINDOW_TOO_WIDE'
      : denominatorSlots === 0
        ? 'NO_EXPECTED_SLOTS'
        : tooWide ? 'EVALUATION_WINDOW_TOO_WIDE' : null);
  return Object.freeze({
    ratio,
    denominatorSlots,
    numeratorTradable: positive,
    positive, zero, nullValue, missingVolumeField,
    invalidOhlcSlots,
    missingSlots,
    duplicateSlotsCollapsed: Math.max(0, Math.floor(input.duplicateSlotsCollapsed ?? 0)),
    futureOrUnclosedBars: Math.max(0, Math.floor(input.futureOrUnclosedBars ?? 0)),
    outsideWindowBars: Math.max(0, Math.floor(input.outsideWindowBars ?? 0)),
    unavailableReason,
    slotCounting: input.schedule.counting,
    meaning: TRADABLE_BAR_RATIO_MEANING,
  });
}

/** 배열 기반 호출(기존 계약) — 내부적으로 열거 schedule로 변환한다. */
export function tradableBarRatioOf(input: {
  expectedSlotStarts: readonly number[];
  observed: readonly Readonly<{ ms: number; volumeState: VolumeValueState }>[];
  invalidSlots?: readonly number[];
  duplicateSlotsCollapsed?: number;
  futureOrUnclosedBars?: number;
  outsideWindowBars?: number;
  maxSlots?: number;
}): TradableBarRatio {
  const expected = new Set<number>();
  for (const ms of input.expectedSlotStarts) if (Number.isFinite(ms)) expected.add(ms);
  return tradableBarRatioFromSchedule({
    schedule: Object.freeze({
      slotCount: expected.size,
      counting: 'ENUMERATED' as const,
      isExpectedSlot: (ms: number) => expected.has(ms),
      unavailableReason: null,
    }),
    observed: input.observed,
    invalidSlots: input.invalidSlots,
    duplicateSlotsCollapsed: input.duplicateSlotsCollapsed,
    futureOrUnclosedBars: input.futureOrUnclosedBars,
    outsideWindowBars: input.outsideWindowBars,
    maxSlots: input.maxSlots,
  });
}

export type PostBarProvenance = Readonly<{  signalId: string;
  symbol: string;
  market: string;
  sessionModel: MarketSessionModel;
  granularity: string;
  source: string;
  evaluatedAtIso: string;
  requestedFromIso: string | null;
  requestedToIso: string;
  fetched: number;
  accepted: number;
  droppedPreCutoff: number;
  droppedUnclosed: number;
  droppedInvalid: number;
  duplicatesCollapsed: number;
  duplicateConflicts: number;
  reordered: number;
  fetchFailed: boolean;
  fetchError: string | null;
  skippedReason: 'OUTSIDE_LOOKBACK_WINDOW' | 'MAX_EVENTS_EXCEEDED' | 'DEADLINE_EXHAUSTED' | 'UNSUPPORTED_DIRECTION' | null;
  calendarId: ExchangeCalendarId | null;
  calendarVersion: string | null;
  calendarConfidence: CalendarConfidence;
  calendarResolution: string;
  sessionBreakGaps: number;
  missingGaps: number;
  unverifiedGaps: number;
  gapSamples: readonly BarGap[];
  /** 23차: 봉 연속성 후보(GAP_DETECTED) 수. 달력 없는 24시간 시장에서만 채워진다. */
  continuityGaps?: number;
  /** 23차: 위상 불일치(간격이 봉 간격의 정수배가 아님)로 슬롯을 추측하지 않은 공백 수. */
  phaseMismatchGaps?: number;
  /** 23차: 첫 관측 봉 이전 구간을 상장 경계로 보고 누락 집계에서 제외했는지. */
  preListingBoundary?: boolean;
  firstBarIso?: string | null;
  /** 24차: 거래량 증거 요약(0/null/미제공 분리, 단위 포함). */
  volumeEvidence?: VolumeEvidence;
  /** 26차: 평가 구간 거래 가능 봉 비율(분모=고유 원천 슬롯, MISSING 포함). */
  tradableBarRatio?: TradableBarRatio;
  directionPolicy: 'LONG_ONLY' | 'LONG_SHORT';
  completeThroughIso: string | null;
  bars: readonly SignalOutcomeBar[];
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

/** OHLC 자체가 성립하지 않는 봉(거래소 응답 오염·부분 필드)은 평가에 쓰지 않는다. */
export function isValidCandle(bar: RawSourceBar): boolean {
  const values = [bar.open, bar.high, bar.low, bar.close].map(finite);
  if (values.some((value) => value == null || value <= 0)) return false;
  const [open, high, low, close] = values as number[];
  if (high! < low!) return false;
  if (open! > high! || open! < low!) return false;
  if (close! > high! || close! < low!) return false;
  return true;
}

export function normalizePostSignalBars(input: {
  signalId: string;
  symbol: string;
  market?: string;
  exchange?: string | null;
  granularity: string;
  source: string;
  bars: readonly RawSourceBar[];
  floorIso: string;
  evaluatedAtIso: string;
  /** 조회 시각 — 형성 중 봉 판정에 쓴다(기본: 평가 시각). */
  observedAtIso?: string;
}): PostBarProvenance {
  const barMs = barDurationMs(input.granularity);
  const floorMs = Date.parse(input.floorIso);
  const evaluatedMs = Date.parse(input.evaluatedAtIso);
  if (!Number.isFinite(floorMs) || !Number.isFinite(evaluatedMs)) throw new Error('SCANNER_POST_BARS_TIME_INVALID');
  if (evaluatedMs < floorMs) throw new Error('SCANNER_POST_BARS_EVALUATED_BEFORE_CUTOFF');
  const observedMs = Number.isFinite(Date.parse(input.observedAtIso ?? input.evaluatedAtIso))
    ? Date.parse(input.observedAtIso ?? input.evaluatedAtIso)
    : evaluatedMs;

  let droppedPreCutoff = 0;
  let droppedUnclosed = 0;
  let droppedInvalid = 0;
  let duplicatesCollapsed = 0;
  let duplicateConflicts = 0;
  let reordered = 0;
  // 26차 — 창 안에서 OHLC가 무효라 버린 슬롯(분모에는 남고 분자에서는 빠진다). 품질 속성으로 따로 센다.
  const invalidSlots = new Set<number>();

  const byTime = new Map<number, { bar: SignalOutcomeBar; open: number; volume?: number | null; turnover?: number | null }>();
  let previousMs = Number.NEGATIVE_INFINITY;
  for (const raw of input.bars) {
    const ms = timeOf(raw.timestamp);
    if (ms == null) { droppedInvalid += 1; continue; }
    if (!isValidCandle(raw)) { droppedInvalid += 1; invalidSlots.add(ms); continue; }
    // 확정봉 이전(같은 봉 포함)은 사후 증거가 아니다.
    if (ms <= floorMs) { droppedPreCutoff += 1; continue; }
    // 봉이 평가 시각까지 마감되지 않았으면(형성 중·미래) 확정 근거로 쓸 수 없다.
    if (ms + barMs > evaluatedMs || ms + barMs > observedMs) { droppedUnclosed += 1; continue; }
    if (ms < previousMs) reordered += 1;
    previousMs = ms;
    const bar: SignalOutcomeBar = {
      timestamp: new Date(ms).toISOString(),
      high: raw.high,
      low: raw.low,
      close: raw.close,
      // 25차 — 원천 거래량 상태를 평가 경로까지 보존한다(평가 규칙은 서비스가 해석한다).
      volumeState: volumeStateOf({ volume: raw.volume }),
    };
    const existing = byTime.get(ms);
    if (!existing) { byTime.set(ms, { bar, open: raw.open, volume: raw.volume, turnover: raw.turnover }); continue; }
    const same = existing.bar.high === bar.high && existing.bar.low === bar.low && existing.bar.close === bar.close && existing.open === raw.open;
    if (same) duplicatesCollapsed += 1;
    else duplicateConflicts += 1; // 충돌 시 첫 봉을 유지하고, 덮어쓰지 않는다(추적 가능).
  }

  const bars = [...byTime.entries()].sort((left, right) => left[0] - right[0]).map(([, value]) => value.bar);
  const last = bars.at(-1);
  const market = input.market ?? 'CRYPTO_FUTURES';
  const sessionModel = sessionModelOf(market);
  const calendar = resolveExchangeCalendar({ market, exchange: input.exchange ?? null });
  const gaps = countBarGaps(bars, barMs, calendar.calendarId ?? sessionModel);
  const continuity = continuityCandidatesOf(bars, barMs, { requestedFromIso: new Date(floorMs).toISOString() });

  // 24차 — 거래량 증거: 0 / null / 필드 미제공을 서로 다른 상태로 센다(null을 0으로 바꾸지 않는다).
  const acceptedEntries = [...byTime.entries()].sort((left, right) => left[0] - right[0]);
  const volumeEvidence = { ...emptyVolumeEvidence(market) } as {
    checkedBars: number; provided: number; positive: number; zero: number; nullValue: number; missingField: number;
    turnoverProvided: number; turnoverMissingField: number; volumeUnit: VolumeUnit; turnoverUnit: TurnoverUnit | null;
    neighborZeroVolumeCandidates: number;
  };
  for (const [, entry] of acceptedEntries) {
    const state = volumeStateOf({ volume: entry.volume });
    volumeEvidence.checkedBars += 1;
    if (state === 'MISSING') volumeEvidence.missingField += 1;
    else volumeEvidence.provided += 1;
    if (state === 'POSITIVE') volumeEvidence.positive += 1;
    else if (state === 'ZERO') volumeEvidence.zero += 1;
    else if (state === 'NULL') volumeEvidence.nullValue += 1;
    if (entry.turnover === undefined) volumeEvidence.turnoverMissingField += 1;
    else volumeEvidence.turnoverProvided += 1;
  }
  const neighbors = new Map(acceptedEntries.map(([ms, entry]) => [ms, entry]));
  for (const candidate of continuity.candidates) {
    const previous = neighbors.get(candidate.previousBarMs);
    const next = neighbors.get(candidate.nextBarMs);
    if (!previous || !next) continue;
    // 양옆 봉이 모두 '명시적 0'일 때만 무거래 가능성으로 표시한다(확정 아님).
    if (volumeStateOf({ volume: previous.volume }) === 'ZERO' && volumeStateOf({ volume: next.volume }) === 'ZERO') {
      volumeEvidence.neighborZeroVolumeCandidates += 1;
    }
  }
  // 26차 — tradableBarRatio: 분모는 '관측된 봉 수'가 아니라 평가 구간의 고유 슬롯(빠진 슬롯 포함)이다.
  const acceptedRows = acceptedEntries.map(([ms, entry]) => ({ ms, volumeState: volumeStateOf({ volume: entry.volume }) }));
  let schedule: SlotSchedule;
  if (calendar.calendarId) {
    // 주식 세션·휴장은 달력 계약으로만 센다(야간·휴장을 결측으로 오분류하지 않는다).
    schedule = calendarSlotSchedule({ calendarId: calendar.calendarId, floorMs, evaluatedMs, barMs });
  } else {
    // 24시간 시장: 관측 봉의 위상을 산술로 구한 뒤 연속 격자를 '개수'로만 센다(배열 생성 없음).
    const observedFirst = acceptedRows.length ? acceptedRows[0]!.ms : null;
    let phaseMs = floorMs;
    if (observedFirst != null && observedFirst > floorMs) {
      const stepsBelow = Math.floor((observedFirst - floorMs - 1) / barMs);
      phaseMs = observedFirst - stepsBelow * barMs;
    }
    schedule = continuousSlotSchedule({ floorMs, evaluatedMs, barMs, phaseMs });
  }
  const tradableBarRatio = tradableBarRatioFromSchedule({
    schedule,
    observed: acceptedRows,
    invalidSlots: [...invalidSlots],
    duplicateSlotsCollapsed: duplicatesCollapsed,
    futureOrUnclosedBars: droppedUnclosed,
    outsideWindowBars: droppedPreCutoff,
  });

  return Object.freeze({
    signalId: input.signalId,
    symbol: input.symbol,
    market,
    sessionModel,
    granularity: input.granularity,
    source: input.source,
    evaluatedAtIso: input.evaluatedAtIso,
    requestedFromIso: Number.isFinite(floorMs) ? new Date(floorMs).toISOString() : null,
    requestedToIso: new Date(evaluatedMs).toISOString(),
    fetched: input.bars.length,
    accepted: bars.length,
    droppedPreCutoff,
    droppedUnclosed,
    droppedInvalid,
    duplicatesCollapsed,
    duplicateConflicts,
    reordered,
    fetchFailed: false,
    fetchError: null,
    skippedReason: null,
    calendarId: calendar.calendarId,
    calendarVersion: calendar.calendarId ? calendarSpecOf(calendar.calendarId).version : null,
    calendarConfidence: calendar.calendarId ? calendarSpecOf(calendar.calendarId).confidence : 'NONE',
    calendarResolution: calendar.resolution,
    sessionBreakGaps: gaps.sessionBreakGaps,
    missingGaps: gaps.missingGaps,
    unverifiedGaps: gaps.unverifiedGaps,
    gapSamples: gaps.samples,
    // 연속성 후보는 달력이 없는 24시간 시장에서만 의미가 있다(달력 시장은 expectedSlotStarts가 근거).
    continuityGaps: calendar.calendarId ? 0 : continuity.gaps,
    phaseMismatchGaps: gaps.phaseMismatchGaps,
    preListingBoundary: continuity.preListingBoundary,
    firstBarIso: continuity.firstBarIso,
    volumeEvidence: Object.freeze(volumeEvidence),
    tradableBarRatio,
    directionPolicy: directionPolicyOf(market as SignalPerformanceMarket),
    completeThroughIso: last ? new Date(Date.parse(last.timestamp) + barMs).toISOString() : null,
    bars: Object.freeze(bars),
  });
}

export type PostBarsFetcher = (request: {
  symbol: string;
  market: string;
  granularity: string;
  limit: number;
  fromMs: number;
  toMs: number;
}) => Promise<readonly RawSourceBar[]>;

export type PostBarsSourceResult = Readonly<{
  provenance: readonly PostBarProvenance[];
  barsBySignalId: ReadonlyMap<string, readonly SignalOutcomeBar[]>;
  sourceFailures: number;
  skippedOutsideLookback: number;
  truncatedEvents: number;
  usedEvents: number;
  notAttempted: number;
}>;

function floorIsoOf(event: PersistentSignalEvent): string {
  const signal = event.snapshot.timestamp;
  const data = event.snapshot.dataTimestamp;
  const signalMs = Date.parse(signal);
  const dataMs = Date.parse(data);
  if (!Number.isFinite(signalMs)) return data;
  if (!Number.isFinite(dataMs)) return signal;
  return signalMs >= dataMs ? signal : data;
}

/** 이벤트 묶음에 대해 공개 캔들을 조회·정규화한다(합성 금지, 실패는 provenance로). */
export async function collectScannerPostBars(input: {
  events: readonly PersistentSignalEvent[];
  fetchCandles: PostBarsFetcher;
  evaluatedAtIso: string;
  source?: string;
  maxEvents?: number;
  maxBarsPerEvent?: number;
  maxLookbackMs?: number;
  concurrency?: number;
  deadlineMs?: number;
  itemTimeoutMs?: number;
  signal?: AbortSignal;
  now?: () => number;
  executePool?: typeof runBoundedWorkPool;
}): Promise<PostBarsSourceResult> {
  const evaluatedMs = Date.parse(input.evaluatedAtIso);
  if (!Number.isFinite(evaluatedMs)) throw new Error('SCANNER_POST_BARS_EVALUATED_AT_INVALID');
  const maxEvents = Math.max(1, Math.min(input.maxEvents ?? POST_BARS_LIMITS.maxEvents, input.events.length || 1));
  const maxBars = Math.max(1, Math.min(input.maxBarsPerEvent ?? POST_BARS_LIMITS.maxBarsPerEvent, 1_000));
  const maxLookback = Math.max(1, input.maxLookbackMs ?? POST_BARS_LIMITS.maxLookbackMs);
  const used = input.events.slice(0, maxEvents);
  const truncatedEvents = Math.max(0, input.events.length - used.length);

  const provenance: PostBarProvenance[] = [];
  const barsBySignalId = new Map<string, readonly SignalOutcomeBar[]>();
  let sourceFailures = 0;
  let skippedOutsideLookback = 0;
  let notAttempted = 0;

  const baseline = (event: PersistentSignalEvent, overrides: Partial<PostBarProvenance>): PostBarProvenance => {
    const calendar = resolveExchangeCalendar({ market: event.snapshot.market });
    return Object.freeze({
    signalId: event.signalId,
    symbol: event.snapshot.symbol,
    market: event.snapshot.market,
    sessionModel: sessionModelOf(event.snapshot.market),
    granularity: event.identity.strategyVersion,
    source: input.source ?? postBarsSourceLabelOf(event.snapshot.market),
    evaluatedAtIso: input.evaluatedAtIso,
    requestedFromIso: null,
    requestedToIso: new Date(evaluatedMs).toISOString(),
    fetched: 0,
    accepted: 0,
    droppedPreCutoff: 0,
    droppedUnclosed: 0,
    droppedInvalid: 0,
    duplicatesCollapsed: 0,
    duplicateConflicts: 0,
    reordered: 0,
    fetchFailed: false,
    fetchError: null,
    skippedReason: null,
    calendarId: calendar.calendarId,
    calendarVersion: calendar.calendarId ? calendarSpecOf(calendar.calendarId).version : null,
    calendarConfidence: calendar.calendarId ? calendarSpecOf(calendar.calendarId).confidence : 'NONE',
    calendarResolution: calendar.resolution,
    sessionBreakGaps: 0,
    missingGaps: 0,
    unverifiedGaps: 0,
    gapSamples: Object.freeze([]),
    directionPolicy: directionPolicyOf(event.snapshot.market as SignalPerformanceMarket),
    completeThroughIso: null,
    bars: Object.freeze([]),
    ...overrides,
    });
  };

  const pool = input.executePool ?? runBoundedWorkPool;
  const work = await pool(
    used,
    async (event) => {
      const floorIso = floorIsoOf(event);
      const floorMs = Date.parse(floorIso);
      if (!Number.isFinite(floorMs)) throw new Error('SCANNER_POST_BARS_CUTOFF_INVALID');
      // LONG_ONLY 시장의 SELL/SHORT 신호는 평가하지 않는다(방향 정책 위반을 0/승/패로 바꾸지 않음).
      const policy = directionPolicyOf(event.snapshot.market as SignalPerformanceMarket);
      if (policy === 'LONG_ONLY' && (event.snapshot.direction === 'SELL' || event.snapshot.direction === 'SHORT')) {
        return baseline(event, {
          requestedFromIso: new Date(floorMs).toISOString(),
          skippedReason: 'UNSUPPORTED_DIRECTION',
        });
      }
      if (evaluatedMs - floorMs > maxLookback) {
        skippedOutsideLookback += 1;
        return baseline(event, {
          requestedFromIso: new Date(floorMs).toISOString(),
          skippedReason: 'OUTSIDE_LOOKBACK_WINDOW',
        });
      }
      let raw: readonly RawSourceBar[];
      try {
        raw = await input.fetchCandles({
          symbol: event.snapshot.symbol,
          market: event.snapshot.market,
          granularity: event.identity.strategyVersion,
          limit: maxBars,
          fromMs: floorMs,
          toMs: evaluatedMs,
        });
      } catch (error) {
        sourceFailures += 1;
        return baseline(event, {
          requestedFromIso: new Date(floorMs).toISOString(),
          fetchFailed: true,
          fetchError: error instanceof Error ? error.message : String(error),
        });
      }
      return normalizePostSignalBars({
        signalId: event.signalId,
        symbol: event.snapshot.symbol,
        market: event.snapshot.market,
        granularity: event.identity.strategyVersion,
        source: input.source ?? postBarsSourceLabelOf(event.snapshot.market),
        bars: raw,
        floorIso,
        evaluatedAtIso: input.evaluatedAtIso,
        observedAtIso: new Date(input.now ? input.now() : Date.now()).toISOString(),
      });
    },
    {
      concurrency: Math.max(1, input.concurrency ?? POST_BARS_LIMITS.concurrency),
      deadlineMs: input.deadlineMs ?? POST_BARS_LIMITS.deadlineMs,
      itemTimeoutMs: input.itemTimeoutMs ?? POST_BARS_LIMITS.itemTimeoutMs,
      signal: input.signal,
      now: input.now,
      // 원천 조회는 프로세스 전역 admission을 쓰지 않는다: 읽기 전용 공개 시세이며
      // 거래/주문 경로의 서킷과 섞이면 스캔 평가가 오히려 막힌다.
      admission: false,
    },
  );

  const covered = new Set<string>();
  for (const outcome of work.outcomes) {
    const event = used[outcome.index];
    if (!event) continue;
    covered.add(event.signalId);
    if (outcome.status === 'fulfilled') {
      const item = outcome.value as PostBarProvenance;
      provenance.push(item);
      barsBySignalId.set(event.signalId, item.bars);
      continue;
    }
    sourceFailures += 1;
    provenance.push(baseline(event, {
      requestedFromIso: floorIsoOf(event),
      fetchFailed: true,
      fetchError: outcome.status === 'timed_out' ? 'SCANNER_POST_BARS_TIMEOUT' : (outcome.reason instanceof Error ? outcome.reason.message : 'SCANNER_POST_BARS_FAILED'),
    }));
    barsBySignalId.set(event.signalId, Object.freeze([]));
  }

  // 데드라인에 밀려 시작하지 못한 이벤트도 사유와 함께 남긴다(조용한 누락 금지).
  for (const event of used) {
    if (covered.has(event.signalId)) continue;
    notAttempted += 1;
    provenance.push(baseline(event, { requestedFromIso: floorIsoOf(event), skippedReason: 'DEADLINE_EXHAUSTED' }));
    barsBySignalId.set(event.signalId, Object.freeze([]));
  }
  // maxEvents로 조회 대상에서 제외된 이벤트도 배치 대상에는 남는다.
  for (const event of input.events.slice(maxEvents)) {
    notAttempted += 1;
    provenance.push(baseline(event, { requestedFromIso: floorIsoOf(event), skippedReason: 'MAX_EVENTS_EXCEEDED' }));
    barsBySignalId.set(event.signalId, Object.freeze([]));
  }

  return Object.freeze({
    provenance: Object.freeze(provenance),
    barsBySignalId,
    sourceFailures,
    skippedOutsideLookback,
    truncatedEvents,
    usedEvents: used.length,
    notAttempted,
  });
}

/** 27차 — 원천 수집 단계의 데이터 근거 진단(비율 크기로 정상/불량을 판정하지 않는다). */
export type PostBarsRatioDiagnostics = Readonly<{
  events: number;
  uniqueSignals: number;
  withRatio: number;
  nullRatio: number;
  noRatioProvenance: number;
  nullReasons: Readonly<Record<string, number>>;
  invalidOhlcSlots: number;
  /** 분모가 확정된 경우에만 계산된다(불명이면 null). */
  missingSlots: number | null;
  duplicateSlotsCollapsed: number;
  futureOrUnclosedBars: number;
  outsideWindowBars: number;
}>;

export function ratioDiagnosticsOf(provenance: readonly PostBarProvenance[]): PostBarsRatioDiagnostics {
  const bySignal = new Map<string, PostBarProvenance>();
  for (const row of provenance) if (!bySignal.has(row.signalId)) bySignal.set(row.signalId, row);
  let withRatio = 0; let nullRatio = 0; let noRatioProvenance = 0;
  const nullReasons: Record<string, number> = {};
  let invalidOhlcSlots = 0; let missingSlots = 0; let duplicateSlotsCollapsed = 0;
  let futureOrUnclosedBars = 0; let outsideWindowBars = 0;
  for (const row of bySignal.values()) {
    const ratio = row.tradableBarRatio;
    if (!ratio) { noRatioProvenance += 1; continue; }
    if (ratio.ratio == null) {
      nullRatio += 1;
      const reason = ratio.unavailableReason ?? 'UNKNOWN_REASON';
      nullReasons[reason] = (nullReasons[reason] ?? 0) + 1;
    } else withRatio += 1;
    invalidOhlcSlots += ratio.invalidOhlcSlots;
    if (ratio.missingSlots != null) missingSlots += ratio.missingSlots;
    duplicateSlotsCollapsed += ratio.duplicateSlotsCollapsed;
    futureOrUnclosedBars += ratio.futureOrUnclosedBars;
    outsideWindowBars += ratio.outsideWindowBars;
  }
  return Object.freeze({
    events: provenance.length,
    uniqueSignals: bySignal.size,
    withRatio, nullRatio, noRatioProvenance,
    nullReasons: Object.freeze(nullReasons),
    invalidOhlcSlots, missingSlots, duplicateSlotsCollapsed, futureOrUnclosedBars, outsideWindowBars,
  });
}

export type PostBarsBatchResult = Readonly<{
  report: ScannerOutcomeBatchReport;
  provenance: readonly PostBarProvenance[];
  /** 27차 — 표본/근거 진단(고유 신호 기준). */
  ratioDiagnostics: PostBarsRatioDiagnostics;
  sourceFailures: number;
  skippedOutsideLookback: number;
  truncatedEvents: number;
  usedEvents: number;
  notAttempted: number;
}>;

/** 배치 + 원천 증거. 배치 계약(멱등·보존·항등식)은 기존 runScannerOutcomeBatch를 그대로 쓴다. */
export async function runScannerOutcomeBatchFromSource(input: {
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
}): Promise<PostBarsBatchResult> {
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
  const report = await runScannerOutcomeBatch({
    repository: input.repository,
    ownerId: input.ownerId,
    // 배치 대상은 호출자가 준 전체 이벤트다. 조회하지 못한 이벤트는 봉 없음(PENDING)으로
    // 남고, 왜 조회하지 못했는지는 provenance가 설명한다(집계에서 사라지지 않는다).
    events: input.events,
    barsFor: (event) => collected.barsBySignalId.get(event.signalId) ?? [],
    evaluatedAtIso: input.evaluatedAtIso,
    resolutionSource: input.resolutionSource,
  });
  return Object.freeze({
    report,
    provenance: collected.provenance,
    ratioDiagnostics: ratioDiagnosticsOf(collected.provenance),
    sourceFailures: collected.sourceFailures,
    skippedOutsideLookback: collected.skippedOutsideLookback,
    truncatedEvents: collected.truncatedEvents,
    usedEvents: collected.usedEvents,
    notAttempted: collected.notAttempted,
  });
}

/** Bitget 응답([ts, open, high, low, close, ...]) → RawSourceBar. 형식 오류는 버린다. */
export function parseBitgetCandles(payload: unknown): RawSourceBar[] {
  const rows = Array.isArray(payload)
    ? payload
    : (payload && typeof payload === 'object' && Array.isArray((payload as { data?: unknown }).data)
      ? (payload as { data: unknown[] }).data
      : []);
  const bars: RawSourceBar[] = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 5) continue;
    const timestamp = timeOf(row[0]);
    const open = finite(row[1]);
    const high = finite(row[2]);
    const low = finite(row[3]);
    const close = finite(row[4]);
    if (timestamp == null || open == null || high == null || low == null || close == null) continue;
    // 24차: 원천 로우의 volume(row[5])·quoteVolume(row[6])을 그대로 보존한다(0/null/미제공 구분).
    const volume = row.length > 5 ? volumeValueOf(row[5]) : undefined;
    const turnover = row.length > 6 ? volumeValueOf(row[6]) : undefined;
    bars.push({
      sourceTimestamp: String(row[0]), timestamp, open, high, low, close,
      volume: volume === undefined ? undefined : volume,
      turnover: turnover === undefined ? undefined : turnover,
    });
  }
  return bars;
}

/**
 * 공개 캔들 어댑터 — 읽기 전용. 호출 간 최소 간격과 타임아웃, 기간 상한을 강제한다.
 * 캔들 방향(open/high/low/close)은 Bitget 계약을 그대로 따르며 값을 바꾸지 않는다.
 */
/**
 * 23차 실측: Bitget history-candles는 시간/일 단위 granularity를 **대문자**(`1H`,`4H`,`1D`)로만 받는다.
 * 소문자 `1h`를 보내면 HTTP 400(400171)이므로, 사후 봉 조회가 조용히 '조회 실패'로 남았다.
 * 내부 표기는 소문자를 유지하고 전송 직전에만 매핑한다.
 */
const BITGET_GRANULARITY: Readonly<Record<string, string>> = Object.freeze({ '1h': '1H', '4h': '4H', '1d': '1D' });

export function createBitgetPostSignalCandleFetcher(input: {  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  minIntervalMs?: number;
  timeoutMs?: number;
  baseUrl?: string;
  productType?: string;
} = {}): PostBarsFetcher {
  const fetchImpl = input.fetchImpl ?? fetch;
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const minIntervalMs = Math.max(0, input.minIntervalMs ?? POST_BARS_LIMITS.minIntervalMs);
  const timeoutMs = Math.max(1, input.timeoutMs ?? POST_BARS_LIMITS.timeoutMs);
  const baseUrl = input.baseUrl ?? 'https://api.bitget.com';
  const productType = input.productType ?? 'USDT-FUTURES';
  let lastRequestAt = Number.NEGATIVE_INFINITY;
  let queue: Promise<unknown> = Promise.resolve();

  const request = async (req: { symbol: string; granularity: string; limit: number; fromMs: number; toMs: number }) => {
    if (Number.isFinite(lastRequestAt)) {
      const wait = minIntervalMs - (now() - lastRequestAt);
      if (wait > 0) await sleep(wait);
    }
    lastRequestAt = now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const url = new URL('/api/v2/mix/market/history-candles', baseUrl);
      url.searchParams.set('symbol', req.symbol);
      url.searchParams.set('productType', productType);
      url.searchParams.set('granularity', BITGET_GRANULARITY[req.granularity] ?? req.granularity);
      url.searchParams.set('startTime', String(Math.floor(req.fromMs)));
      url.searchParams.set('endTime', String(Math.floor(req.toMs)));
      url.searchParams.set('limit', String(req.limit));
      const response = await fetchImpl(url, {
        headers: { Accept: 'application/json', 'User-Agent': 'seungjae-investment-app/audit-post-bars' },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`BITGET_HTTP_${response.status}`);
      const payload = await response.json() as unknown;
      if (payload && typeof payload === 'object' && String((payload as { code?: unknown }).code ?? '') !== '00000') {
        throw new Error(`BITGET_${String((payload as { code?: unknown }).code ?? 'INVALID')}`);
      }
      return parseBitgetCandles(payload);
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw new Error('BITGET_CANDLES_TIMEOUT');
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };

  return (req) => {
    // 직렬화: 동시 호출이 거래소 rate limit을 넘지 않도록 큐에 태운다.
    const run = queue.then(() => request(req));
    queue = run.catch(() => undefined);
    return run;
  };
}

/** Upbit 공개 캔들 응답 → RawSourceBar (bar open time = candle_date_time_utc). */
export function parseUpbitCandles(payload: unknown): RawSourceBar[] {
  if (!Array.isArray(payload)) throw new Error('UPBIT_INVALID_RESPONSE');
  const bars: RawSourceBar[] = [];
  for (const row of payload) {
    if (!row || typeof row !== 'object') continue;
    const item = row as Record<string, unknown>;
    const timestamp = typeof item.candle_date_time_utc === 'string' ? Date.parse(`${item.candle_date_time_utc}Z`) : NaN;
    const open = finite(item.opening_price);
    const high = finite(item.high_price);
    const low = finite(item.low_price);
    const close = finite(item.trade_price);
    if (!Number.isFinite(timestamp) || open == null || high == null || low == null || close == null) continue;
    // 24차: candle_acc_trade_volume(기초자산 수량)·candle_acc_trade_price(거래대금, KRW)를 보존한다.
    const volume = 'candle_acc_trade_volume' in item ? volumeValueOf(item.candle_acc_trade_volume) : undefined;
    const turnover = 'candle_acc_trade_price' in item ? volumeValueOf(item.candle_acc_trade_price) : undefined;
    bars.push({
      sourceTimestamp: String(item.candle_date_time_utc), timestamp, open, high, low, close,
      volume: volume === undefined ? undefined : volume,
      turnover: turnover === undefined ? undefined : turnover,
    });
  }
  return bars;
}

/** Yahoo chart 응답 → RawSourceBar (null 행은 버린다 — 보간 금지). */
export function parseYahooChart(payload: unknown): RawSourceBar[] {
  const result = payload && typeof payload === 'object'
    ? ((payload as { chart?: { result?: unknown[] } }).chart?.result?.[0] as Record<string, unknown> | undefined)
    : undefined;
  if (!result) return [];
  const timestamps = Array.isArray(result.timestamp) ? result.timestamp as unknown[] : [];
  const quote = (result.indicators as { quote?: Array<Record<string, unknown>> } | undefined)?.quote?.[0] ?? {};
  const opens = Array.isArray(quote.open) ? quote.open as unknown[] : [];
  const highs = Array.isArray(quote.high) ? quote.high as unknown[] : [];
  const lows = Array.isArray(quote.low) ? quote.low as unknown[] : [];
  const closes = Array.isArray(quote.close) ? quote.close as unknown[] : [];
  // 24차: Yahoo는 volume을 주지만 turnover(거래대금)는 주지 않는다 — 미제공으로 남긴다.
  const volumes = Array.isArray(quote.volume) ? quote.volume as unknown[] : [];
  const bars: RawSourceBar[] = [];
  for (let index = 0; index < timestamps.length; index += 1) {
    const seconds = finite(timestamps[index]);
    const open = finite(opens[index]);
    const high = finite(highs[index]);
    const low = finite(lows[index]);
    const close = finite(closes[index]);
    if (seconds == null || open == null || high == null || low == null || close == null) continue;
    if (open <= 0 || high <= 0 || low <= 0 || close <= 0) continue;
    const volume = volumes.length > index ? volumeValueOf(volumes[index]) : undefined;
    bars.push({
      sourceTimestamp: seconds, timestamp: seconds * 1_000, open, high, low, close,
      volume: volume === undefined ? undefined : volume,
    });
  }
  return bars;
}

export function yahooSymbolOf(market: string, symbol: string): string {
  const clean = symbol.trim().toUpperCase();
  if (market !== 'KR_STOCK') return clean;
  if (/\.(KS|KQ)$/u.test(clean)) return clean;
  // 한국 종목 코드(6자리)는 기본 KOSPI(.KS)로 조회한다. KOSDAQ은 호출자가 .KQ를 명시해야 한다.
  return /^\d{6}$/u.test(clean) ? `${clean}.KS` : clean;
}

const UPBIT_ENDPOINT: Record<string, string> = {
  '1m': 'minutes/1', '3m': 'minutes/3', '5m': 'minutes/5', '15m': 'minutes/15',
  '30m': 'minutes/30', '60m': 'minutes/60', '1h': 'minutes/60', '4h': 'minutes/240', '1d': 'days',
};
const YAHOO_INTERVAL: Record<string, string> = {
  '1m': '1m', '5m': '5m', '15m': '15m', '30m': '30m', '60m': '60m', '1h': '60m', '1d': '1d',
};

/** Upbit 현물(24h) 공개 캔들 — 읽기 전용, 호출 직렬화 + 최소 간격 + `to`/`count` 바운드. */
export function createUpbitPostSignalCandleFetcher(input: {
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  minIntervalMs?: number;
  timeoutMs?: number;
  baseUrl?: string;
} = {}): PostBarsFetcher {
  const fetchImpl = input.fetchImpl ?? fetch;
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const minIntervalMs = Math.max(0, input.minIntervalMs ?? 120);
  const timeoutMs = Math.max(1, input.timeoutMs ?? POST_BARS_LIMITS.timeoutMs);
  const baseUrl = input.baseUrl ?? 'https://api.upbit.com';
  let lastRequestAt = Number.NEGATIVE_INFINITY;
  let queue: Promise<unknown> = Promise.resolve();

  const request = async (req: { symbol: string; granularity: string; limit: number; toMs: number }) => {
    const endpoint = UPBIT_ENDPOINT[req.granularity];
    if (!endpoint) throw new Error('SCANNER_POST_BARS_GRANULARITY_UNSUPPORTED');
    if (Number.isFinite(lastRequestAt)) {
      const wait = minIntervalMs - (now() - lastRequestAt);
      if (wait > 0) await sleep(wait);
    }
    lastRequestAt = now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const market = req.symbol.includes('-') ? req.symbol.toUpperCase() : `KRW-${req.symbol.toUpperCase()}`;
      const url = new URL(`/v1/candles/${endpoint}`, baseUrl);
      url.searchParams.set('market', market);
      url.searchParams.set('to', new Date(req.toMs).toISOString());
      url.searchParams.set('count', String(Math.min(200, Math.max(1, req.limit))));
      const response = await fetchImpl(url, {
        headers: { Accept: 'application/json', 'User-Agent': 'seungjae-investment-app/audit-post-bars' },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`UPBIT_HTTP_${response.status}`);
      return parseUpbitCandles(await response.json() as unknown);
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw new Error('UPBIT_CANDLES_TIMEOUT');
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };

  return (req) => {
    const run = queue.then(() => request(req));
    queue = run.catch(() => undefined);
    return run;
  };
}

/** Yahoo 공개 차트(KR/US 주식) — 읽기 전용, period1/period2 바운드, 장외 봉은 소스가 주지 않는다. */
export function createYahooPostSignalCandleFetcher(input: {
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  minIntervalMs?: number;
  timeoutMs?: number;
  baseUrl?: string;
} = {}): PostBarsFetcher {
  const fetchImpl = input.fetchImpl ?? fetch;
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const minIntervalMs = Math.max(0, input.minIntervalMs ?? 150);
  const timeoutMs = Math.max(1, input.timeoutMs ?? POST_BARS_LIMITS.timeoutMs);
  const baseUrl = input.baseUrl ?? 'https://query1.finance.yahoo.com';
  let lastRequestAt = Number.NEGATIVE_INFINITY;
  let queue: Promise<unknown> = Promise.resolve();

  const request = async (req: { symbol: string; market: string; granularity: string; limit: number; fromMs: number; toMs: number }) => {
    const interval = YAHOO_INTERVAL[req.granularity];
    if (!interval) throw new Error('SCANNER_POST_BARS_GRANULARITY_UNSUPPORTED');
    if (Number.isFinite(lastRequestAt)) {
      const wait = minIntervalMs - (now() - lastRequestAt);
      if (wait > 0) await sleep(wait);
    }
    lastRequestAt = now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const symbol = yahooSymbolOf(req.market, req.symbol);
      const url = new URL(`/v8/finance/chart/${encodeURIComponent(symbol)}`, baseUrl);
      url.searchParams.set('interval', interval);
      url.searchParams.set('period1', String(Math.floor(req.fromMs / 1_000)));
      url.searchParams.set('period2', String(Math.floor(req.toMs / 1_000)));
      url.searchParams.set('includePrePost', 'false');
      const response = await fetchImpl(url, {
        headers: { Accept: 'application/json', 'User-Agent': 'seungjae-investment-app/audit-post-bars' },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`YAHOO_HTTP_${response.status}`);
      return parseYahooChart(await response.json() as unknown);
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') throw new Error('YAHOO_CANDLES_TIMEOUT');
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };

  return (req) => {
    const run = queue.then(() => request(req));
    queue = run.catch(() => undefined);
    return run;
  };
}

/** 4시장 디스패처: CRYPTO_FUTURES=Bitget, CRYPTO_SPOT=Upbit, KR/US=Yahoo. */
export function createFourMarketPostSignalCandleFetcher(input: {
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  minIntervalMs?: number;
  timeoutMs?: number;
} = {}): PostBarsFetcher {
  const futures = createBitgetPostSignalCandleFetcher(input);
  const spot = createUpbitPostSignalCandleFetcher(input);
  const stocks = createYahooPostSignalCandleFetcher(input);
  return (req) => {
    if (req.market === 'CRYPTO_FUTURES') return futures(req);
    if (req.market === 'CRYPTO_SPOT') return spot(req);
    if (req.market === 'KR_STOCK' || req.market === 'US_STOCK') return stocks(req);
    throw new Error('SCANNER_POST_BARS_MARKET_UNSUPPORTED');
  };
}
