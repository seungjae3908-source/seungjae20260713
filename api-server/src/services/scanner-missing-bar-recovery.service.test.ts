import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  YAHOO_POST_BARS_SOURCE,
  normalizePostSignalBars,
  parseBitgetCandles,
  type PostBarProvenance,
  type PostBarsFetcher,
  type RawSourceBar,
} from './scanner-post-bars.service';
import {
  defaultRecoveryAttempts,
  mergeRecoveredBars,
  missingSlotsOf,
  recoverMissingBars,
  runScannerOutcomeBatchWithRecovery,
} from './scanner-missing-bar-recovery.service';
import { planScannerSignalEvents } from './scanner-natural-signal.service';
import {
  persistSignalEvent,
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
  async listSignals(owner: string) { return [...this.signals.values()].filter((row) => row.ownerId === owner); }
  async listOutcomes(owner: string) { return [...this.outcomes.values()].filter((row) => row.ownerId === owner); }
}

const CODE_SHA = 'e2194b3f82394c10a0d7b239e48b8c82a19b0b1e0b8636c083b7dbc6ba66b873';
const EVALUATED_AT = '2026-12-01T07:00:00.000Z';
const FLOOR_AT = '2026-12-01T00:00:00.000Z';

/** 09:15 KST 봉 다음에 12:00 KST 봉 → 09:30~11:45 슬롯 10개가 MISSING. */
const SLOT_TIMES = Array.from({ length: 10 }, (_, index) => Date.parse('2026-12-01T00:30:00.000Z') + index * 900_000);

function bar(ms: number, close = 100, spread = 1): RawSourceBar {
  return { sourceTimestamp: String(ms), timestamp: ms, open: close, high: close + spread, low: close - spread, close };
}

function krProvenance(): PostBarProvenance {
  return normalizePostSignalBars({
    signalId: 's1', symbol: '005930', market: 'KR_STOCK', granularity: '15m',
    source: YAHOO_POST_BARS_SOURCE,
    floorIso: FLOOR_AT, evaluatedAtIso: EVALUATED_AT, observedAtIso: EVALUATED_AT,
    bars: [bar(Date.parse('2026-12-01T00:15:00.000Z'), 100, 1), bar(Date.parse('2026-12-01T03:00:00.000Z'), 101, 1)],
  });
}

function fetcherReturning(barsFor: (request: { fromMs: number; toMs: number; limit: number }) => readonly RawSourceBar[]): PostBarsFetcher {
  return async (request) => barsFor({ fromMs: request.fromMs, toMs: request.toMs, limit: request.limit });
}

