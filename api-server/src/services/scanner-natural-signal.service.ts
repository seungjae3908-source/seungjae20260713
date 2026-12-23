import { createHash } from 'node:crypto';
import {
  createImmutableSignalSnapshot,
  evaluateSignalOutcome,
  type SignalOutcomeBar,
  type SignalOutcomeUntradableTouch,
  type SignalPerformanceHorizon,
  type SignalSnapshot,
} from './signal-performance-learning.service';
import {
  buildPersistentSignalEvent,
  buildPersistentSignalOutcome,
  type PersistentSignalEvent,
  type PersistentSignalOutcome,
  type PersistentStrategyIdentity,
} from './signal-performance-persistence.service';

/**
 * P3-SIGNAL-EVAL-EVENT-PRODUCER — 스캐너 자연 후보 → 지속 signal-eval 이벤트/아웃컴.
 *
 * 원칙
 *  1. 스캐너 산출물에 있는 값만 쓴다. 없는 값은 null/UNKNOWN이며 추정·보간하지 않는다.
 *  2. 평가에 필요한 증거(진입가·손절가·목표가·확정 봉 시각)가 없는 후보는 이벤트화하지
 *     않고 사유와 함께 건너뛴다(MISSING을 성공/실패/0으로 바꾸지 않는다).
 *  3. signalId/outcomeId는 결정론적 해시다. 재실행·재시작 시 같은 id가 나오므로
 *     persistSignalEvent/persistSignalOutcome의 멱등 경로로 중복이 생기지 않는다.
 *  4. Outcome은 신호 시점에 만들지 않는다. 확정 봉 이후의 실제 시장 데이터와 평가 시각이
 *     있어야만 만들며, 사후 봉이 없으면 SCANNER_OUTCOME_WITHOUT_POST_SIGNAL_BARS로 거부한다.
 *  5. 비용 모델이 없으므로 netPnl/netReturnPercent는 null이다(수익성 주장 금지).
 */

export const SCANNER_SIGNAL_SOURCE = 'futures_scan_latest.json' as const;
export const SCANNER_STRATEGY_FAMILY = 'futures-scan-second-stage' as const;
export const SCANNER_COST_POLICY_VERSION = 'scanner-eval-cost-unmodeled-v1' as const;
export const SCANNER_EXECUTION_POLICY_VERSION = 'scanner-eval-signal-only-v1' as const;

const BAR_MS: Readonly<Record<string, number>> = {
  '1m': 60_000, '3m': 180_000, '5m': 300_000, '15m': 900_000, '30m': 1_800_000,
  '1h': 3_600_000, '2h': 7_200_000, '4h': 14_400_000, '6h': 21_600_000, '12h': 43_200_000, '1d': 86_400_000,
};

export function horizonOfGranularity(granularity: string): SignalPerformanceHorizon {
  if (granularity === '1d' || granularity === '12h' || granularity === '6h') return 'POSITION';
  if (granularity === '1m' || granularity === '3m' || granularity === '5m' || granularity === '15m') return 'SCALP';
  return 'SWING';
}

