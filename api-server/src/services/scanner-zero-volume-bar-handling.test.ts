import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createImmutableSignalSnapshot,
  evaluateSignalOutcome,
  type SignalOutcomeBar,
} from './signal-performance-learning.service';
import {
  buildScannerSignalOutcomeWithEvidence,
  planScannerSignalEvents,
} from './scanner-natural-signal.service';
import { normalizePostSignalBars } from './scanner-post-bars.service';
import { runScannerOutcomeBatch } from './scanner-signal-outcome-batch.service';
import {
  persistSignalEvent,
  type PersistentSignalEvent,
  type PersistentSignalOutcome,
  type SignalPerformanceRepository,
} from './signal-performance-persistence.service';

/**
 * P3-SIGNAL-EVAL-ZERO-VOLUME-BAR-HANDLING (25차)
 * 0 거래(ZERO)/null(NULL) 봉의 OHLC만으로 목표·손절 도달을 확정하지 않고,
 * ZERO 이후의 양수 거래량 봉으로 시간 순서를 지켜 평가를 이어간다.
 * MISSING(필드 미제공)은 '거래 없음'의 증거가 아니므로 15차 OHLC 계약을 유지한다.
 */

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
const EVALUATED_AT = '2026-12-02T17:30:00.000Z';

const candidate = {
  symbol: 'MEMEUSDT', signal: 'LONG_CANDIDATE', grade: 'A', score: 80,
  entryRef: 100, stopRef: 95, stopDistPct: 5, targetPct: 5, targetRef: 105,
  barTs: Date.parse(DATA_AT), lastBarTs: Date.parse(DATA_AT),
  ema20: 98.5, emaSlopePct: 6.1, adx: 61, longScore: 80, shortScore: 50, margin: 30,
  tags: ['NEG_VOL'], dataQuality: { ageBars: 0.9, stale: false, closedBars: 59 },
};

function snapshot() {
  return createImmutableSignalSnapshot({
    signalId: 'scan-zero-volume', timestamp: SCANNED_AT, market: 'CRYPTO_FUTURES', symbol: 'MEMEUSDT',
    symbolName: null, strategyHorizon: 'SCALP', direction: 'LONG', signalScore: 80, displayConfidence: null,
    referencePrice: 100, entryPrice: 100, stopLoss: 95, target1: 105, target2: null, riskReward: 1,
    timeframes: ['15m'], strategyProfileVersion: 'futures-scan-second-stage:15m',
    indicatorSnapshot: {}, indicatorScores: {}, patternSnapshot: {}, volumeContext: {}, volatilityContext: {},
    trendContext: {}, marketRegime: 'UNKNOWN', liquidityContext: {}, aiValidatorResult: null,
    riskEngineResult: null, dataProvenance: ['FUTURES_SCAN_SIGNAL'], dataTimestamp: DATA_AT,
  });
}

function bar(timestamp: string, high: number, low: number, volumeState?: SignalOutcomeBar['volumeState']): SignalOutcomeBar {
  return { timestamp, high, low, close: (high + low) / 2, ...(volumeState ? { volumeState } : {}) };
}

function evaluate(bars: readonly SignalOutcomeBar[], expiredWhenNoDecisiveHit = true) {
  return evaluateSignalOutcome({
    snapshot: snapshot(), bars, evaluationHorizon: '15m', evaluatedAt: EVALUATED_AT, expiredWhenNoDecisiveHit,
  });
}

function planEvent(): PersistentSignalEvent {
  const planned = planScannerSignalEvents({
    scan: {
      scannedAt: SCANNED_AT, granularity: '15m', scannedCount: 1, candidates: [candidate],
      gatePolicy: { directionMargin: 0, confirmBars: 1, regimeFilter: 'off', adxMin: 18 },
      directionPolicy: { longOnly: false, allowShort: true, shortMinScore: null, maxCandidates: 10 },
      dataQuality: { staleBars: 0, fetchTimeoutMs: 3500, fetchRetry: 2, fetchGapMs: 80 },
    },
    ownerId: 'user-zero', createdAtIso: SCANNED_AT, researchCodeSha: CODE_SHA,
  });
  const event = planned.events[0];
  assert.ok(event);
  return event;
}

