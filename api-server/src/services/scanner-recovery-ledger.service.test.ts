import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  RecoveryLedgerDataMismatchError,
  RecoveryLedgerIntegrityError,
  barHashOf,
  createRecoveryLedgerStore,
  inspectRecoveryLedger,
  rawBarsFromRecord,
  readRecoveryLedger,
  recoveryReportFromRecord,
  summarizeRecoveryLedger,
} from './scanner-recovery-ledger.service';
import { missingSlotsOf, recoverMissingBars, runScannerOutcomeBatchWithRecovery } from './scanner-missing-bar-recovery.service';
import {
  YAHOO_POST_BARS_SOURCE,
  normalizePostSignalBars,
  type PostBarProvenance,
  type PostBarsFetcher,
  type RawSourceBar,
} from './scanner-post-bars.service';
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
const SLOT_TIMES = Array.from({ length: 4 }, (_, index) => Date.parse('2026-12-01T00:30:00.000Z') + index * 900_000);

function bar(ms: number, close = 100, spread = 1): RawSourceBar {
  return { sourceTimestamp: String(ms), timestamp: ms, open: close, high: close + spread, low: close - spread, close };
}

function provenance(): PostBarProvenance {
  return normalizePostSignalBars({
    signalId: 'ledger-s1', symbol: '005930', market: 'KR_STOCK', granularity: '15m', source: YAHOO_POST_BARS_SOURCE,
    floorIso: '2026-12-01T00:00:00.000Z', evaluatedAtIso: EVALUATED_AT, observedAtIso: EVALUATED_AT,
    bars: [bar(Date.parse('2026-12-01T00:15:00.000Z')), bar(Date.parse('2026-12-01T01:30:00.000Z'))],
  });
}

