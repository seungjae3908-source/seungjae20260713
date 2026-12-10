import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  barDurationMs,
  buildScannerSignalOutcome,
  horizonOfGranularity,
  planScannerSignalEvents,
  scannerCandidateEvidence,
  scannerParameterHash,
  scannerSignalId,
  scannerSignalIdentity,
} from './scanner-natural-signal.service';
import {
  buildSignalPerformanceReadModel,
  persistSignalEvent,
  persistSignalOutcome,
  type PersistentSignalEvent,
  type PersistentSignalOutcome,
  type SignalPerformanceRepository,
} from './signal-performance-persistence.service';

class MemoryRepository implements SignalPerformanceRepository {
  private signals = new Map<string, PersistentSignalEvent>();
  private outcomes = new Map<string, PersistentSignalOutcome>();
  async getSignal(owner: string, id: string) { return this.signals.get(`${owner}:${id}`) ?? null; }
  async insertSignal(value: PersistentSignalEvent) { this.signals.set(`${value.ownerId}:${value.signalId}`, value); }
  async getOutcome(owner: string, id: string) { return this.outcomes.get(`${owner}:${id}`) ?? null; }
  async insertOutcome(value: PersistentSignalOutcome) { this.outcomes.set(`${value.ownerId}:${value.outcomeId}`, value); }
  async listSignals(owner: string) { return [...this.signals.entries()].filter(([k]) => k.startsWith(`${owner}:`)).map(([, v]) => v); }
  async listOutcomes(owner: string) { return [...this.outcomes.entries()].filter(([k]) => k.startsWith(`${owner}:`)).map(([, v]) => v); }
}

const CODE_SHA = 'e2194b3f82394c10a0d7b239e48b8c82a19b0b1e0b8636c083b7dbc6ba66b873';
const SCANNED_AT = '2026-12-02T15:30:00.000Z';
const DATA_AT = '2026-12-02T15:15:00.000Z';

const longCandidate = {
  symbol: 'MEMEUSDT', signal: 'LONG_CANDIDATE', grade: 'A', score: 80,
  entryRef: 100, stopRef: 95, stopDistPct: 5, targetPct: 5, targetRef: 105,
  barTs: Date.parse(DATA_AT), lastBarTs: Date.parse(DATA_AT),
  ema20: 98.5, emaSlopePct: 6.1, adx: 61, longScore: 80, shortScore: 50, margin: 30,
  tags: ['DROP_9.6%', 'NEG_VOL'], dataQuality: { ageBars: 0.9, stale: false, closedBars: 59 },
};
const shortCandidate = { ...longCandidate, symbol: 'ALTUSDT', signal: 'SHORT_CANDIDATE', entryRef: 50, stopRef: 52.5, targetRef: 45 };

function scan(candidates: unknown[] = [longCandidate, shortCandidate], overrides: Record<string, unknown> = {}) {
  return {
    scannedAt: SCANNED_AT, granularity: '15m', scannedCount: 46, candidates,
    gatePolicy: { directionMargin: 0, confirmBars: 1, regimeFilter: 'off', adxMin: 18 },
    directionPolicy: { longOnly: false, allowShort: true, shortMinScore: null, maxCandidates: 10 },
    dataQuality: { staleBars: 2, fetchTimeoutMs: 3500, fetchRetry: 2, fetchGapMs: 80 },
    ...overrides,
  };
}

function plan(candidates: unknown[] = [longCandidate, shortCandidate], overrides: Record<string, unknown> = {}) {
  return planScannerSignalEvents({ scan: scan(candidates, overrides), ownerId: 'user-a', createdAtIso: SCANNED_AT, researchCodeSha: CODE_SHA });
}

function bar(timestamp: string, high: number, low: number, close = (high + low) / 2) {
  return { timestamp, high, low, close };
}

