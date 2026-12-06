import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  RATIO_AWARE_NOT_JUDGED,
  classifyRatioAwareSample,
  type RatioEvidenceEntry,
} from './signal-ratio-aware-sample.service';
import { planScannerSignalEvents } from './scanner-natural-signal.service';
import { buildSignalPerformanceReadModel, type PersistentSignalEvent, type PersistentSignalOutcome, type SignalPerformanceRepository } from './signal-performance-persistence.service';
import { ratioDiagnosticsOf } from './scanner-post-bars.service';

/**
 * P3-SIGNAL-EVAL-RATIO-AWARE-SAMPLE-STATUS (27차)
 * 데이터 근거 / 독립 Outcome 수 / 통계적 충분성을 분리하고, 비율 크기로 정상·불량을 판정하지 않는다.
 */

const CODE_SHA = 'e2194b3f82394c10a0d7b239e48b8c82a19b0b1e0b8636c083b7dbc6ba66b873';
const SCANNED_AT = '2026-12-02T15:30:00.000Z';
const DATA_AT = '2026-12-02T15:15:00.000Z';

function rows(count: number, prefix = 'scan-a') {
  return Array.from({ length: count }, (_, index) => ({ signalId: `${prefix}${index}` }));
}
function evidence(map: Record<string, number | null>, reasons: Record<string, string> = {}): Record<string, RatioEvidenceEntry> {
  return Object.fromEntries(Object.entries(map).map(([id, ratio]) => [id, { ratio, unavailableReason: ratio == null ? (reasons[id] ?? 'NO_EXPECTED_SLOTS') : null }]));
}