describe('missing bar recovery (P3-SIGNAL-EVAL-MISSING-BAR-RECOVERY)', () => {
  it('finds only the slots proven missing by the calendar, never session breaks', () => {
    const provenance = krProvenance();
    assert.equal(provenance.missingGaps, 1);
    const { slots } = missingSlotsOf(provenance);
    assert.equal(slots.length, 10);
    assert.equal(new Date(slots[0]!).toISOString(), '2026-12-01T00:30:00.000Z');
    assert.equal(new Date(slots[9]!).toISOString(), '2026-12-01T02:45:00.000Z');

    // 밤샘 공백만 있는 경우 → MISSING 슬롯 없음(재조회 대상 아님)
    const overnight = normalizePostSignalBars({
      signalId: 's2', symbol: '005930', market: 'KR_STOCK', granularity: '15m', source: YAHOO_POST_BARS_SOURCE,
      floorIso: FLOOR_AT, evaluatedAtIso: '2026-12-02T07:00:00.000Z', observedAtIso: '2026-12-02T07:00:00.000Z',
      bars: [bar(Date.parse('2026-12-01T06:15:00.000Z')), bar(Date.parse('2026-12-02T00:00:00.000Z'))],
    });
    assert.equal(overnight.missingGaps, 0);
    assert.equal(missingSlotsOf(overnight).slots.length, 0);
    // 24시간 시장은 달력 근거가 없으므로 21차에는 재조회 대상이 아니었다.
    // 23차부터는 '봉 연속성'으로 후보만 만들고(10 슬롯), 원천 확인 전에는 결측으로 확정하지 않는다.
    const crypto = normalizePostSignalBars({
      signalId: 's3', symbol: 'BTCUSDT', market: 'CRYPTO_FUTURES', granularity: '15m', source: 'bitget',
      floorIso: FLOOR_AT, evaluatedAtIso: EVALUATED_AT, observedAtIso: EVALUATED_AT,
      bars: [bar(Date.parse('2026-12-01T00:15:00.000Z')), bar(Date.parse('2026-12-01T03:00:00.000Z'))],
    });
    assert.equal(crypto.calendarId, null);
    const cryptoSlots = missingSlotsOf(crypto);
    assert.equal(cryptoSlots.evidenceKind, 'CONTINUITY');
    assert.equal(cryptoSlots.slots.length, 10);
    assert.equal(crypto.missingGaps, 0, 'continuity alone never becomes a calendar-proven MISSING');
    assert.equal(crypto.gapSamples[0]!.stage, 'GAP_DETECTED');
  });

  it('recovers missing bars from the public source and keeps both raw and normalized timestamps', async () => {
    const provenance = krProvenance();
    const { report, recoveredBars } = await recoverMissingBars({
      provenance,
      evaluatedAtIso: EVALUATED_AT,
      fetchCandles: fetcherReturning(() => SLOT_TIMES.map((ms) => bar(ms, 100 + ms % 7))),
    });
    assert.equal(report.missingSlotsBefore, 10);
    assert.equal(report.recoveredCount, 10);
    assert.equal(report.residualCount, 0);
    assert.equal(report.unresolvedCount, 0);
    assert.equal(report.recovered[0]!.sourceTimestamp, String(SLOT_TIMES[0]));
    assert.equal(report.recovered[0]!.normalizedIso, new Date(SLOT_TIMES[0]!).toISOString());
    assert.equal(recoveredBars.length, 10);
    assert.equal(recoveredBars[0]!.sourceTimestamp, String(SLOT_TIMES[0]), 'the raw source timestamp survives normalization');
    assert.ok(recoveredBars.every((row) => row.high > row.low), 'real OHLC is kept, never zero-filled');
    assert.match(report.idempotencyKey, /^recover-[0-9a-f]{32}$/u);
  });

  it('splits partial recovery into recovered and still-missing counts', async () => {
    const provenance = krProvenance();
    const partial = SLOT_TIMES.slice(0, 7);
    const { report } = await recoverMissingBars({
      provenance, evaluatedAtIso: EVALUATED_AT,
      fetchCandles: fetcherReturning(() => partial.map((ms) => bar(ms))),
    });
    assert.equal(report.recoveredCount, 7);
    assert.equal(report.residualCount, 3, '7 recovered + 3 residual = the 10 predicted slots');
    assert.equal(report.residualSlots.length, 3);
    assert.deepEqual(report.residualSlots, SLOT_TIMES.slice(7).map((ms) => new Date(ms).toISOString()));
    assert.equal(report.missingSlotsBefore, report.recoveredCount + report.residualCount + report.unresolvedCount);
  });

  it('never reports a fetch failure as missing data', async () => {
    const provenance = krProvenance();
    const { report } = await recoverMissingBars({
      provenance, evaluatedAtIso: EVALUATED_AT,
      fetchCandles: async () => { throw new Error('UPBIT_HTTP_429'); },
    });
    assert.equal(report.recoveredCount, 0);
    assert.equal(report.residualCount, 0, 'a failed re-query cannot prove the bars are missing');
    assert.equal(report.unresolvedCount, 10);
    assert.equal(report.attempts[0]!.fetchFailed, true);
    assert.equal(report.attempts[0]!.fetchError, 'UPBIT_HTTP_429');
    assert.equal(report.unresolvedByFetchFailure.length, 10);
  });

  it('retries with a second bounded window and recovers the remainder', async () => {
    const provenance = krProvenance();
    let calls = 0;
    const { report } = await recoverMissingBars({
      provenance, evaluatedAtIso: EVALUATED_AT,
      attempts: defaultRecoveryAttempts(missingSlotsOf(provenance).slots, 900_000).concat([Object.freeze({ label: 'retry', fromMs: SLOT_TIMES[0]!, toMs: SLOT_TIMES[9]! + 900_000, limit: 20 })]),
      fetchCandles: async () => {
        calls += 1;
        return calls === 1 ? [bar(SLOT_TIMES[0]!)] : SLOT_TIMES.slice(1).map((ms) => bar(ms));
      },
    });
    assert.equal(calls, 2);
    assert.equal(report.recoveredCount, 10);
    assert.equal(report.residualCount, 0);
    assert.deepEqual(report.attempts.map((row) => row.label), ['primary', 'retry']);
  });

  it('blocks look-ahead and invalid OHLC: only closed, valid bars are adopted', async () => {
    const provenance = krProvenance();
    const { report, recoveredBars } = await recoverMissingBars({
      provenance, evaluatedAtIso: EVALUATED_AT,
      fetchCandles: fetcherReturning(() => [
        bar(SLOT_TIMES[0]!),
        bar(Date.parse(EVALUATED_AT)), // 평가 시각 봉 = 형성 중/미래 → 채택 금지
        { sourceTimestamp: 'bad', timestamp: SLOT_TIMES[1]!, open: 100, high: 90, low: 110, close: 100 }, // high<low
      ]),
    });
    assert.equal(report.recoveredCount, 1, 'only the valid, closed bar is adopted');
    assert.equal(report.residualCount, 9);
    const msOf = (row: { timestamp: string | number }) => typeof row.timestamp === 'number' ? row.timestamp : Date.parse(String(row.timestamp));
    assert.ok(recoveredBars.every((row) => msOf(row) < Date.parse(EVALUATED_AT)));
    assert.equal(report.attempts[0]!.accepted, 1);
  });

  it('is idempotent: the same slots produce the same key and the same report', async () => {
    const provenance = krProvenance();
    const fetchCandles = fetcherReturning(() => SLOT_TIMES.slice(0, 4).map((ms) => bar(ms)));
    const first = await recoverMissingBars({ provenance, evaluatedAtIso: EVALUATED_AT, fetchCandles });
    const second = await recoverMissingBars({ provenance, evaluatedAtIso: EVALUATED_AT, fetchCandles });
    assert.equal(first.report.idempotencyKey, second.report.idempotencyKey);
    assert.deepEqual(first.report, second.report);
  });

  it('merges recovered bars without duplicating or reordering existing bars', () => {
    const provenance = krProvenance();
    const merged = mergeRecoveredBars(provenance.bars, SLOT_TIMES.slice(0, 3).map((ms) => bar(ms)), 900_000, Date.parse(FLOOR_AT), Date.parse(EVALUATED_AT));
    assert.equal(merged.length, provenance.bars.length + 3);
    const times = merged.map((row) => Date.parse(row.timestamp));
    assert.deepEqual([...times].sort((a, b) => a - b), times, 'merged bars are sorted');
    assert.equal(new Set(times).size, times.length, 'no duplicate bar times');
    // 중복 시각을 다시 병합해도 길이가 늘지 않는다.
    const again = mergeRecoveredBars(merged, SLOT_TIMES.slice(0, 3).map((ms) => bar(ms)), 900_000, Date.parse(FLOOR_AT), Date.parse(EVALUATED_AT));
    assert.equal(again.length, merged.length);
  });

  it('runs the batch with recovery: a recovered bar can resolve the signal, and a re-run stays idempotent', async () => {
    const scannedAt = '2026-12-01T00:00:00.000Z';
    const { events } = planScannerSignalEvents({
      scan: {
        scannedAt, granularity: '15m',
        candidates: [{
          symbol: '005930', signal: 'LONG_CANDIDATE', grade: 'A', score: 80,
          entryRef: 100, stopRef: 95, stopDistPct: 5, targetPct: 5, targetRef: 105,
          barTs: Date.parse(scannedAt), lastBarTs: Date.parse(scannedAt), tags: ['X'],
          dataQuality: { stale: false, closedBars: 59 },
        }],
        gatePolicy: { directionMargin: 0, confirmBars: 1, regimeFilter: 'off', adxMin: 18 },
        directionPolicy: { longOnly: false, allowShort: true, maxCandidates: 10 },
        dataQuality: { staleBars: 0 },
      },
      ownerId: 'user-a', createdAtIso: scannedAt, researchCodeSha: CODE_SHA,
    });
    const event = { ...events[0]!, snapshot: { ...events[0]!.snapshot, market: 'KR_STOCK' as const } };
    const repo = new MemoryRepository();
    await persistSignalEvent(repo, event);

    const fetchCandles: PostBarsFetcher = async (request) => {
      // 같은 요청에는 같은 응답을 준다(멱등성 검증이 조회 순서에 의존하지 않도록).
      if (request.fromMs < Date.parse('2026-12-01T00:14:00.000Z')) {
        // 최초 조회: 09:15 봉 다음이 10:00 봉 → 09:30/09:45 슬롯이 MISSING
        return [bar(Date.parse('2026-12-01T00:15:00.000Z'), 100, 1), bar(Date.parse('2026-12-01T01:00:00.000Z'), 100, 1)];
      }
      // 재조회: 목표가(105)를 건드린 실제 봉 — 누락 슬롯(09:45)에만 채택되어야 한다.
      return [{ sourceTimestamp: '1796-raw', timestamp: Date.parse('2026-12-01T00:45:00.000Z'), open: 100, high: 106, low: 99, close: 105 }];
    };

    const first = await runScannerOutcomeBatchWithRecovery({
      repository: repo, ownerId: 'user-a', events: [event],
      evaluatedAtIso: '2026-12-01T07:00:00.000Z', fetchCandles, maxEvents: 1, maxRecoverySignals: 1,
    });
    assert.ok(first.recoveryTotals.missingSlotsBefore > 0, 'a calendar-proven gap was found');
    assert.ok(first.recoveryTotals.recoveredBars > 0, 'the re-query recovered real bars');
    assert.equal(first.report.resolved + first.report.pending + first.report.conflicts + first.report.missing + first.report.errors, first.report.accountedEvents);
    const stored = await repo.listOutcomes('user-a');
    assert.equal(stored.length, 1);
    assert.equal(stored[0]!.outcome, 'WIN', 'the recovered bar resolved the signal');
    assert.equal(stored[0]!.grossPnl, null, 'no cost model → money fields stay null');
    assert.equal(stored[0]!.netReturnPercent, null);

    const second = await runScannerOutcomeBatchWithRecovery({
      repository: repo, ownerId: 'user-a', events: [event],
      evaluatedAtIso: '2026-12-01T07:00:00.000Z', fetchCandles, maxEvents: 1, maxRecoverySignals: 1,
    });
    assert.equal(second.report.resolved, 0);
    assert.equal(second.report.alreadyResolved, 1, 'recovery never inserts a duplicate outcome');
    assert.deepEqual(await repo.listOutcomes('user-a'), stored, 'existing outcomes are preserved byte for byte');
  });

  it('does not re-query a signal whose gaps are a session break (no wasted calls)', async () => {
    const provenance = normalizePostSignalBars({
      signalId: 's4', symbol: '005930', market: 'KR_STOCK', granularity: '15m', source: YAHOO_POST_BARS_SOURCE,
      floorIso: FLOOR_AT, evaluatedAtIso: '2026-12-02T07:00:00.000Z', observedAtIso: '2026-12-02T07:00:00.000Z',
      bars: [bar(Date.parse('2026-12-01T06:15:00.000Z')), bar(Date.parse('2026-12-02T00:00:00.000Z'))],
    });
    let calls = 0;
    const { report } = await recoverMissingBars({
      provenance, evaluatedAtIso: '2026-12-02T07:00:00.000Z',
      fetchCandles: async () => { calls += 1; return []; },
    });
    assert.equal(calls, 0);
    assert.equal(report.missingSlotsBefore, 0);
    assert.equal(report.recoveredCount, 0);
  });

  it('parses Bitget candles preserving the exchange timestamp as the raw source value', () => {
    const [row] = parseBitgetCandles([[1796232600000, '59455', '59557.4', '59451.2', '59488.7', '298.3899', '17755025.68799']]);
    assert.equal(row!.sourceTimestamp, '1796232600000');
    assert.equal(row!.timestamp, 1796232600000);
  });
});
