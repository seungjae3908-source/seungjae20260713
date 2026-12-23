import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  planScannerSignalEvents,
  type ScannerSignalEvidence,
} from './scanner-natural-signal.service';
import {
  runScannerOutcomeBatch,
  scannerEventEvidence,
  scannerOutcomeId,
} from './scanner-signal-outcome-batch.service';
import {
  persistSignalEvent,
  persistSignalOutcome,
  type PersistentSignalEvent,
  type PersistentSignalOutcome,
  type SignalPerformanceRepository,
} from './signal-performance-persistence.service';

class MemoryRepository implements SignalPerformanceRepository {
  signals = new Map<string, PersistentSignalEvent>();
  outcomes = new Map<string, PersistentSignalOutcome>();
  async getSignal(owner: string, id: string) { return this.signals.get(`${owner}:${id}`) ?? null; }
  async insertSignal(value: PersistentSignalEvent) { this.signals.set(`${value.ownerId}:${value.signalId}`, value); }
  async getOutcome(owner: string, id: string) { return this.outcomes.get(`${owner}:${id}`) ?? null; }
  async insertOutcome(value: PersistentSignalOutcome) { this.outcomes.set(`${value.ownerId}:${value.outcomeId}`, value); }
  async listSignals(owner: string) { return [...this.signals.entries()].filter(([k]) => k.startsWith(`${owner}:`)).map(([, v]) => v); }
  async listOutcomes(owner: string) { return [...this.outcomes.entries()].filter(([k]) => k.startsWith(`${owner}:`)).map(([, v]) => v); }
}

/**
 * 첫 조회만 null을 돌려주는 저장소 — 배치의 '기존 Outcome 조회'가 낡은 캐시였을 때
 * persistSignalOutcome의 IDENTITY_CONFLICT 경로가 어떻게 보고되는지 확인하기 위한 것.
 */
class StaleOutcomeRepository extends MemoryRepository {
  private stale = true;
  async getOutcome(owner: string, id: string): Promise<PersistentSignalOutcome | null> {
    if (this.stale) { this.stale = false; return null; }
    return super.getOutcome(owner, id);
  }
}

const CODE_SHA = 'e2194b3f82394c10a0d7b239e48b8c82a19b0b1e0b8636c083b7dbc6ba66b873';
const SCANNED_AT = '2026-12-02T15:30:00.000Z';
const DATA_AT = '2026-12-02T15:15:00.000Z';
const EVALUATED_AT = '2026-12-02T16:15:00.000Z';

const longCandidate = {
  symbol: 'MEMEUSDT', signal: 'LONG_CANDIDATE', grade: 'A', score: 80,
  entryRef: 100, stopRef: 95, stopDistPct: 5, targetPct: 5, targetRef: 105,
  barTs: Date.parse(DATA_AT), lastBarTs: Date.parse(DATA_AT),
  ema20: 98.5, emaSlopePct: 6.1, adx: 61, longScore: 80, shortScore: 50, margin: 30,
  tags: ['DROP_9.6%', 'NEG_VOL'], dataQuality: { ageBars: 0.9, stale: false, closedBars: 59 },
};
const secondCandidate = { ...longCandidate, symbol: 'ALTUSDT', entryRef: 50, stopRef: 47.5, targetRef: 52.5 };

function scanOf(candidates: unknown[]) {
  return {
    scannedAt: SCANNED_AT, granularity: '15m', scannedCount: 46, candidates,
    gatePolicy: { directionMargin: 0, confirmBars: 1, regimeFilter: 'off', adxMin: 18 },
    directionPolicy: { longOnly: false, allowShort: true, shortMinScore: null, maxCandidates: 10 },
    dataQuality: { staleBars: 2, fetchTimeoutMs: 3500, fetchRetry: 2, fetchGapMs: 80 },
  };
}

function planEvents(candidates: unknown[] = [longCandidate, secondCandidate]) {
  return planScannerSignalEvents({
    scan: scanOf(candidates), ownerId: 'user-a', createdAtIso: SCANNED_AT, researchCodeSha: CODE_SHA,
  });
}

