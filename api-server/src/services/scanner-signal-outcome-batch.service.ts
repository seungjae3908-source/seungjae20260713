import type { SignalOutcomeBar } from './signal-performance-learning.service';
import { buildScannerSignalOutcomeWithEvidence, type ScannerSignalEvidence } from './scanner-natural-signal.service';
import {
  persistSignalOutcome,
  type PersistentSignalEvent,
  type PersistentSignalOutcome,
  type SignalPerformanceRepository,
} from './signal-performance-persistence.service';

/**
 * P3-SIGNAL-EVAL-OUTCOME-BATCH — 사후 Outcome 배치 평가·기록.
 *
 * 15차 계약을 그대로 지킨다:
 *  - 확정봉 이후 실제 사후 봉이 있어야만 확정(조기 확정 금지)
 *  - 미결은 EXPIRED(종가 표류를 WIN으로 승격하지 않음)
 *  - 비용/수량 모델 부재 → grossPnl·totalCost·netPnl·netReturnPercent = null
 *  - outcomeId = scan-outcome:<signalId> (신호당 1건)
 *
 * 배치 불변식:
 *  - 재실행해도 중복 생성 없음(이미 확정된 Outcome은 그대로 ALREADY_RESOLVED)
 *  - 이미 확정된 Outcome을 덮어쓰지 않음. 재평가 결과가 다르면 CONFLICT로 남기고 원본 보존
 *  - 입력 전체 = 고유 이벤트 + 중복 이벤트, 고유 이벤트 = 확정+기존확정+미결+결측+충돌+오류
 *    (실패·누락이 조용히 사라지지 않는다)
 *  - 같은 signalId인데 내용이 다른 중복은 조용히 접지 않고 CONFLICT(DUPLICATE_EVENT_DIFFERS)로
 *    드러낸다. 첫 인스턴스만 평가하므로 표본은 늘지 않지만, 식별자 불일치는 숨기지 않는다.
 *  - 승률·수익성은 이 배치의 산출물이 아니다(리포트에 그런 필드를 만들지 않는다)
 */

export type ScannerBatchItemStatus = 'RESOLVED' | 'ALREADY_RESOLVED' | 'PENDING' | 'MISSING' | 'CONFLICT' | 'ERROR';

export type ScannerBatchItem = Readonly<{
  signalId: string;
  symbol: string;
  status: ScannerBatchItemStatus;
  code: string | null;
  reasons: readonly string[];
}>;