describe('ratio-aware sample status (P3-SIGNAL-EVAL-RATIO-AWARE-SAMPLE-STATUS)', () => {
  it('reports UNVERIFIED rather than a verdict when no ratio evidence was supplied', () => {
    const status = classifyRatioAwareSample({ outcomes: rows(5), minimumSampleSize: 3 });
    assert.equal(status.dataEvidence, 'UNVERIFIED');
    assert.equal(status.verdict, 'UNVERIFIED');
    assert.equal(status.ratioDistribution, null);
    assert.equal(status.ratioCoverage.withoutEvidence, 5);
  });

  it('separates complete data evidence from statistical sufficiency', () => {
    const status = classifyRatioAwareSample({
      outcomes: rows(5), evidenceBySignalId: evidence(Object.fromEntries(rows(5).map((row) => [row.signalId, 0.9]))), minimumSampleSize: 3,
    });
    assert.equal(status.dataEvidence, 'COMPLETE');
    assert.equal(status.statisticalSufficiency, 'REACHED');
    assert.equal(status.verdict, 'READY_FOR_REVIEW');
  });

  it('does not call a small sample ready even when every ratio is complete', () => {
    const status = classifyRatioAwareSample({
      outcomes: rows(2), evidenceBySignalId: evidence({ 'scan-a0': 1, 'scan-a1': 1 }), minimumSampleSize: 30,
    });
    assert.equal(status.dataEvidence, 'COMPLETE');
    assert.equal(status.statisticalSufficiency, 'INSUFFICIENT_SAMPLE');
    assert.equal(status.verdict, 'INSUFFICIENT_SAMPLE');
  });

  it('treats a null ratio as insufficient data evidence with its reason', () => {
    const status = classifyRatioAwareSample({
      outcomes: rows(2),
      evidenceBySignalId: evidence({ 'scan-a0': 0.8, 'scan-a1': null }, { 'scan-a1': 'NO_EXPECTED_SLOTS' }),
      minimumSampleSize: 1,
    });
    assert.equal(status.dataEvidence, 'INSUFFICIENT_DATA_EVIDENCE');
    assert.equal(status.verdict, 'INSUFFICIENT_DATA_EVIDENCE');
    assert.equal(status.ratioCoverage.nullRatio, 1);
    assert.equal(status.ratioCoverage.nullReasons.NO_EXPECTED_SLOTS, 1);
  });

  it('keeps EVALUATION_WINDOW_TOO_WIDE in the reason breakdown instead of counting it as a normal sample', () => {
    const status = classifyRatioAwareSample({
      outcomes: rows(3),
      evidenceBySignalId: evidence({ 'scan-a0': 0.9, 'scan-a1': null, 'scan-a2': null }, { 'scan-a1': 'EVALUATION_WINDOW_TOO_WIDE', 'scan-a2': 'EVALUATION_WINDOW_TOO_WIDE' }),
      minimumSampleSize: 1,
    });
    assert.equal(status.ratioCoverage.nullReasons.EVALUATION_WINDOW_TOO_WIDE, 2);
    assert.equal(status.verdict, 'INSUFFICIENT_DATA_EVIDENCE');
  });

  it('flags a missing evidence entry as insufficient data evidence, not as complete', () => {
    const status = classifyRatioAwareSample({
      outcomes: rows(2), evidenceBySignalId: evidence({ 'scan-a0': 0.9 }), minimumSampleSize: 1,
    });
    assert.equal(status.ratioCoverage.withoutEvidence, 1);
    assert.equal(status.verdict, 'INSUFFICIENT_DATA_EVIDENCE');
  });

  it('never counts duplicate outcome records as independent samples', () => {
    const duplicates = [...rows(3), ...rows(3)];
    const status = classifyRatioAwareSample({
      outcomes: duplicates, evidenceBySignalId: evidence({ 'scan-a0': 0.9, 'scan-a1': 0.9, 'scan-a2': 0.9 }), minimumSampleSize: 3,
    });
    assert.equal(status.outcomeRecords, 6);
    assert.equal(status.independentOutcomes, 3);
    assert.equal(status.duplicateOutcomeRecords, 3);
    assert.equal(status.statisticalSufficiency, 'REACHED');
  });

  it('does not let repeated records inflate a sample above the minimum', () => {
    const repeated = rows(10).flatMap((row) => Array.from({ length: 4 }, () => row));
    const status = classifyRatioAwareSample({
      outcomes: repeated,
      evidenceBySignalId: evidence(Object.fromEntries(rows(10).map((row) => [row.signalId, 1]))),
      minimumSampleSize: 30,
    });
    assert.equal(status.outcomeRecords, 40);
    assert.equal(status.independentOutcomes, 10);
    assert.equal(status.verdict, 'INSUFFICIENT_SAMPLE');
  });

  it('never rejects a sample for a low ratio (no arbitrary threshold)', () => {
    const low = classifyRatioAwareSample({
      outcomes: rows(3), evidenceBySignalId: evidence({ 'scan-a0': 0.01, 'scan-a1': 0.02, 'scan-a2': 0.03 }), minimumSampleSize: 3,
    });
    const high = classifyRatioAwareSample({
      outcomes: rows(2), evidenceBySignalId: evidence({ 'scan-a0': 1, 'scan-a1': 1 }), minimumSampleSize: 30,
    });
    assert.equal(low.verdict, 'READY_FOR_REVIEW', 'ratio magnitude is not a pass/fail criterion');
    assert.equal(high.verdict, 'INSUFFICIENT_SAMPLE', 'a high ratio cannot buy statistical sufficiency');
  });

  it('reports the ratio distribution descriptively only', () => {
    const status = classifyRatioAwareSample({
      outcomes: rows(3), evidenceBySignalId: evidence({ 'scan-a0': 0.5, 'scan-a1': 0.95, 'scan-a2': 1 }), minimumSampleSize: 3,
    });
    assert.deepEqual(status.ratioDistribution, { min: 0.5, median: 0.95, max: 1, mean: 0.8167 });
  });

  it('states what it does not judge and never claims profitability', () => {
    const status = classifyRatioAwareSample({ outcomes: rows(1), evidenceBySignalId: evidence({ 'scan-a0': 1 }), minimumSampleSize: 1 });
    assert.equal(status.meaning, 'DESCRIPTIVE_ONLY_NO_THRESHOLD');
    assert.deepEqual([...status.notJudged], [...RATIO_AWARE_NOT_JUDGED]);
    assert.ok(status.notJudged.includes('PROFITABILITY'));
    assert.ok(status.notJudged.includes('RATIO_THRESHOLD'));
    assert.equal('winRate' in status, false);
    assert.equal('expectedNetEdge' in status, false);
  });

  it('handles an empty outcome set as unverified, not as a ready sample', () => {
    const status = classifyRatioAwareSample({ outcomes: [], minimumSampleSize: 30 });
    assert.equal(status.independentOutcomes, 0);
    assert.equal(status.verdict, 'UNVERIFIED');
  });
});

class ReadModelRepository implements SignalPerformanceRepository {
  constructor(private readonly signal: PersistentSignalEvent, private readonly outcomes: readonly PersistentSignalOutcome[]) {}
  async getSignal(owner: string, id: string) { return this.signal.ownerId === owner && this.signal.signalId === id ? this.signal : null; }
  async insertSignal() { /* read-only */ }
  async getOutcome(owner: string, id: string) { return this.outcomes.find((row) => row.ownerId === owner && row.outcomeId === id) ?? null; }
  async insertOutcome() { /* read-only */ }
  async listSignals(owner: string) { return this.signal.ownerId === owner ? [this.signal] : []; }
  async listOutcomes(owner: string) { return this.outcomes.filter((row) => row.ownerId === owner); }
}