describe('zero-volume post bar handling (P3-SIGNAL-EVAL-ZERO-VOLUME-BAR-HANDLING)', () => {
  it('never turns a zero-volume touch into a WIN on its own', () => {
    // 15:30Z 봉은 목표(105)를 터치하지만 volume=0 → 체결 증거가 없다.
    const result = evaluate([bar('2026-12-02T15:45:00.000Z', 106, 99, 'ZERO')]);
    assert.equal(result.outcome, 'EXPIRED');
    assert.equal(result.target1Hit, false, 'zero-volume touch is not a confirmed target hit');
    assert.equal(result.zeroVolumeBarsSkipped, 1);
    assert.equal(result.unverifiedVolumeBarsSkipped, 0);
    assert.equal(result.untradableTouches?.length, 1);
    assert.equal(result.untradableTouches?.[0]?.target1Hit, true);
    assert.equal(result.untradableTouches?.[0]?.volumeState, 'ZERO');
    assert.equal(result.decisiveVolumeState, null);
    assert.equal(result.volumeStatePolicy, 'BAR_VOLUME_STATE_APPLIED');
  });

  it('never turns a zero-volume stop touch into a LOSS on its own', () => {
    const result = evaluate([bar('2026-12-02T15:45:00.000Z', 101, 94, 'ZERO')]);
    assert.equal(result.outcome, 'EXPIRED');
    assert.equal(result.stopLossHit, false);
    assert.equal(result.untradableTouches?.[0]?.stopLossHit, true);
    assert.equal(result.conservativeIntrabarConflict, false);
  });

  it('does not resolve a zero-volume bar that touches both barriers at once', () => {
    const result = evaluate([bar('2026-12-02T15:45:00.000Z', 106, 94, 'ZERO')]);
    assert.equal(result.outcome, 'EXPIRED');
    assert.equal(result.stopLossHit, false);
    assert.equal(result.target1Hit, false);
    assert.equal(result.conservativeIntrabarConflict, false, 'no intrabar conflict claim without tradable price');
    assert.equal(result.untradableTouches?.[0]?.target1Hit, true);
    assert.equal(result.untradableTouches?.[0]?.stopLossHit, true);
  });

  it('continues from a zero-volume bar to later positive bars in timestamp order', () => {
    const result = evaluate([
      bar('2026-12-02T15:45:00.000Z', 106, 99, 'ZERO'), // 목표 터치했지만 0 거래
      bar('2026-12-02T16:00:00.000Z', 102, 98, 'POSITIVE'),
      bar('2026-12-02T16:15:00.000Z', 106, 100, 'POSITIVE'), // 실제 목표 도달
    ]);
    assert.equal(result.outcome, 'WIN');
    assert.equal(result.target1Hit, true);
    assert.equal(result.decisiveVolumeState, 'POSITIVE');
    assert.equal(result.barsEvaluatedAfterUntradable, 2);
    assert.equal(result.timeToTargetMs, Date.parse('2026-12-02T16:15:00.000Z') - Date.parse(SCANNED_AT));
    assert.equal(result.zeroVolumeBarsSkipped, 1);
  });

  it('keeps look-ahead and window bounds intact when continuing after a zero-volume bar', () => {
    const result = evaluate([
      bar('2026-12-02T15:45:00.000Z', 101, 99, 'ZERO'),
      bar('2026-12-02T18:00:00.000Z', 130, 120, 'POSITIVE'), // evaluatedAt(17:30) 이후 → 미래 봉
    ]);
    assert.equal(result.rejectedFutureBars, 1);
    assert.equal(result.target1Hit, false);
    assert.equal(result.outcome, 'EXPIRED');
    assert.equal(result.usableBars, 1, 'zero-volume bar stays counted as a real, untradable bar');
  });

  it('marks target-before-stop unknown when a zero-volume bar touched the opposite barrier', () => {
    const event = planEvent();
    const built = buildScannerSignalOutcomeWithEvidence({
      event,
      bars: [
        bar('2026-12-02T15:45:00.000Z', 101, 94, 'ZERO'), // 손절 터치(0 거래)
        bar('2026-12-02T16:15:00.000Z', 106, 100, 'POSITIVE'), // 실제 목표 도달
      ],
      evaluatedAtIso: EVALUATED_AT,
      ownerId: 'user-zero',
    });
    assert.equal(built.outcome.outcome, 'WIN');
    assert.equal(built.outcome.targetBeforeStop, null, 'order across an untradable touch is unknown');
    assert.equal(built.volumeEvidence.untradableOppositeBarrierTouch, true);
    assert.ok(built.volumeEvidence.reasonCodes.includes('ZERO_VOLUME_BAR_TOUCH_SKIPPED'));
    assert.ok(built.volumeEvidence.reasonCodes.includes('TARGET_BEFORE_STOP_UNKNOWN_VOLUME_ORDER'));
  });

  it('treats a null volume bar as uncertainty, not as no-trade and not as tradable evidence', () => {
    const result = evaluate([bar('2026-12-02T15:45:00.000Z', 106, 99, 'NULL')]);
    assert.equal(result.outcome, 'EXPIRED');
    assert.equal(result.zeroVolumeBarsSkipped, 0, 'null is not counted as explicit zero trading');
    assert.equal(result.unverifiedVolumeBarsSkipped, 1);
    assert.equal(result.untradableTouches?.[0]?.volumeState, 'NULL');
    assert.equal(result.decisiveVolumeState, null);
  });

  it('keeps the 15th-round OHLC contract when the volume field is absent (MISSING)', () => {
    const result = evaluate([bar('2026-12-02T15:45:00.000Z', 106, 99, 'MISSING')]);
    assert.equal(result.outcome, 'WIN', 'a missing field is not evidence of no trading');
    assert.equal(result.target1Hit, true);
    assert.equal(result.zeroVolumeBarsSkipped, 0);
    assert.equal(result.unverifiedVolumeBarsSkipped, 0);
    assert.equal(result.volumeStatePolicy, 'BAR_VOLUME_STATE_APPLIED');
  });

  it('keeps legacy callers without volume evidence byte-identical in behaviour', () => {
    const withVolumeState = evaluate([bar('2026-12-02T15:45:00.000Z', 106, 99, 'POSITIVE')]);
    const legacy = evaluate([bar('2026-12-02T15:45:00.000Z', 106, 99)]);
    assert.equal(legacy.volumeStatePolicy, 'NO_VOLUME_EVIDENCE');
    assert.equal(legacy.outcome, withVolumeState.outcome);
    assert.equal(legacy.returnPercent, withVolumeState.returnPercent);
    assert.equal(legacy.mfePercent, withVolumeState.mfePercent);
    assert.equal(legacy.untradableTouches?.length, 0);
  });

  it('does not use the close of a trailing zero-volume bar as the evaluation close', () => {
    const result = evaluate([
      bar('2026-12-02T15:45:00.000Z', 102, 99, 'POSITIVE'),
      bar('2026-12-02T16:00:00.000Z', 120, 118, 'ZERO'),
    ]);
    assert.equal(result.outcome, 'EXPIRED');
    assert.equal(result.returnPercent, 0.5, 'return comes from the last tradable bar close (100.5)');
  });

  it('preserves zero-volume state through post-bar normalization', () => {
    const provenance = normalizePostSignalBars({
      signalId: 'scan-zero-volume', symbol: 'MEMEUSDT', market: 'CRYPTO_FUTURES', granularity: '15m',
      source: 'bitget-public:history-candles', floorIso: DATA_AT, evaluatedAtIso: EVALUATED_AT,
      bars: [
        { timestamp: '2026-12-02T15:45:00.000Z', open: 100, high: 106, low: 99, close: 104, volume: 0 },
        { timestamp: '2026-12-02T16:00:00.000Z', open: 104, high: 105, low: 101, close: 102, volume: 12.5, turnover: 1275 },
        { timestamp: '2026-12-02T16:15:00.000Z', open: 102, high: 103, low: 100, close: 101, volume: null },
        { timestamp: '2026-12-02T16:30:00.000Z', open: 101, high: 102, low: 100, close: 101 },
      ],
    });
    assert.deepEqual(provenance.bars.map((row) => row.volumeState), ['ZERO', 'POSITIVE', 'NULL', 'MISSING']);
    const evidence = provenance.volumeEvidence;
    assert.ok(evidence);
    assert.equal(evidence.zero, 1);
    assert.equal(evidence.nullValue, 1);
    assert.equal(evidence.missingField, 1);
  });

  it('records zero-volume evidence in the batch report without changing the stored outcome schema', async () => {
    const repository = new MemoryRepository();
    const event = planEvent();
    await persistSignalEvent(repository, event);
    const bars = [
      bar('2026-12-02T15:45:00.000Z', 106, 99, 'ZERO'),
      bar('2026-12-02T16:15:00.000Z', 101, 98, 'POSITIVE'),
    ];
    const report = await runScannerOutcomeBatch({
      repository, ownerId: 'user-zero', events: [event], barsFor: () => bars,
      evaluatedAtIso: EVALUATED_AT, resolutionSource: 'TEST_ZERO_VOLUME',
    });
    assert.equal(report.resolved, 1);
    assert.equal(report.accountingIdentityHolds, true);
    const item = report.items[0]!;
    assert.equal(item.status, 'RESOLVED');
    assert.ok(item.reasons.includes('ZERO_VOLUME_BAR_TOUCH_SKIPPED'));
    const stored = await repository.getOutcome('user-zero', `scan-outcome:${event.signalId}`);
    assert.ok(stored);
    assert.deepEqual(Object.keys(stored).sort(), [
      'entryTime', 'executionAuthority', 'exitTime', 'grossPnl', 'grossReturnPercent', 'holdingDurationMs',
      'maePercent', 'mfePercent', 'netPnl', 'netReturnPercent', 'outcome', 'outcomeId', 'ownerId',
      'resolutionSource', 'resolvedAt', 'schemaVersion', 'signalId', 'source', 'targetBeforeStop', 'totalCost',
    ]);
    assert.equal(stored.outcome, 'EXPIRED', 'the zero-volume touch alone does not decide');
    assert.equal(stored.grossPnl, null);
    assert.equal(stored.netReturnPercent, null);
  });

  it('keeps an already resolved outcome untouched when the zero-volume rule re-evaluates', async () => {
    const repository = new MemoryRepository();
    const event = planEvent();
    await persistSignalEvent(repository, event);
    const bars = [
      bar('2026-12-02T15:45:00.000Z', 106, 99, 'ZERO'),
      bar('2026-12-02T16:15:00.000Z', 106, 100, 'POSITIVE'),
    ];
    const first = await runScannerOutcomeBatch({
      repository, ownerId: 'user-zero', events: [event], barsFor: () => bars,
      evaluatedAtIso: EVALUATED_AT, resolutionSource: 'TEST_ZERO_VOLUME',
    });
    assert.equal(first.resolved, 1);
    const stored = await repository.getOutcome('user-zero', `scan-outcome:${event.signalId}`);
    // 같은 입력 재실행 → 덮어쓰지 않고 ALREADY_RESOLVED.
    const replay = await runScannerOutcomeBatch({
      repository, ownerId: 'user-zero', events: [event], barsFor: () => bars,
      evaluatedAtIso: EVALUATED_AT, resolutionSource: 'TEST_ZERO_VOLUME',
    });
    assert.equal(replay.alreadyResolved, 1);
    assert.equal(replay.conflicts, 0);
    assert.deepEqual(await repository.getOutcome('user-zero', `scan-outcome:${event.signalId}`), stored);
    // 규칙 영향으로 결과가 달라지는 재평가는 CONFLICT로 분리되고 원본은 남는다.
    const changed = await runScannerOutcomeBatch({
      repository, ownerId: 'user-zero', events: [event],
      barsFor: () => [bar('2026-12-02T15:45:00.000Z', 101, 94, 'POSITIVE')],
      evaluatedAtIso: EVALUATED_AT, resolutionSource: 'TEST_ZERO_VOLUME',
    });
    assert.equal(changed.conflicts, 1);
    assert.equal(changed.items[0]!.code, 'EXISTING_OUTCOME_DIFFERS');
    assert.deepEqual(await repository.getOutcome('user-zero', `scan-outcome:${event.signalId}`), stored);
  });

  it('still requires source-confirmed bars before a zero-volume slot can be called NO_TRADE', () => {
    // 이 계약은 24차 복구 경로에 있다 — 0 거래 봉이 원천에서 확인되지 않으면 noTrade가 아니다.
    // 여기서는 평가 경로가 '봉 부재'를 0 거래로 바꾸지 않았는지만 확인한다.
    const result = evaluate([]);
    assert.equal(result.usableBars, 0);
    assert.equal(result.zeroVolumeBarsSkipped, 0);
    assert.equal(result.outcome, 'EXPIRED');
  });
});