function tempLedger(): { dir: string; file: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recovery-ledger-'));
  return { dir, file: path.join(dir, 'recovery-ledger.jsonl'), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const fetcherReturning = (bars: readonly RawSourceBar[]): PostBarsFetcher => async () => bars;

describe('recovery ledger (P3-SIGNAL-EVAL-RECOVERY-LEDGER)', () => {
  it('appends one verified record with key, raw/normalized timestamps and data hashes', async () => {
    const { file, cleanup } = tempLedger();
    try {
      const store = createRecoveryLedgerStore({ path: file });
      const bars = SLOT_TIMES.map((ms) => bar(ms));
      const { report } = await recoverMissingBars({ provenance: provenance(), evaluatedAtIso: EVALUATED_AT, fetchCandles: fetcherReturning(bars) });
      const { inserted, record } = store.append({ report, bars, barMs: 900_000, source: YAHOO_POST_BARS_SOURCE });
      assert.equal(inserted, true);
      assert.equal(record.idempotencyKey, report.idempotencyKey);
      assert.match(record.idempotencyKey, /^recover-[0-9a-f]{32}$/u);
      assert.equal(record.recovered.length, 4);
      assert.equal(record.recovered[0]!.sourceTimestamp, String(SLOT_TIMES[0]));
      assert.equal(record.recovered[0]!.normalizedIso, new Date(SLOT_TIMES[0]!).toISOString());
      assert.equal(record.recovered[0]!.barHash, barHashOf(bars[0]!));
      assert.equal(record.dataIntegrity, 'VERIFIED');
      assert.equal(record.outcome, 'RECOVERED');
      assert.equal(record.executionAuthority, 'NONE');
      assert.equal(readRecoveryLedger(file).length, 1);
      assert.deepEqual(rawBarsFromRecord(record)[0], bars[0]);
      assert.equal(recoveryReportFromRecord(record).recoveredCount, 4);
    } finally { cleanup(); }
  });

  it('writes atomically: a failed write leaves the previous ledger intact and records nothing', async () => {
    const { file, cleanup } = tempLedger();
    try {
      const bars = SLOT_TIMES.map((ms) => bar(ms));
      const { report } = await recoverMissingBars({ provenance: provenance(), evaluatedAtIso: EVALUATED_AT, fetchCandles: fetcherReturning(bars) });
      const good = createRecoveryLedgerStore({ path: file });
      assert.equal(good.append({ report, bars, barMs: 900_000 }).inserted, true);
      const before = fs.readFileSync(file, 'utf8');

      const failing = createRecoveryLedgerStore({
        path: file,
        fs: { ...fs, renameSync: () => { throw new Error('EIO'); } } as unknown as typeof fs,
      });
      const other = { ...report, idempotencyKey: 'recover-deadbeefdeadbeefdeadbeefdeadbeef' };
      assert.throws(() => failing.append({ report: other, bars, barMs: 900_000 }), /SCANNER_RECOVERY_LEDGER_WRITE_FAILED/u);
      assert.equal(fs.readFileSync(file, 'utf8'), before, 'the ledger is unchanged after a failed write');
      assert.equal(fs.readdirSync(path.dirname(file)).filter((name) => name.includes('.tmp-')).length, 0, 'no temp file is left behind');
      // 재시도는 성공해야 한다.
      assert.equal(good.append({ report: other, bars, barMs: 900_000 }).inserted, true);
      assert.equal(readRecoveryLedger(file).length, 2);
    } finally { cleanup(); }
  });

  it('never duplicates a record for the same idempotency key, even from two stores', async () => {
    const { file, cleanup } = tempLedger();
    try {
      const bars = SLOT_TIMES.map((ms) => bar(ms));
      const { report } = await recoverMissingBars({ provenance: provenance(), evaluatedAtIso: EVALUATED_AT, fetchCandles: fetcherReturning(bars) });
      const a = createRecoveryLedgerStore({ path: file });
      const b = createRecoveryLedgerStore({ path: file });
      const results = await Promise.all([
        a.runExclusive(async () => a.append({ report, bars, barMs: 900_000 })),
        b.runExclusive(async () => b.append({ report, bars, barMs: 900_000 })),
        a.append.bind(a, { report, bars, barMs: 900_000 }),
      ].map((work) => Promise.resolve(typeof work === 'function' ? work() : work)));
      assert.equal(results.filter((row) => row.inserted).length >= 1, true);
      assert.equal(readRecoveryLedger(file).length, 1, 'one key → exactly one record');
      assert.deepEqual(inspectRecoveryLedger(file).duplicateKeys, [], 'no duplicate key inside the ledger');
    } finally { cleanup(); }
  });

  it('fails closed on a corrupt ledger instead of silently returning an empty state', async () => {
    const { file, cleanup } = tempLedger();
    try {
      const bars = SLOT_TIMES.map((ms) => bar(ms));
      const { report } = await recoverMissingBars({ provenance: provenance(), evaluatedAtIso: EVALUATED_AT, fetchCandles: fetcherReturning(bars) });
      const store = createRecoveryLedgerStore({ path: file });
      store.append({ report, bars, barMs: 900_000 });
      fs.appendFileSync(file, '{"broken": \n', 'utf8');
      const inspection = inspectRecoveryLedger(file);
      assert.deepEqual(inspection.corruptLines, [2]);
      assert.equal(inspection.truncatedTail, true);
      assert.throws(() => readRecoveryLedger(file), (error: unknown) => error instanceof RecoveryLedgerIntegrityError);
      assert.equal(fs.readFileSync(file, 'utf8').includes('{"broken"'), true, 'the corrupt file is not replaced by an empty one');
    } finally { cleanup(); }
  });

  it('detects sequence reversals as corruption', async () => {
    const { file, cleanup } = tempLedger();
    try {
      const bars = SLOT_TIMES.map((ms) => bar(ms));
      const { report } = await recoverMissingBars({ provenance: provenance(), evaluatedAtIso: EVALUATED_AT, fetchCandles: fetcherReturning(bars) });
      const store = createRecoveryLedgerStore({ path: file });
      store.append({ report, bars, barMs: 900_000 });
      const row = JSON.parse(fs.readFileSync(file, 'utf8').trim());
      fs.appendFileSync(file, `${JSON.stringify({ ...row, idempotencyKey: 'recover-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', sequence: 0 })}\n`, 'utf8');
      const inspection = inspectRecoveryLedger(file);
      assert.deepEqual(inspection.reversals, [2]);
      assert.throws(() => readRecoveryLedger(file), RecoveryLedgerIntegrityError);
    } finally { cleanup(); }
  });

  it('reports a lock timeout explicitly and allows a retry', async () => {
    const { file, cleanup } = tempLedger();
    try {
      const bars = SLOT_TIMES.map((ms) => bar(ms));
      const { report } = await recoverMissingBars({ provenance: provenance(), evaluatedAtIso: EVALUATED_AT, fetchCandles: fetcherReturning(bars) });
      fs.writeFileSync(`${file}.lock`, 'other-process', 'utf8');
      const store = createRecoveryLedgerStore({ path: file, lockRetries: 1, lockRetryMs: 0 });
      assert.throws(() => store.append({ report, bars, barMs: 900_000 }), /SCANNER_RECOVERY_LEDGER_LOCK_TIMEOUT/u);
      assert.equal(fs.existsSync(file), false, 'nothing was written while the lock was held');
      fs.unlinkSync(`${file}.lock`);
      assert.equal(store.append({ report, bars, barMs: 900_000 }).inserted, true);
    } finally { cleanup(); }
  });

  it('refuses to record a "success" when the recovered candle data is absent or its hash differs', async () => {
    const { file, cleanup } = tempLedger();
    try {
      const bars = SLOT_TIMES.map((ms) => bar(ms));
      const { report } = await recoverMissingBars({ provenance: provenance(), evaluatedAtIso: EVALUATED_AT, fetchCandles: fetcherReturning(bars) });
      const store = createRecoveryLedgerStore({ path: file });
      assert.throws(() => store.append({ report, bars: bars.slice(1), barMs: 900_000 }), (error: unknown) => error instanceof RecoveryLedgerDataMismatchError);
      assert.equal(fs.existsSync(file), false);
      const tampered = bars.map((row, index) => index === 0 ? { ...row, close: row.close + 1 } : row);
      assert.throws(() => store.append({ report, bars: tampered, barMs: 900_000 }), /TIMESTAMP_MISMATCH|VALUE_MISMATCH|BAR_ABSENT/u);
      assert.equal(fs.existsSync(file), false, 'no record is written for unverifiable data');
    } finally { cleanup(); }
  });

  it('reuses a verified record after a process restart instead of re-querying', async () => {
    const { file, cleanup } = tempLedger();
    try {
      const bars = SLOT_TIMES.map((ms) => bar(ms, 100 + ms % 5));
      let fetches = 0;
      const first = await recoverMissingBars({
        provenance: provenance(), evaluatedAtIso: EVALUATED_AT,
        fetchCandles: async () => { fetches += 1; return bars; },
        ledger: createRecoveryLedgerStore({ path: file }),
      });
      assert.equal(first.ledger.recorded, true);
      assert.equal(fetches, 1);
      assert.equal(readRecoveryLedger(file).length, 1);

      // "새 프로세스": 같은 파일에서 새 저장소를 열고 같은 복구를 다시 요청한다.
      const reopened = createRecoveryLedgerStore({ path: file });
      const second = await recoverMissingBars({
        provenance: provenance(), evaluatedAtIso: EVALUATED_AT,
        fetchCandles: async () => { fetches += 1; return bars; },
        ledger: reopened,
      });
      assert.equal(fetches, 1, 'the ledger hit prevents a second source call');
      assert.equal(second.ledger.reused, true);
      assert.equal(second.report.idempotencyKey, first.report.idempotencyKey);
      assert.equal(second.report.recoveredCount, first.report.recoveredCount);
      assert.deepEqual(second.recoveredBars, first.recoveredBars);
      assert.equal(readRecoveryLedger(file).length, 1, 'no duplicate record after restart');
    } finally { cleanup(); }
  });

  it('keeps ledger counts and outcome counts as separate metrics with the slot identity intact', async () => {
    const { file, cleanup } = tempLedger();
    try {
      const bars = SLOT_TIMES.slice(0, 3).map((ms) => bar(ms));
      const { report } = await recoverMissingBars({ provenance: provenance(), evaluatedAtIso: EVALUATED_AT, fetchCandles: fetcherReturning(bars) });
      assert.equal(report.missingSlotsBefore, report.recoveredCount + report.residualCount + report.unresolvedCount);
      const store = createRecoveryLedgerStore({ path: file });
      store.append({ report, bars, barMs: 900_000 });
      const summary = store.summarize();
      assert.equal(summary.records, 1);
      assert.equal(summary.recoveredBars, 3);
      assert.equal(summary.residualSlots, 1);
      assert.equal(summary.identityHolds, true);
      assert.equal(summary.verified, 1);
      assert.equal(summary.outcomes.PARTIAL, 1);
      assert.equal(summary.outcomes.WIN, undefined, 'recovery counts are not performance counts');
    } finally { cleanup(); }
  });

  it('runs the batch with a ledger: first run records, second run reuses, outcomes never duplicate', async () => {
    const { file, cleanup } = tempLedger();
    try {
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

      let fetchCalls = 0;
      const fetchCandles: PostBarsFetcher = async (request) => {
        fetchCalls += 1;
        if (request.fromMs < Date.parse('2026-12-01T00:14:00.000Z')) {
          return [bar(Date.parse('2026-12-01T00:15:00.000Z'), 100, 1), bar(Date.parse('2026-12-01T01:00:00.000Z'), 100, 1)];
        }
        return [{ sourceTimestamp: 'raw-0045', timestamp: Date.parse('2026-12-01T00:45:00.000Z'), open: 100, high: 106, low: 99, close: 105 }];
      };

      const first = await runScannerOutcomeBatchWithRecovery({
        repository: repo, ownerId: 'user-a', events: [event], evaluatedAtIso: '2026-12-01T07:00:00.000Z',
        fetchCandles, maxEvents: 1, maxRecoverySignals: 1, ledger: createRecoveryLedgerStore({ path: file }),
      });
      assert.equal(first.ledgerTotals.recorded, 1);
      assert.equal(first.report.resolved, 1);
      const stored = await repo.listOutcomes('user-a');
      assert.equal(stored[0]!.outcome, 'WIN');
      const callsAfterFirst = fetchCalls;

      // "재시작": 새 저장소 인스턴스로 다시 실행
      const second = await runScannerOutcomeBatchWithRecovery({
        repository: repo, ownerId: 'user-a', events: [event], evaluatedAtIso: '2026-12-01T07:00:00.000Z',
        fetchCandles, maxEvents: 1, maxRecoverySignals: 1, ledger: createRecoveryLedgerStore({ path: file }),
      });
      assert.equal(second.ledgerTotals.reused, 1);
      assert.equal(second.report.alreadyResolved, 1);
      assert.equal(fetchCalls, callsAfterFirst + 1, 'the primary fetch still happens, but the recovery re-query does not');
      assert.deepEqual(await repo.listOutcomes('user-a'), stored, 'no duplicate or changed outcome');
      assert.equal(readRecoveryLedger(file).length, 1);
    } finally { cleanup(); }
  });

  it('skips a signal with no calendar-proven missing slots (nothing to ledger)', async () => {
    const provenanceNoGap = normalizePostSignalBars({
      signalId: 'ledger-s2', symbol: '005930', market: 'KR_STOCK', granularity: '15m', source: YAHOO_POST_BARS_SOURCE,
      floorIso: '2026-12-01T00:00:00.000Z', evaluatedAtIso: EVALUATED_AT, observedAtIso: EVALUATED_AT,
      bars: [bar(Date.parse('2026-12-01T00:15:00.000Z')), bar(Date.parse('2026-12-01T00:30:00.000Z'))],
    });
    assert.equal(missingSlotsOf(provenanceNoGap).slots.length, 0);
    let calls = 0;
    const result = await recoverMissingBars({
      provenance: provenanceNoGap, evaluatedAtIso: EVALUATED_AT,
      fetchCandles: async () => { calls += 1; return []; },
    });
    assert.equal(calls, 0);
    assert.equal(result.report.idempotencyKey.length > 0, true);
    assert.equal(result.ledger.recorded, false);
  });
});