function fixture() {
  const planned = planScannerSignalEvents({
    scan: {
      scannedAt: SCANNED_AT, granularity: '15m', scannedCount: 1,
      candidates: [{
        symbol: 'MEMEUSDT', signal: 'LONG_CANDIDATE', grade: 'A', score: 80,
        entryRef: 100, stopRef: 95, stopDistPct: 5, targetPct: 5, targetRef: 105,
        barTs: Date.parse(DATA_AT), lastBarTs: Date.parse(DATA_AT),
        ema20: 98.5, emaSlopePct: 6.1, adx: 61, longScore: 80, shortScore: 50, margin: 30, tags: [], dataQuality: { ageBars: 0.9, stale: false, closedBars: 59 },
      }],
      gatePolicy: { directionMargin: 0, confirmBars: 1, regimeFilter: 'off', adxMin: 18 },
      directionPolicy: { longOnly: false, allowShort: true, shortMinScore: null, maxCandidates: 10 },
      dataQuality: { staleBars: 0, fetchTimeoutMs: 3500, fetchRetry: 2, fetchGapMs: 80 },
    },
    ownerId: 'user-ratio', createdAtIso: SCANNED_AT, researchCodeSha: CODE_SHA,
  });
  const event = planned.events[0]!;
  const outcome = {
    schemaVersion: 'signal-performance-outcome-v1', ownerId: 'user-ratio', outcomeId: `scan-outcome:${event.signalId}`,
    signalId: event.signalId, source: 'SHADOW', outcome: 'EXPIRED', entryTime: '2026-12-02T15:45:00.000Z',
    exitTime: '2026-12-02T16:00:00.000Z', resolvedAt: '2026-12-02T16:30:00.000Z', resolutionSource: 'TEST',
    mfePercent: 0.2, maePercent: -0.3, targetBeforeStop: null, grossPnl: null, totalCost: null, netPnl: null,
    grossReturnPercent: 0.1, netReturnPercent: null, holdingDurationMs: 900_000, executionAuthority: 'NONE',
  } as unknown as PersistentSignalOutcome;
  return { event, outcome };
}

describe('ratio-aware sample in the performance read model', () => {
  it('exposes the diagnostic without touching the existing outcome schema', async () => {
    const { event, outcome } = fixture();
    const repository = new ReadModelRepository(event, [outcome]);
    const withRatio = await buildSignalPerformanceReadModel(repository, 'user-ratio', {
      source: 'SHADOW', minimumSampleSize: 1,
      ratioEvidence: { [event.signalId]: { ratio: 0.95, unavailableReason: null } },
    });
    assert.equal(withRatio.ratioAwareSample.verdict, 'READY_FOR_REVIEW');
    assert.equal(withRatio.ratioAwareSample.independentOutcomes, 1);
    assert.equal(withRatio.sampleSize, 1, 'existing counters stay unchanged');
    assert.equal(Object.keys(outcome).length, 20, 'PersistentSignalOutcome keeps its 20 keys');

    const withoutRatio = await buildSignalPerformanceReadModel(repository, 'user-ratio', { source: 'SHADOW', minimumSampleSize: 1 });
    assert.equal(withoutRatio.ratioAwareSample.verdict, 'UNVERIFIED');
  });
});

describe('ratio diagnostics from post-bar provenance', () => {
  it('counts unique signals and keeps null reasons separate', () => {
    const provenance = [
      { signalId: 'a', tradableBarRatio: { ratio: 0.95, unavailableReason: null, invalidOhlcSlots: 0, missingSlots: 1, duplicateSlotsCollapsed: 0, futureOrUnclosedBars: 0, outsideWindowBars: 0 } },
      { signalId: 'a', tradableBarRatio: { ratio: 0.95, unavailableReason: null, invalidOhlcSlots: 0, missingSlots: 1, duplicateSlotsCollapsed: 0, futureOrUnclosedBars: 0, outsideWindowBars: 0 } },
      { signalId: 'b', tradableBarRatio: { ratio: null, unavailableReason: 'NO_EXPECTED_SLOTS', invalidOhlcSlots: 0, missingSlots: 0, duplicateSlotsCollapsed: 0, futureOrUnclosedBars: 0, outsideWindowBars: 0 } },
      { signalId: 'c' },
    ] as any;
    const diagnostics = ratioDiagnosticsOf(provenance);
    assert.equal(diagnostics.events, 4);
    assert.equal(diagnostics.uniqueSignals, 3);
    assert.equal(diagnostics.withRatio, 1);
    assert.equal(diagnostics.nullRatio, 1);
    assert.equal(diagnostics.noRatioProvenance, 1);
    assert.equal(diagnostics.nullReasons.NO_EXPECTED_SLOTS, 1);
    assert.equal(diagnostics.missingSlots, 1, 'duplicate provenance rows do not double count');
  });
});