export function barDurationMs(granularity: string): number {
  const value = BAR_MS[granularity];
  if (!value) throw new Error('SCANNER_GRANULARITY_UNSUPPORTED');
  return value;
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function finitePositive(value: unknown): number | null {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : null;
}

function isoMs(value: unknown): string | null {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? new Date(numeric).toISOString() : null;
}

function sideOf(candidate: Record<string, unknown>): 'LONG' | 'SHORT' | null {
  const raw = String(candidate.signal ?? '');
  if (raw === 'SHORT' || raw.includes('SHORT')) return 'SHORT';
  if (raw === 'LONG' || raw.includes('LONG')) return 'LONG';
  return null;
}

/** 스캔 산출물의 실제 설정(게이트/방향 정책)으로 파라미터 해시를 만든다. */
export function scannerParameterHash(scan: Record<string, unknown>): string {
  return sha256Hex(canonical({
    granularity: scan.granularity ?? null,
    gatePolicy: scan.gatePolicy ?? null,
    directionPolicy: scan.directionPolicy ?? null,
    dataQuality: scan.dataQuality ?? null,
  }));
}

export function scannerSignalIdentity(scan: Record<string, unknown>, researchCodeSha: string): PersistentStrategyIdentity {
  // 영속 계약은 40자 SHA-1 길이의 코드 식별자를 요구한다. 스캐너 소스는 sha256(64자)로
  // 해시되므로 결정론적으로 앞 40자를 잘라 쓴다(임의 값 생성이 아니라 접두 절단).
  const normalized = typeof researchCodeSha === 'string' && /^[0-9a-f]{64}$/u.test(researchCodeSha)
    ? researchCodeSha.slice(0, 40)
    : researchCodeSha;
  if (typeof normalized !== 'string' || !/^[0-9a-f]{40}$/u.test(normalized)) throw new Error('SCANNER_RESEARCH_CODE_SHA_INVALID');
  const granularity = String(scan.granularity ?? '');
  barDurationMs(granularity);
  return {
    strategyFamily: SCANNER_STRATEGY_FAMILY,
    strategyVersion: granularity,
    parameterHash: scannerParameterHash(scan),
    researchCodeSha: normalized,
    costPolicyVersion: SCANNER_COST_POLICY_VERSION,
    executionPolicyVersion: SCANNER_EXECUTION_POLICY_VERSION,
  };
}

type ScannerCandidate = Record<string, unknown>;

export type ScannerSignalEvidence = Readonly<{
  side: 'LONG' | 'SHORT' | null;
  entryPrice: number | null;
  stopLoss: number | null;
  target1: number | null;
  signalTimestamp: string | null;
  dataTimestamp: string | null;
  missing: readonly string[];
  evaluable: boolean;
}>;

/** 후보 1건의 평가 증거 존재 여부(사유 어휘는 12차 signalEvaluability와 동일). */
export function scannerCandidateEvidence(candidate: ScannerCandidate, scannedAt: string | null): ScannerSignalEvidence {
  const missing: string[] = [];
  const side = sideOf(candidate);
  const entryPrice = finitePositive(candidate.entryRef);
  const stopLoss = finitePositive(candidate.stopRef);
  const target1 = finitePositive(candidate.targetRef);
  if (entryPrice == null) missing.push('ENTRY_PRICE_INVALID');
  if (candidate.stopRef == null) missing.push('STOP_LOSS_MISSING');
  else if (stopLoss == null) missing.push('STOP_LOSS_INVALID');
  if (candidate.targetRef == null) missing.push('TARGET1_MISSING');
  else if (target1 == null) missing.push('TARGET1_INVALID');
  const dataTimestamp = isoMs(candidate.lastBarTs ?? candidate.barTs);
  if (typeof scannedAt !== 'string' || !Number.isFinite(Date.parse(scannedAt))) missing.push('SIGNAL_TIMESTAMP_INVALID');
  if (dataTimestamp == null) missing.push('DATA_TIMESTAMP_INVALID');
  return Object.freeze({
    side, entryPrice, stopLoss, target1,
    signalTimestamp: typeof scannedAt === 'string' ? scannedAt : null,
    dataTimestamp,
    missing: Object.freeze(missing),
    evaluable: missing.length === 0,
  });
}

/** 결정론적 signalId — 같은 후보(심볼·확정봉·방향·가격·목표)는 언제나 같은 id. */
export function scannerSignalId(candidate: ScannerCandidate, granularity: string): string {
  const evidence = scannerCandidateEvidence(candidate, '1970-01-01T00:00:00.000Z');
  const key = [
    String(candidate.symbol ?? ''),
    String(candidate.barTs ?? candidate.lastBarTs ?? ''),
    evidence.side ?? 'NONE',
    granularity,
    String(evidence.entryPrice ?? ''),
    String(evidence.stopLoss ?? ''),
    String(evidence.target1 ?? ''),
  ].join('|');
  return `scan-${sha256Hex(key).slice(0, 32)}`;
}

export type ScannerSignalEventPlan = Readonly<{
  events: readonly PersistentSignalEvent[];
  skipped: readonly Readonly<{ symbol: string; missing: readonly string[] }>[];
}>;

/**
 * 스캔 산출물 → 지속 이벤트 계획.
 * 결측 후보는 이벤트가 되지 않고 사유만 집계된다. 중복 후보는 signalId로 접힌다.
 */
export function planScannerSignalEvents(input: {
  scan: Record<string, unknown>;
  ownerId: string;
  createdAtIso: string;
  researchCodeSha: string;
}): ScannerSignalEventPlan {
  const { scan, ownerId, createdAtIso, researchCodeSha } = input;
  if (typeof ownerId !== 'string' || !ownerId.trim()) throw new Error('SCANNER_EVENT_OWNER_REQUIRED');
  const scannedAt = typeof scan.scannedAt === 'string' ? scan.scannedAt : null;
  const granularity = String(scan.granularity ?? '');
  const identity = scannerSignalIdentity(scan, researchCodeSha);
  const horizon = horizonOfGranularity(granularity);
  const events: PersistentSignalEvent[] = [];
  const skipped: Array<{ symbol: string; missing: readonly string[] }> = [];
  const seen = new Set<string>();

  for (const raw of Array.isArray(scan.candidates) ? scan.candidates as ScannerCandidate[] : []) {
    const evidence = scannerCandidateEvidence(raw, scannedAt);
    const symbol = String(raw.symbol ?? '');
    if (!evidence.evaluable) {
      skipped.push(Object.freeze({ symbol, missing: evidence.missing }));
      continue;
    }
    const signalId = scannerSignalId(raw, granularity);
    if (seen.has(signalId)) continue; // 같은 확정봉·같은 후보의 재기록 방지
    seen.add(signalId);
    const signalTimestamp = evidence.signalTimestamp!;
    const dataTimestamp = evidence.dataTimestamp!;
    if (Date.parse(dataTimestamp) > Date.parse(signalTimestamp)) throw new Error('SCANNER_SIGNAL_DATA_AFTER_SIGNAL');
    const entryPrice = evidence.entryPrice!;
    const stopLoss = evidence.stopLoss!;
    const target1 = evidence.target1!;
    const riskReward = entryPrice > stopLoss
      ? Number(((target1 - entryPrice) / (entryPrice - stopLoss)).toFixed(4))
      : null;
    const snapshot = createImmutableSignalSnapshot({
      signalId,
      timestamp: signalTimestamp,
      market: 'CRYPTO_FUTURES',
      symbol,
      symbolName: null,
      strategyHorizon: horizon,
      direction: evidence.side!,
      signalScore: Number(raw.score ?? 0) || 0,
      displayConfidence: null,
      referencePrice: entryPrice,
      entryPrice,
      stopLoss,
      target1,
      target2: null,
      riskReward,
      timeframes: [granularity],
      strategyProfileVersion: `${SCANNER_STRATEGY_FAMILY}:${granularity}`,
      // 스캐너가 실제로 계산한 지표만 옮긴다(없는 지표는 만들지 않는다).
      indicatorSnapshot: Object.fromEntries(
        ['ema20', 'emaSlopePct', 'adx', 'longScore', 'shortScore', 'margin', 'grade']
          .filter((key) => raw[key] != null)
          .map((key) => [key, raw[key]]),
      ),
      indicatorScores: {
        adx: typeof raw.adx === 'number' ? raw.adx : null,
        emaSlopePct: typeof raw.emaSlopePct === 'number' ? raw.emaSlopePct : null,
        longScore: typeof raw.longScore === 'number' ? raw.longScore : null,
        shortScore: typeof raw.shortScore === 'number' ? raw.shortScore : null,
      },
      patternSnapshot: Array.isArray(raw.tags) ? { tags: raw.tags } : {},
      volumeContext: {},
      volatilityContext: Object.fromEntries(
        ['stopDistPct', 'targetPct'].filter((key) => raw[key] != null).map((key) => [key, raw[key]]),
      ),
      trendContext: Object.fromEntries(
        ['grade', 'signal'].filter((key) => raw[key] != null).map((key) => [key, raw[key]]),
      ),
      // 스캐너는 시장 국면을 산출하지 않는다(regimeFilter 'off') → UNKNOWN으로 정직하게 남긴다.
      marketRegime: 'UNKNOWN',
      liquidityContext: {},
      aiValidatorResult: null,
      riskEngineResult: Object.fromEntries(
        ['score', 'grade', 'stopDistPct', 'targetPct'].filter((key) => raw[key] != null).map((key) => [key, raw[key]]),
      ),
      dataProvenance: [SCANNER_SIGNAL_SOURCE, 'BITGET_PUBLIC'],
      dataTimestamp,
    } as any);
    events.push(buildPersistentSignalEvent({
      ownerId,
      signalId,
      snapshot,
      identity,
      featureCutoffTimestamp: dataTimestamp,
      profitFirstEvidence: null,
      dataHealth: {
        scanner: SCANNER_SIGNAL_SOURCE,
        stale: (raw.dataQuality as Record<string, unknown> | undefined)?.stale ?? null,
        closedBars: (raw.dataQuality as Record<string, unknown> | undefined)?.closedBars ?? null,
      },
      providerProvenance: [SCANNER_SIGNAL_SOURCE, 'BITGET_PUBLIC'],
      createdAt: createdAtIso,
    }));
  }
  return Object.freeze({ events: Object.freeze(events), skipped: Object.freeze(skipped) });
}

/**
 * 사후 확정 — 확정 봉 이후의 실제 시장 데이터가 있어야만 Outcome을 만든다.
 * 신호 시점·미래 봉·역전 시각은 evaluateSignalOutcome과 buildPersistentSignalOutcome이 거부한다.
 */
/**
 * 25차 — 거래량 근거로 확정하지 않은 접촉을 outcome 영속 스키마 변경 없이 배치 리포트로 노출한다.
 * (PersistentSignalOutcome 스키마를 바꾸면 18차 저장 Outcome과의 바이트 비교가 깨진다.)
 */
export type ScannerOutcomeVolumeEvidence = Readonly<{
  policy: 'BAR_VOLUME_STATE_APPLIED' | 'NO_VOLUME_EVIDENCE';
  zeroVolumeBarsSkipped: number;
  unverifiedVolumeBarsSkipped: number;
  untradableTouches: readonly SignalOutcomeUntradableTouch[];
  decisiveVolumeState: string | null;
  barsEvaluatedAfterUntradable: number;
  untradableOppositeBarrierTouch: boolean;
  targetBeforeStop: boolean | null;
  reasonCodes: readonly string[];
}>;

export function buildScannerSignalOutcome(input: {
  event: PersistentSignalEvent;
  bars: readonly SignalOutcomeBar[];
  evaluatedAtIso: string;
  ownerId: string;
  resolutionSource?: string;
}): PersistentSignalOutcome {
  return buildScannerSignalOutcomeWithEvidence(input).outcome;
}

export function buildScannerSignalOutcomeWithEvidence(input: {
  event: PersistentSignalEvent;
  bars: readonly SignalOutcomeBar[];
  evaluatedAtIso: string;
  ownerId: string;
  resolutionSource?: string;
}): { outcome: PersistentSignalOutcome; volumeEvidence: ScannerOutcomeVolumeEvidence } {
  const { event, bars, evaluatedAtIso, ownerId } = input;
  const granularity = event.identity.strategyVersion;
  const barMs = barDurationMs(granularity);
  const floorMs = Math.max(Date.parse(event.snapshot.timestamp), Date.parse(event.snapshot.dataTimestamp));
  const evaluatedMs = Date.parse(evaluatedAtIso);
  if (!Number.isFinite(evaluatedMs)) throw new Error('SCANNER_OUTCOME_EVALUATED_AT_INVALID');
  if (evaluatedMs < floorMs + barMs) throw new Error('SCANNER_OUTCOME_EVALUATED_BEFORE_FIRST_CLOSED_BAR');

  const usable = bars
    .map((bar) => ({ bar, ms: Date.parse(bar.timestamp) }))
    .filter((row) => Number.isFinite(row.ms) && row.ms > floorMs && row.ms <= evaluatedMs)
    .sort((left, right) => left.ms - right.ms);
  if (!usable.length) throw new Error('SCANNER_OUTCOME_WITHOUT_POST_SIGNAL_BARS');

  const evaluation = evaluateSignalOutcome({
    snapshot: event.snapshot as SignalSnapshot,
    bars,
    evaluationHorizon: granularity,
    evaluatedAt: evaluatedAtIso,
    // 목표/손절이 정의된 스캐너 신호는 미결일 때 종가 표류를 WIN으로 승격하지 않는다.
    // 결정적 히트가 없으면 EXPIRED(시간 만료)로 남긴다.
    expiredWhenNoDecisiveHit: true,
  });
  if (evaluation.usableBars === 0) throw new Error('SCANNER_OUTCOME_WITHOUT_POST_SIGNAL_BARS');

  const entryTime = new Date(usable[0]!.ms).toISOString();
  const exitTime = new Date(usable[usable.length - 1]!.ms).toISOString();
  const decisive = evaluation.target1Hit !== evaluation.stopLossHit;
  // 같은 봉에서 목표와 손절이 동시에 닿은 경우(보수적 손절 처리)는 순서를 알 수 없으므로 null.
  // 25차 — 비확정(ZERO/NULL/MISSING) 봉이 반대편 배리어를 건드렸다면 목표/손절 순서를 알 수 없다.
  const targetBeforeStop = evaluation.conservativeIntrabarConflict || evaluation.untradableOppositeBarrierTouch
    ? null
    : decisive ? evaluation.target1Hit : null;
  const grossReturnPercent = evaluation.returnPercent;
  const outcome = buildPersistentSignalOutcome({
    ownerId,
    outcomeId: `scan-outcome:${event.signalId}`,
    signalId: event.signalId,
    source: 'SHADOW',
    outcome: evaluation.outcome,
    entryTime,
    exitTime,
    resolvedAt: evaluatedAtIso,
    resolutionSource: input.resolutionSource ?? 'FUTURES_SCAN_POST_BARS',
    mfePercent: evaluation.mfePercent,
    maePercent: evaluation.maePercent,
    targetBeforeStop,
    // 수량·비용 모델이 없으므로 금액 손익과 순수익률은 만들지 않는다.
    grossPnl: null,
    totalCost: null,
    netPnl: null,
    grossReturnPercent,
    netReturnPercent: null,
    holdingDurationMs: usable[usable.length - 1]!.ms - usable[0]!.ms,
  }, event);

  const reasonCodes: string[] = [];
  if ((evaluation.zeroVolumeBarsSkipped ?? 0) > 0) reasonCodes.push('ZERO_VOLUME_BAR_TOUCH_SKIPPED');
  if ((evaluation.unverifiedVolumeBarsSkipped ?? 0) > 0) reasonCodes.push('UNVERIFIED_VOLUME_BAR_SKIPPED');
  if (evaluation.untradableOppositeBarrierTouch) reasonCodes.push('TARGET_BEFORE_STOP_UNKNOWN_VOLUME_ORDER');
  const volumeEvidence: ScannerOutcomeVolumeEvidence = Object.freeze({
    policy: evaluation.volumeStatePolicy ?? 'NO_VOLUME_EVIDENCE',
    zeroVolumeBarsSkipped: evaluation.zeroVolumeBarsSkipped ?? 0,
    unverifiedVolumeBarsSkipped: evaluation.unverifiedVolumeBarsSkipped ?? 0,
    untradableTouches: Object.freeze([...(evaluation.untradableTouches ?? [])]),
    decisiveVolumeState: evaluation.decisiveVolumeState ?? null,
    barsEvaluatedAfterUntradable: evaluation.barsEvaluatedAfterUntradable ?? 0,
    untradableOppositeBarrierTouch: evaluation.untradableOppositeBarrierTouch === true,
    targetBeforeStop,
    reasonCodes: Object.freeze(reasonCodes),
  });
  return { outcome, volumeEvidence };
}