describe('scanner natural signal event producer (P3-SIGNAL-EVAL-EVENT-PRODUCER)', () => {
  it('turns an evaluable scanner candidate into a persistent signal event without inventing data', () => {
    const { events, skipped } = plan();
    assert.equal(events.length, 2);
    assert.deepEqual([...skipped], []);
    const [long] = events;
    assert.ok(long);
    assert.equal(long.ownerId, 'user-a');
    assert.equal(long.snapshot.market, 'CRYPTO_FUTURES');
    assert.equal(long.snapshot.direction, 'LONG');
    assert.equal(long.snapshot.entryPrice, 100);
    assert.equal(long.snapshot.stopLoss, 95);
    assert.equal(long.snapshot.target1, 105);
    assert.equal(long.snapshot.dataTimestamp, DATA_AT);
    assert.equal(long.featureCutoffTimestamp, DATA_AT);
    assert.equal(long.snapshot.timestamp, SCANNED_AT);
    assert.equal(long.snapshot.strategyHorizon, 'SCALP');
    assert.equal(long.snapshot.marketRegime, 'UNKNOWN', 'the scanner publishes no regime, so it must not be guessed');
    assert.equal(long.snapshot.aiValidatorResult, null);
    assert.equal(long.executionAuthority, 'NONE');
    assert.equal(events[1]!.snapshot.direction, 'SHORT');
    assert.equal(events[1]!.snapshot.stopLoss, 52.5);
    assert.equal(events[1]!.snapshot.target1, 45);
    assert.match(long.signalId, /^scan-[0-9a-f]{32}$/u);
    const riskReward = long.snapshot.riskReward;
    assert.equal(riskReward, 1);
  });

  it('drops MISSING candidates with explicit reasons instead of recording a zero/failed sample', () => {
    const { events, skipped } = plan([
      { ...longCandidate, targetRef: undefined, targetPct: undefined },
      { ...longCandidate, symbol: 'BROKEN', stopRef: 0 },
      { ...longCandidate, symbol: 'NOBAR', barTs: undefined, lastBarTs: undefined },
      longCandidate,
    ]);
    assert.equal(events.length, 1);
    assert.deepEqual(skipped.map((row) => row.symbol), ['MEMEUSDT', 'BROKEN', 'NOBAR']);
    assert.deepEqual([...skipped[0]!.missing], ['TARGET1_MISSING']);
    assert.deepEqual([...skipped[1]!.missing], ['STOP_LOSS_INVALID'], 'a present-but-invalid stop is INVALID, not MISSING');
    assert.deepEqual([...skipped[2]!.missing], ['DATA_TIMESTAMP_INVALID']);
  });

  it('is idempotent: the same scan produces the same ids and persists exactly once', async () => {
    const repo = new MemoryRepository();
    const first = plan();
    const second = plan();
    assert.deepEqual(first.events.map((event) => event.signalId), second.events.map((event) => event.signalId));
    assert.equal((await persistSignalEvent(repo, first.events[0]!)).inserted, true);
    assert.equal((await persistSignalEvent(repo, second.events[0]!)).inserted, false);
    assert.equal((await repo.listSignals('user-a')).length, 1);
  });

  it('fails closed when the scanner configuration (parameter hash) drifts for the same signal', async () => {
    const repo = new MemoryRepository();
    const base = plan();
    await persistSignalEvent(repo, base.events[0]!);
    const drifted = planScannerSignalEvents({
      scan: scan([longCandidate], { gatePolicy: { directionMargin: 1, confirmBars: 2, regimeFilter: 'on', adxMin: 25 } }),
      ownerId: 'user-a', createdAtIso: SCANNED_AT, researchCodeSha: CODE_SHA,
    });
    assert.notEqual(scannerParameterHash(scan()), scannerParameterHash(scan([longCandidate], { gatePolicy: { adxMin: 25 } })));
    assert.equal(drifted.events[0]!.signalId, base.events[0]!.signalId);
    await assert.rejects(() => persistSignalEvent(repo, drifted.events[0]!), /IDENTITY_CONFLICT/);
  });

  it('rejects look-ahead data and non-monotonic event timestamps', () => {
    assert.throws(
      () => planScannerSignalEvents({ scan: scan([{ ...longCandidate, lastBarTs: Date.parse('2026-12-02T16:00:00.000Z'), barTs: Date.parse('2026-12-02T16:00:00.000Z') }]), ownerId: 'user-a', createdAtIso: SCANNED_AT, researchCodeSha: CODE_SHA }),
      /SCANNER_SIGNAL_DATA_AFTER_SIGNAL/,
    );
    assert.throws(
      () => planScannerSignalEvents({ scan: scan([longCandidate]), ownerId: 'user-a', createdAtIso: '2026-12-02T15:00:00.000Z', researchCodeSha: CODE_SHA }),
      /FUTURE_LEAKAGE/,
    );
    assert.throws(() => planScannerSignalEvents({ scan: scan([longCandidate]), ownerId: '', createdAtIso: SCANNED_AT, researchCodeSha: CODE_SHA }), /OWNER_REQUIRED/);
    assert.throws(() => planScannerSignalEvents({ scan: scan([longCandidate]), ownerId: 'user-a', createdAtIso: SCANNED_AT, researchCodeSha: 'short' }), /RESEARCH_CODE_SHA_INVALID/);
    assert.throws(() => planScannerSignalEvents({ scan: scan([longCandidate], { granularity: '7m' }), ownerId: 'user-a', createdAtIso: SCANNED_AT, researchCodeSha: CODE_SHA }), /GRANULARITY_UNSUPPORTED/);
  });

  it('never resolves an outcome at signal time: it needs real post-signal bars first', () => {
    const event = plan([longCandidate]).events[0]!;
    const floor = Date.parse(DATA_AT);
    assert.throws(
      () => buildScannerSignalOutcome({ event, ownerId: 'user-a', evaluatedAtIso: '2026-12-02T15:20:00.000Z', bars: [] }),
      /EVALUATED_BEFORE_FIRST_CLOSED_BAR/,
    );
    assert.throws(
      () => buildScannerSignalOutcome({ event, ownerId: 'user-a', evaluatedAtIso: '2026-12-02T16:15:00.000Z', bars: [bar('2026-12-02T15:00:00.000Z', 106, 94)] }),
      /WITHOUT_POST_SIGNAL_BARS/,
      'a bar that closed before the signal is not evidence',
    );
    assert.ok(barDurationMs('15m') === 900_000 && Date.parse(SCANNED_AT) > floor);
  });

  it('records a WIN from a target hit after the signal and keeps cost/quantity fields null', () => {
    const event = plan([longCandidate]).events[0]!;
    const outcome = buildScannerSignalOutcome({
      event, ownerId: 'user-a', evaluatedAtIso: '2026-12-02T16:15:00.000Z',
      bars: [bar('2026-12-02T15:45:00.000Z', 104, 99), bar('2026-12-02T16:00:00.000Z', 106, 101)],
    });
    assert.equal(outcome.outcome, 'WIN');
    assert.equal(outcome.targetBeforeStop, true);
    assert.ok((outcome.mfePercent ?? 0) > 0);
    assert.equal(outcome.entryTime, '2026-12-02T15:45:00.000Z');
    assert.equal(outcome.exitTime, '2026-12-02T16:00:00.000Z');
    assert.equal(outcome.resolvedAt, '2026-12-02T16:15:00.000Z');
    assert.equal(outcome.holdingDurationMs, 900_000);
    assert.equal(outcome.grossPnl, null, 'no quantity model exists, so no money P&L may be invented');
    assert.equal(outcome.totalCost, null);
    assert.equal(outcome.netPnl, null);
    assert.equal(outcome.netReturnPercent, null, 'no cost model exists, so net return must stay unknown');
    assert.equal(outcome.source, 'SHADOW');
    assert.equal(outcome.executionAuthority, 'NONE');
  });

  it('applies the conservative stop-first rule when one bar hits both target and stop', () => {
    const event = plan([longCandidate]).events[0]!;
    const outcome = buildScannerSignalOutcome({
      event, ownerId: 'user-a', evaluatedAtIso: '2026-12-02T16:15:00.000Z',
      bars: [bar('2026-12-02T15:45:00.000Z', 106, 94)],
    });
    assert.equal(outcome.outcome, 'LOSS');
    assert.equal(outcome.targetBeforeStop, null, 'an ambiguous bar cannot claim target-before-stop');
  });

  it('ignores future bars that had not closed when the evaluation ran', () => {
    const event = plan([longCandidate]).events[0]!;
    const bars = [bar('2026-12-02T15:45:00.000Z', 104, 99), bar('2026-12-02T16:30:00.000Z', 106, 94)];
    const outcome = buildScannerSignalOutcome({ event, ownerId: 'user-a', evaluatedAtIso: '2026-12-02T16:15:00.000Z', bars });
    assert.equal(outcome.exitTime, '2026-12-02T15:45:00.000Z');
    assert.equal(outcome.outcome, 'EXPIRED', 'a bar after evaluatedAt cannot resolve the signal, and an undecided signal is EXPIRED — never a win');
  });

  it('persists one outcome per signal and refuses a silently different re-resolution', async () => {
    const repo = new MemoryRepository();
    const event = plan([longCandidate]).events[0]!;
    await persistSignalEvent(repo, event);
    const first = buildScannerSignalOutcome({ event, ownerId: 'user-a', evaluatedAtIso: '2026-12-02T16:15:00.000Z', bars: [bar('2026-12-02T15:45:00.000Z', 106, 94)] });
    assert.equal((await persistSignalOutcome(repo, first)).inserted, true);
    assert.equal((await persistSignalOutcome(repo, first)).inserted, false);
    const different = buildScannerSignalOutcome({ event, ownerId: 'user-a', evaluatedAtIso: '2026-12-02T16:15:00.000Z', bars: [bar('2026-12-02T15:45:00.000Z', 104, 99)] });
    assert.equal(different.outcomeId, first.outcomeId);
    await assert.rejects(() => persistSignalOutcome(repo, different), /IDENTITY_CONFLICT/);
  });

  it('feeds the 4-market read model with evaluable vs MISSING samples kept apart', async () => {
    const repo = new MemoryRepository();
    const { events } = plan([longCandidate, shortCandidate]);
    for (const event of events) await persistSignalEvent(repo, event);
    await persistSignalOutcome(repo, buildScannerSignalOutcome({
      event: events[0]!, ownerId: 'user-a', evaluatedAtIso: '2026-12-02T16:15:00.000Z',
      bars: [bar('2026-12-02T15:45:00.000Z', 106, 101)],
    }));
    const model = await buildSignalPerformanceReadModel(repo, 'user-a', { source: 'SHADOW', minimumSampleSize: 1 });
    const futures = model.markets.find((row) => row.market === 'CRYPTO_FUTURES')!;
    assert.equal(model.totalSignals, 2);
    assert.equal(model.evaluableSignals, 2);
    assert.equal(model.missingSignals, 0);
    assert.equal(futures.pendingSignals, 1, 'the unresolved signal stays pending, never a win or a loss');
    assert.equal(futures.sampleSize, 1);
    assert.equal(futures.hitRate, 100);
    assert.equal(model.directionIntegrity.violations, 0, 'futures allow LONG and SHORT');
  });

  it('maps scanner evidence and granularity deterministically', () => {
    assert.equal(horizonOfGranularity('15m'), 'SCALP');
    assert.equal(horizonOfGranularity('4h'), 'SWING');
    assert.equal(horizonOfGranularity('1d'), 'POSITION');
    const evidence = scannerCandidateEvidence(longCandidate, SCANNED_AT);
    assert.deepEqual([...evidence.missing], []);
    assert.equal(scannerCandidateEvidence({ ...longCandidate, signal: 'WATCH' }, SCANNED_AT).side, null);
    const identity = scannerSignalIdentity(scan(), CODE_SHA);
    assert.equal(identity.strategyFamily, 'futures-scan-second-stage');
    assert.equal(identity.strategyVersion, '15m');
    assert.equal(identity.researchCodeSha, CODE_SHA.slice(0, 40), 'the 64-char source hash is truncated deterministically to the 40-char contract');
    assert.equal(scannerSignalId(longCandidate, '15m'), scannerSignalId({ ...longCandidate }, '15m'));
    assert.notEqual(scannerSignalId(longCandidate, '15m'), scannerSignalId(shortCandidate, '15m'));
  });
});