function bar(timestamp: string, high: number, low: number) {
  return { timestamp, high, low, close: (high + low) / 2 };
}

/** 목표 도달(WIN) — 15:45 관망, 16:00 목표 105 초과. */
const WIN_BARS = [bar('2026-12-02T15:45:00.000Z', 104, 99), bar('2026-12-02T16:00:00.000Z', 106, 101)];
/** 손절 도달(LOSS) — 15:45 손절 95 이탈. */
const LOSS_BARS = [bar('2026-12-02T15:45:00.000Z', 101, 94)];
/** 아무 것도 닿지 않음 → EXPIRED(종가 표류를 WIN으로 승격하지 않는다). */
const DRIFT_BARS = [bar('2026-12-02T15:45:00.000Z', 104, 99)];

async function seeded(candidates: unknown[] = [longCandidate, secondCandidate]) {
  const repo = new MemoryRepository();
  const { events } = planEvents(candidates);
  for (const event of events) await persistSignalEvent(repo, event);
  return { repo, events };
}

describe('scanner post-signal outcome batch (P3-SIGNAL-EVAL-OUTCOME-BATCH)', () => {
  it('resolves a batch once and reports a re-run as ALREADY_RESOLVED without duplicating outcomes', async () => {
    const { repo, events } = await seeded([longCandidate]);
    const barsFor = () => WIN_BARS;
    const first = await runScannerOutcomeBatch({ repository: repo, ownerId: 'user-a', events, barsFor, evaluatedAtIso: EVALUATED_AT });
    assert.equal(first.resolved, 1);
    assert.equal(first.items[0]!.status, 'RESOLVED');
    const stored = await repo.getOutcome('user-a', scannerOutcomeId(events[0]!));
    assert.ok(stored, 'the outcome must be written exactly once');
    assert.equal(stored!.outcome, 'WIN');

    const second = await runScannerOutcomeBatch({ repository: repo, ownerId: 'user-a', events, barsFor, evaluatedAtIso: EVALUATED_AT });
    assert.equal(second.resolved, 0, 'a re-run must not create a second outcome');
    assert.equal(second.alreadyResolved, 1);
    assert.equal(second.items[0]!.status, 'ALREADY_RESOLVED');
    assert.equal((await repo.listOutcomes('user-a')).length, 1);
    assert.deepEqual(await repo.getOutcome('user-a', scannerOutcomeId(events[0]!)), stored, 'the stored outcome must be untouched');
  });

  it('pauses events without post-signal bars, then completes on re-run without damaging resolved outcomes', async () => {
    const { repo, events } = await seeded([longCandidate, secondCandidate]);
    const [firstEvent, secondEvent] = events;
    assert.ok(firstEvent && secondEvent);

    // 1회차: 첫 이벤트는 사후 봉이 있고, 두 번째는 아직 확정 봉이 없다 → 부분 실패.
    const partial = await runScannerOutcomeBatch({
      repository: repo, ownerId: 'user-a', events,
      barsFor: (event) => (event.signalId === firstEvent.signalId ? WIN_BARS : []),
      evaluatedAtIso: EVALUATED_AT,
    });
    assert.deepEqual(
      [partial.resolved, partial.pending, partial.alreadyResolved, partial.conflicts, partial.errors, partial.missing],
      [1, 1, 0, 0, 0, 0],
    );
    const pendingItem = partial.items.find((item) => item.signalId === secondEvent.signalId)!;
    assert.equal(pendingItem.status, 'PENDING');
    assert.equal(pendingItem.code, 'NO_POST_SIGNAL_BARS', 'missing evidence is a pending state, not a failure or a zero sample');
    const firstStored = await repo.getOutcome('user-a', scannerOutcomeId(firstEvent));
    assert.ok(firstStored);

    // 2회차: 두 번째 이벤트에 실제 봉이 생겼다 → 나머지만 확정, 첫 번째는 보존.
    const completed = await runScannerOutcomeBatch({
      repository: repo, ownerId: 'user-a', events, barsFor: () => WIN_BARS, evaluatedAtIso: EVALUATED_AT,
    });
    assert.deepEqual(
      [completed.resolved, completed.alreadyResolved, completed.pending, completed.conflicts, completed.errors],
      [1, 1, 0, 0, 0],
    );
    assert.equal(completed.accountedEvents, 2);
    assert.equal(completed.accountingIdentityHolds, true);
    assert.deepEqual(
      await repo.getOutcome('user-a', scannerOutcomeId(firstEvent)),
      firstStored,
      'a partial failure and re-run must never overwrite an already-resolved outcome',
    );
    assert.equal((await repo.getOutcome('user-a', scannerOutcomeId(secondEvent)))!.outcome, 'WIN');
  });

  it('refuses to resolve anything before the first closed bar and keeps it pending', async () => {
    const { repo, events } = await seeded([longCandidate]);
    const report = await runScannerOutcomeBatch({
      repository: repo, ownerId: 'user-a', events, barsFor: () => WIN_BARS,
      evaluatedAtIso: '2026-12-02T15:20:00.000Z', // 확정 봉(15:15) + 15m 이전
    });
    assert.equal(report.pending, 1);
    assert.equal(report.items[0]!.code, 'NOT_YET_CLOSED');
    assert.equal((await repo.listOutcomes('user-a')).length, 0, 'no early outcome may be written');
  });

  it('keeps the accounting identity when the same event is fed twice', async () => {
    const { repo, events } = await seeded([longCandidate, secondCandidate]);
    const duplicated = [events[0]!, events[0]!, events[1]!, events[1]!, events[1]!];
    const report = await runScannerOutcomeBatch({
      repository: repo, ownerId: 'user-a', events: duplicated, barsFor: () => WIN_BARS, evaluatedAtIso: EVALUATED_AT,
    });
    assert.deepEqual([report.inputEvents, report.duplicateEvents, report.duplicateConflicts, report.uniqueEvents], [5, 3, 0, 2]);
    assert.equal(report.uniqueEvents + report.duplicateEvents, report.inputEvents);
    assert.equal(report.accountedEvents, report.uniqueEvents);
    assert.equal(report.items.length, report.uniqueEvents);
    assert.equal(report.accountingIdentityHolds, true);
    assert.equal(report.resolved, 2);
    assert.equal((await repo.listOutcomes('user-a')).length, 2, 'duplicates never multiply samples');
  });

  it('does not silently fold duplicate signalIds whose payload drifted, and never evaluates them twice', async () => {
    const { repo, events } = await seeded([longCandidate]);
    const base = events[0]!;
    // 같은 signalId지만 스캔 시각(createdAt)이 다른 재게시 — 영속 계층에서는 IDENTITY_CONFLICT다.
    const drifted: PersistentSignalEvent = { ...base, createdAt: '2026-12-02T15:35:00.000Z' };
    assert.equal(drifted.signalId, base.signalId);
    assert.notDeepEqual(drifted, base);

    const report = await runScannerOutcomeBatch({
      repository: repo, ownerId: 'user-a', events: [base, drifted], barsFor: () => WIN_BARS, evaluatedAtIso: EVALUATED_AT,
    });
    assert.deepEqual([report.inputEvents, report.uniqueEvents, report.duplicateEvents, report.duplicateConflicts], [2, 1, 1, 1]);
    assert.equal(report.resolved, 1, 'only the first instance is evaluated — no sample inflation');
    const conflict = report.items.find((item) => item.code === 'DUPLICATE_EVENT_DIFFERS')!;
    assert.ok(conflict, 'a drifted duplicate must be visible, not silently swallowed');
    assert.equal(conflict.status, 'CONFLICT');
    assert.equal(report.conflicts, 1);
    assert.equal(report.accountedEvents, 2);
    assert.equal(report.accountingIdentityHolds, true);
    assert.equal((await repo.listOutcomes('user-a')).length, 1);
  });

  it('surfaces incomplete evidence as MISSING with reasons instead of dropping it silently', async () => {
    const { repo, events } = await seeded([longCandidate]);
    const broken: PersistentSignalEvent = {
      ...events[0]!,
      signalId: 'scan-missing-target',
      snapshot: { ...events[0]!.snapshot, target1: null },
    };
    const report = await runScannerOutcomeBatch({
      repository: repo, ownerId: 'user-a', events: [broken, events[0]!], barsFor: () => WIN_BARS, evaluatedAtIso: EVALUATED_AT,
    });
    assert.equal(report.missing, 1);
    assert.equal(report.resolved, 1);
    const missingItem = report.items.find((item) => item.signalId === 'scan-missing-target')!;
    assert.equal(missingItem.status, 'MISSING');
    assert.equal(missingItem.code, 'EVIDENCE_INCOMPLETE');
    assert.deepEqual([...missingItem.reasons], ['TARGET1_MISSING']);
    assert.equal(report.accountedEvents, 2, 'a MISSING sample still counts in the totals');
  });

  it('rejects an event owned by another user as an explicit error, not a silent skip', async () => {
    const { repo, events } = await seeded([longCandidate, secondCandidate]);
    const foreign: PersistentSignalEvent = { ...events[1]!, ownerId: 'user-b' };
    const report = await runScannerOutcomeBatch({
      repository: repo, ownerId: 'user-a', events: [events[0]!, foreign], barsFor: () => WIN_BARS, evaluatedAtIso: EVALUATED_AT,
    });
    assert.equal(report.errors, 1);
    assert.equal(report.resolved, 1);
    const item = report.items.find((row) => row.signalId === foreign.signalId && row.status === 'ERROR')!;
    assert.equal(item.code, 'OWNER_MISMATCH');
    assert.equal((await repo.listOutcomes('user-b')).length, 0);
  });

  it('never overwrites a different existing outcome: it reports CONFLICT and keeps the original', async () => {
    const { repo, events } = await seeded([longCandidate]);
    const first = await runScannerOutcomeBatch({ repository: repo, ownerId: 'user-a', events, barsFor: () => WIN_BARS, evaluatedAtIso: EVALUATED_AT });
    assert.equal(first.resolved, 1);
    const original = await repo.getOutcome('user-a', scannerOutcomeId(events[0]!));
    assert.equal(original!.outcome, 'WIN');

    // 같은 신호를 다른 사후 봉으로 재평가하면 결과가 뒤집힌다 → 덮어쓰지 않고 충돌로 남긴다.
    const second = await runScannerOutcomeBatch({ repository: repo, ownerId: 'user-a', events, barsFor: () => LOSS_BARS, evaluatedAtIso: EVALUATED_AT });
    assert.equal(second.conflicts, 1);
    assert.equal(second.resolved, 0);
    assert.equal(second.items[0]!.status, 'CONFLICT');
    assert.equal(second.items[0]!.code, 'EXISTING_OUTCOME_DIFFERS');
    assert.deepEqual(await repo.getOutcome('user-a', scannerOutcomeId(events[0]!)), original, 'the first resolution stays canonical');
  });

  it('reports a persistence-level identity conflict as CONFLICT rather than an overwrite or a crash', async () => {
    const { repo, events } = await seeded([longCandidate]);
    const event = events[0]!;
    const conflicting = await runScannerOutcomeBatch({ repository: repo, ownerId: 'user-a', events, barsFor: () => WIN_BARS, evaluatedAtIso: EVALUATED_AT });
    assert.equal(conflicting.resolved, 1);
    const stored = await repo.getOutcome('user-a', scannerOutcomeId(event));

    // 저장소가 기존 Outcome 조회를 놓친 상황을 강제한다: persistSignalOutcome이 막아야 한다.
    const hiding = new StaleOutcomeRepository();
    hiding.signals = repo.signals;
    hiding.outcomes = repo.outcomes;
    const report = await runScannerOutcomeBatch({ repository: hiding, ownerId: 'user-a', events, barsFor: () => LOSS_BARS, evaluatedAtIso: EVALUATED_AT });
    assert.equal(report.conflicts, 1);
    assert.equal(report.items[0]!.code, 'SIGNAL_OUTCOME_IDENTITY_CONFLICT');
    assert.deepEqual(await hiding.getOutcome('user-a', scannerOutcomeId(event)), stored);
  });

  it('keeps the 15th-round contract inside the batch: EXPIRED, ambiguous bars, and null money fields', async () => {
    const ambiguous = await seeded([longCandidate]);
    const undecided = await seeded([longCandidate]);

    const ambiguousReport = await runScannerOutcomeBatch({
      repository: ambiguous.repo, ownerId: 'user-a', events: ambiguous.events,
      barsFor: () => [bar('2026-12-02T15:45:00.000Z', 106, 94)], evaluatedAtIso: EVALUATED_AT,
    });
    assert.equal(ambiguousReport.resolved, 1);
    const ambiguousOutcome = (await ambiguous.repo.listOutcomes('user-a'))[0]!;
    assert.equal(ambiguousOutcome.outcome, 'LOSS', 'simultaneous target/stop is resolved conservatively to LOSS');
    assert.equal(ambiguousOutcome.targetBeforeStop, null, 'an ambiguous bar cannot claim target-before-stop');

    const undecidedReport = await runScannerOutcomeBatch({
      repository: undecided.repo, ownerId: 'user-a', events: undecided.events, barsFor: () => DRIFT_BARS, evaluatedAtIso: EVALUATED_AT,
    });
    assert.equal(undecidedReport.resolved, 1);
    const undecidedOutcome = (await undecided.repo.listOutcomes('user-a'))[0]!;
    assert.equal(undecidedOutcome.outcome, 'EXPIRED', 'a drifting close is never promoted to a WIN');
    assert.equal(undecidedOutcome.targetBeforeStop, null);

    for (const outcome of [...(await ambiguous.repo.listOutcomes('user-a')), ...(await undecided.repo.listOutcomes('user-a'))]) {
      assert.equal(outcome.grossPnl, null);
      assert.equal(outcome.totalCost, null);
      assert.equal(outcome.netPnl, null);
      assert.equal(outcome.netReturnPercent, null, 'no cost/quantity model exists in this batch');
      assert.equal(outcome.outcomeId, `scan-outcome:${outcome.signalId}`, 'one outcome id per signal');
    }
  });

  it('never claims profitability and exposes only accounting counters', async () => {
    const { repo, events } = await seeded([longCandidate, secondCandidate]);
    const report = await runScannerOutcomeBatch({ repository: repo, ownerId: 'user-a', events, barsFor: () => WIN_BARS, evaluatedAtIso: EVALUATED_AT });
    assert.equal(report.executionAuthority, 'NONE');
    assert.equal(report.profitabilityClaimed, false);
    for (const forbidden of ['hitRate', 'winRate', 'netReturn', 'averageNetReturn', 'profitFactor', 'payoffRatio']) {
      assert.equal(forbidden in report, false, `${forbidden} must not be part of a batch report from two samples`);
    }
  });

  it('exposes the same evaluability rule used by the event producer', async () => {
    const { events } = await seeded([longCandidate]);
    const evidence: ScannerSignalEvidence = scannerEventEvidence(events[0]!);
    assert.equal(evidence.evaluable, true);
    assert.deepEqual([...evidence.missing], []);
    const broken = scannerEventEvidence({ ...events[0]!, snapshot: { ...events[0]!.snapshot, stopLoss: 0 } });
    assert.equal(broken.evaluable, false);
    assert.deepEqual([...broken.missing], ['STOP_LOSS_INVALID'], 'a present-but-invalid stop is INVALID, not MISSING');
  });

  it('fails closed on batch-level mistakes instead of inventing an owner or a time', async () => {
    const { repo, events } = await seeded([longCandidate]);
    await assert.rejects(
      () => runScannerOutcomeBatch({ repository: repo, ownerId: ' ', events, barsFor: () => WIN_BARS, evaluatedAtIso: EVALUATED_AT }),
      /SCANNER_BATCH_OWNER_REQUIRED/,
    );
    await assert.rejects(
      () => runScannerOutcomeBatch({ repository: repo, ownerId: 'user-a', events, barsFor: () => WIN_BARS, evaluatedAtIso: 'not-a-time' }),
      /SCANNER_BATCH_EVALUATED_AT_INVALID/,
    );
    assert.equal((await repo.listOutcomes('user-a')).length, 0);
  });
});