export type ScannerOutcomeBatchReport = Readonly<{
  ownerId: string;
  evaluatedAtIso: string;
  inputEvents: number;
  duplicateEvents: number;
  duplicateConflicts: number;
  uniqueEvents: number;
  resolved: number;
  alreadyResolved: number;
  pending: number;
  missing: number;
  conflicts: number;
  errors: number;
  accountedEvents: number;
  accountingIdentityHolds: boolean;
  items: readonly ScannerBatchItem[];
  executionAuthority: 'NONE';
  profitabilityClaimed: false;
}>;

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as Record<string, unknown>).sort().map((key) => `${JSON.stringify(key)}:${stable((value as Record<string, unknown>)[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function evidenceOf(event: PersistentSignalEvent): ScannerSignalEvidence {
  const snapshot = event.snapshot;
  const missing: string[] = [];
  const entry = Number(snapshot.entryPrice);
  if (!Number.isFinite(entry) || entry <= 0) missing.push('ENTRY_PRICE_INVALID');
  if (snapshot.stopLoss == null) missing.push('STOP_LOSS_MISSING');
  else if (!Number.isFinite(snapshot.stopLoss) || snapshot.stopLoss <= 0) missing.push('STOP_LOSS_INVALID');
  if (snapshot.target1 == null) missing.push('TARGET1_MISSING');
  else if (!Number.isFinite(snapshot.target1) || snapshot.target1 <= 0) missing.push('TARGET1_INVALID');
  if (!Number.isFinite(Date.parse(snapshot.timestamp))) missing.push('SIGNAL_TIMESTAMP_INVALID');
  if (!Number.isFinite(Date.parse(snapshot.dataTimestamp))) missing.push('DATA_TIMESTAMP_INVALID');
  if (!Number.isFinite(Date.parse(event.featureCutoffTimestamp))) missing.push('FEATURE_CUTOFF_INVALID');
  return Object.freeze({
    side: snapshot.direction === 'SELL' || snapshot.direction === 'SHORT' ? 'SHORT' : 'LONG',
    entryPrice: Number.isFinite(entry) ? entry : null,
    stopLoss: snapshot.stopLoss,
    target1: snapshot.target1,
    signalTimestamp: snapshot.timestamp,
    dataTimestamp: snapshot.dataTimestamp,
    missing: Object.freeze(missing),
    evaluable: missing.length === 0,
  });
}

export function scannerEventEvidence(event: PersistentSignalEvent): ScannerSignalEvidence {
  return evidenceOf(event);
}

/** 신호당 Outcome id — 재평가가 표본을 늘리지 못하게 고정한다. */
export function scannerOutcomeId(event: PersistentSignalEvent): string {
  return `scan-outcome:${event.signalId}`;
}

const CODE_OF_ERROR: Record<string, string> = {
  SCANNER_OUTCOME_EVALUATED_BEFORE_FIRST_CLOSED_BAR: 'NOT_YET_CLOSED',
  SCANNER_OUTCOME_WITHOUT_POST_SIGNAL_BARS: 'NO_POST_SIGNAL_BARS',
  SCANNER_OUTCOME_EVALUATED_AT_INVALID: 'EVALUATED_AT_INVALID',
};

export async function runScannerOutcomeBatch(input: {
  repository: SignalPerformanceRepository;
  ownerId: string;
  events: readonly PersistentSignalEvent[];
  barsFor: (event: PersistentSignalEvent) => readonly SignalOutcomeBar[];
  evaluatedAtIso: string;
  resolutionSource?: string;
  now?: () => string;
}): Promise<ScannerOutcomeBatchReport> {
  const { repository, ownerId, events, barsFor, evaluatedAtIso } = input;
  if (typeof ownerId !== 'string' || !ownerId.trim()) throw new Error('SCANNER_BATCH_OWNER_REQUIRED');
  if (!Number.isFinite(Date.parse(evaluatedAtIso))) throw new Error('SCANNER_BATCH_EVALUATED_AT_INVALID');

  const kept = new Map<string, PersistentSignalEvent>();
  const unique: PersistentSignalEvent[] = [];
  const duplicateConflicts: ScannerBatchItem[] = [];
  let duplicateEvents = 0;
  for (const event of events) {
    const first = kept.get(event.signalId);
    if (!first) {
      kept.set(event.signalId, event);
      unique.push(event);
      continue;
    }
    duplicateEvents += 1;
    if (stable(first) !== stable(event)) {
      // 같은 signalId인데 내용이 다르다 — 영속 계층이라면 IDENTITY_CONFLICT다. 접어버리면
      // 식별자 드리프트가 조용히 사라지므로 충돌로 보고하고 첫 인스턴스만 평가한다.
      duplicateConflicts.push({
        signalId: event.signalId, symbol: event.snapshot.symbol,
        status: 'CONFLICT', code: 'DUPLICATE_EVENT_DIFFERS', reasons: [],
      });
    }
  }

  const items: ScannerBatchItem[] = [];
  for (const event of unique) {
    const symbol = event.snapshot.symbol;
    // 소유자 불일치는 증거 유무보다 먼저 막는다(다른 사용자의 이벤트를 평가하지 않는다).
    if (event.ownerId !== ownerId) {
      items.push({ signalId: event.signalId, symbol, status: 'ERROR', code: 'OWNER_MISMATCH', reasons: [] });
      continue;
    }
    const evidence = evidenceOf(event);
    if (!evidence.evaluable) {
      items.push({ signalId: event.signalId, symbol, status: 'MISSING', code: 'EVIDENCE_INCOMPLETE', reasons: evidence.missing });
      continue;
    }

    const outcomeId = scannerOutcomeId(event);
    let built: PersistentSignalOutcome;
    // 25차 — ZERO/NULL/MISSING 봉으로 확정하지 않은 접촉 근거를 배치 리포트에 남긴다.
    let volumeReasons: readonly string[] = [];
    try {
      const evaluated = buildScannerSignalOutcomeWithEvidence({
        event,
        bars: barsFor(event),
        evaluatedAtIso,
        ownerId,
        resolutionSource: input.resolutionSource,
      });
      built = evaluated.outcome;
      volumeReasons = evaluated.volumeEvidence.reasonCodes;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = CODE_OF_ERROR[message];
      if (code) {
        // 아직 확정할 수 없음(사후 봉 없음/평가 시각 이전) — 오류가 아니라 미결이다.
        items.push({ signalId: event.signalId, symbol, status: 'PENDING', code, reasons: [] });
      } else {
        items.push({ signalId: event.signalId, symbol, status: 'ERROR', code: message, reasons: [] });
      }
      continue;
    }

    const existing = await repository.getOutcome(ownerId, outcomeId);
    if (existing) {
      const unchanged = stable(existing) === stable(built);
      items.push({
        signalId: event.signalId, symbol,
        status: unchanged ? 'ALREADY_RESOLVED' : 'CONFLICT',
        code: unchanged ? null : 'EXISTING_OUTCOME_DIFFERS',
        reasons: volumeReasons,
      });
      continue;
    }

    try {
      const result = await persistSignalOutcome(repository, built);
      items.push({
        signalId: event.signalId, symbol,
        status: result.inserted ? 'RESOLVED' : 'ALREADY_RESOLVED',
        code: null,
        reasons: volumeReasons,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      items.push({
        signalId: event.signalId, symbol,
        status: message === 'SIGNAL_OUTCOME_IDENTITY_CONFLICT' ? 'CONFLICT' : 'ERROR',
        code: message,
        reasons: [],
      });
    }
  }

  // 중복 충돌도 항목으로 남긴다(조용한 소실 방지). 표본으로는 세지 않는다.
  items.push(...duplicateConflicts);

  const count = (status: ScannerBatchItemStatus) => items.filter((item) => item.status === status).length;
  const resolved = count('RESOLVED');
  const alreadyResolved = count('ALREADY_RESOLVED');
  const pending = count('PENDING');
  const missing = count('MISSING');
  const conflicts = count('CONFLICT');
  const errors = count('ERROR');
  const accountedEvents = resolved + alreadyResolved + pending + missing + conflicts + errors;
  return Object.freeze({
    ownerId,
    evaluatedAtIso,
    inputEvents: events.length,
    duplicateEvents,
    duplicateConflicts: duplicateConflicts.length,
    uniqueEvents: unique.length,
    resolved,
    alreadyResolved,
    pending,
    missing,
    conflicts,
    errors,
    accountedEvents,
    accountingIdentityHolds:
      accountedEvents === unique.length + duplicateConflicts.length
      && items.length === accountedEvents
      && unique.length + duplicateEvents === events.length,
    items: Object.freeze(items),
    executionAuthority: 'NONE' as const,
    profitabilityClaimed: false as const,
  });
}
