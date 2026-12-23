import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  planScannerSignalEvents,
} from './scanner-natural-signal.service';
import {
  BITGET_POST_BARS_SOURCE,
  collectScannerPostBars,
  createBitgetPostSignalCandleFetcher,
  isValidCandle,
  normalizePostSignalBars,
  parseBitgetCandles,
  runScannerOutcomeBatchFromSource,
  type RawSourceBar,
} from './scanner-post-bars.service';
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
  async listSignals(owner: string) { return [...this.signals.entries()].filter(([k]) => k.startsWith(`${owner}:`)).map(([, v]) => v); }
  async listOutcomes(owner: string) { return [...this.outcomes.entries()].filter(([k]) => k.startsWith(`${owner}:`)).map(([, v]) => v); }
}

const CODE_SHA = 'e2194b3f82394c10a0d7b239e48b8c82a19b0b1e0b8636c083b7dbc6ba66b873';
const SCANNED_AT = '2026-12-02T15:30:00.000Z';
const DATA_AT = '2026-12-02T15:15:00.000Z';
const EVALUATED_AT = '2026-12-02T16:15:00.000Z';

const candidate = {
  symbol: 'MEMEUSDT', signal: 'LONG_CANDIDATE', grade: 'A', score: 80,
  entryRef: 100, stopRef: 95, stopDistPct: 5, targetPct: 5, targetRef: 105,
  barTs: Date.parse(DATA_AT), lastBarTs: Date.parse(DATA_AT),
  tags: ['X'], dataQuality: { ageBars: 0, stale: false, closedBars: 59 },
};

function plan(candidates: unknown[] = [candidate]) {
  return planScannerSignalEvents({
    scan: {
      scannedAt: SCANNED_AT, granularity: '15m', candidates,
      gatePolicy: { directionMargin: 0, confirmBars: 1, regimeFilter: 'off', adxMin: 18 },
      directionPolicy: { longOnly: false, allowShort: true, maxCandidates: 10 },
      dataQuality: { staleBars: 0 },
    },
    ownerId: 'user-a', createdAtIso: SCANNED_AT, researchCodeSha: CODE_SHA,
  });
}

function raw(timestamp: string, high: number, low: number, open = (high + low) / 2, close = (high + low) / 2): RawSourceBar {
  return { timestamp, open, high, low, close };
}

async function seeded(candidates: unknown[] = [candidate]) {
  const repo = new MemoryRepository();
  const { events } = plan(candidates);
  for (const event of events) await persistSignalEvent(repo, event);
  return { repo, events };
}

describe('post-signal candle source (P3-SIGNAL-EVAL-POST-BARS-SOURCE)', () => {
  it('normalizes source candles: pre-cutoff, unclosed, invalid are dropped and duplicates/order are tracked', () => {
    const provenance = normalizePostSignalBars({
      signalId: 'scan-x', symbol: 'MEMEUSDT', granularity: '15m', source: BITGET_POST_BARS_SOURCE,
      floorIso: SCANNED_AT, evaluatedAtIso: EVALUATED_AT, observedAtIso: EVALUATED_AT,
      bars: [
        raw('2026-12-02T15:15:00.000Z', 101, 99), // 확정봉 이전
        raw('2026-12-02T15:45:00.000Z', 104, 99),
        raw('2026-12-02T15:45:00.000Z', 104, 99), // 동일 중복
        raw('2026-12-02T15:45:00.000Z', 103, 98), // 충돌 중복 → 첫 봉 유지
        raw('2026-12-02T16:00:00.000Z', 106, 101),
        raw('2026-12-02T16:15:00.000Z', 110, 100), // 평가 시각까지 마감되지 않음
        { timestamp: '2026-12-02T16:30:00.000Z', open: 100, high: 90, low: 95, close: 100 }, // high<low
      ],
    });
    assert.equal(provenance.accepted, 2);
    assert.deepEqual(provenance.bars.map((bar) => bar.timestamp), ['2026-12-02T15:45:00.000Z', '2026-12-02T16:00:00.000Z']);
    assert.deepEqual(
      [provenance.droppedPreCutoff, provenance.droppedUnclosed, provenance.droppedInvalid, provenance.duplicatesCollapsed, provenance.duplicateConflicts],
      [1, 1, 1, 1, 1],
    );
    assert.equal(provenance.completeThroughIso, '2026-12-02T16:15:00.000Z', '마지막 봉의 마감 시각을 기록한다');
    assert.equal(isValidCandle(raw('2026-12-02T15:45:00.000Z', 104, 99)), true);
    assert.equal(isValidCandle({ timestamp: 1, open: 10, high: 9, low: 8, close: 9 }), false);
  });

  it('is order-insensitive and reproducible: shuffled input yields the same bars and counts', () => {
    const bars = [
      raw('2026-12-02T15:45:00.000Z', 104, 99),
      raw('2026-12-02T16:00:00.000Z', 106, 101),
      raw('2026-12-02T15:45:00.000Z', 104, 99),
    ];
    const input = { signalId: 'scan-x', symbol: 'MEMEUSDT', granularity: '15m', source: BITGET_POST_BARS_SOURCE, floorIso: SCANNED_AT, evaluatedAtIso: EVALUATED_AT };
    const forward = normalizePostSignalBars({ ...input, bars });
    const reverse = normalizePostSignalBars({ ...input, bars: [...bars].reverse() });
    assert.deepEqual(forward.bars, reverse.bars);
    assert.deepEqual(
      [forward.accepted, forward.duplicatesCollapsed, forward.duplicateConflicts],
      [reverse.accepted, reverse.duplicatesCollapsed, reverse.duplicateConflicts],
    );
    assert.equal(forward.completeThroughIso, reverse.completeThroughIso);
  });

  it('resolves an outcome from real post-signal candles and is idempotent on re-run', async () => {
    const { repo, events } = await seeded();
    const fetchCandles = async () => [
      raw('2026-12-02T15:45:00.000Z', 104, 99),
      raw('2026-12-02T16:00:00.000Z', 106, 101),
    ];
    const first = await runScannerOutcomeBatchFromSource({
      repository: repo, ownerId: 'user-a', events, evaluatedAtIso: EVALUATED_AT, fetchCandles,
    });
    assert.equal(first.report.resolved, 1);
    assert.equal(first.report.items[0]!.status, 'RESOLVED');
    const outcome = (await repo.listOutcomes('user-a'))[0]!;
    assert.equal(outcome.outcome, 'WIN');
    assert.equal(outcome.targetBeforeStop, true);
    assert.equal(outcome.grossPnl, null);
    assert.equal(outcome.netReturnPercent, null);
    assert.equal(first.provenance[0]!.accepted, 2);
    assert.equal(first.provenance[0]!.source, BITGET_POST_BARS_SOURCE);

    const second = await runScannerOutcomeBatchFromSource({
      repository: repo, ownerId: 'user-a', events, evaluatedAtIso: EVALUATED_AT, fetchCandles,
    });
    assert.equal(second.report.alreadyResolved, 1);
    assert.equal((await repo.listOutcomes('user-a')).length, 1);
  });

  it('never resolves when the source has no fully closed post-signal bar', async () => {
    const { repo, events } = await seeded();
    const result = await runScannerOutcomeBatchFromSource({
      repository: repo, ownerId: 'user-a', events, evaluatedAtIso: EVALUATED_AT,
      fetchCandles: async () => [
        raw('2026-12-02T15:15:00.000Z', 104, 99), // 확정봉 이전
        raw('2026-12-02T16:15:00.000Z', 110, 100), // 평가 시각 기준 형성 중
      ],
    });
    assert.equal(result.report.pending, 1);
    assert.equal(result.report.items[0]!.code, 'NO_POST_SIGNAL_BARS');
    assert.equal(result.provenance[0]!.accepted, 0);
    assert.equal(result.provenance[0]!.droppedPreCutoff, 1);
    assert.equal(result.provenance[0]!.droppedUnclosed, 1);
    assert.equal((await repo.listOutcomes('user-a')).length, 0, 'no fabricated outcome may be written');
  });

  it('keeps a lookup failure as PENDING with provenance instead of an outcome or a zero sample', async () => {
    const { repo, events } = await seeded();
    const result = await runScannerOutcomeBatchFromSource({
      repository: repo, ownerId: 'user-a', events, evaluatedAtIso: EVALUATED_AT,
      fetchCandles: async () => { throw new Error('BITGET_HTTP_503'); },
    });
    assert.equal(result.sourceFailures, 1);
    assert.equal(result.provenance[0]!.fetchFailed, true);
    assert.equal(result.provenance[0]!.fetchError, 'BITGET_HTTP_503');
    assert.equal(result.report.pending, 1);
    assert.equal(result.report.accountingIdentityHolds, true);
    assert.equal(result.report.accountedEvents, 1, 'a source failure still counts in the totals');
    assert.equal((await repo.listOutcomes('user-a')).length, 0);
  });

  it('skip queries outside the lookback window and records why', async () => {
    const { repo, events } = await seeded();
    let calls = 0;
    const result = await runScannerOutcomeBatchFromSource({
      repository: repo, ownerId: 'user-a', events,
      evaluatedAtIso: '2027-01-05T00:00:00.000Z',
      maxLookbackMs: 60 * 60 * 1_000,
      fetchCandles: async () => { calls += 1; return []; },
    });
    assert.equal(calls, 0);
    assert.equal(result.skippedOutsideLookback, 1);
    assert.equal(result.provenance[0]!.skippedReason, 'OUTSIDE_LOOKBACK_WINDOW');
    assert.equal(result.report.pending, 1);
    assert.equal(result.report.accountingIdentityHolds, true);
  });

  it('bounds the number of queried events but keeps every event in the batch accounting', async () => {
    const many = ['AUSDT', 'BUSDT', 'CUSDT', 'DUSDT'].map((symbol) => ({ ...candidate, symbol }));
    const { repo, events } = await seeded(many);
    let calls = 0;
    const result = await runScannerOutcomeBatchFromSource({
      repository: repo, ownerId: 'user-a', events, evaluatedAtIso: EVALUATED_AT,
      maxEvents: 2,
      fetchCandles: async () => { calls += 1; return [raw('2026-12-02T15:45:00.000Z', 104, 99)]; },
    });
    assert.equal(calls, 2, 'queries are capped (bounded query)');
    assert.equal(result.truncatedEvents, 2);
    assert.equal(result.report.inputEvents, 4, 'the batch still accounts for every requested event');
    assert.equal(result.report.accountedEvents, 4);
    assert.equal(result.report.accountingIdentityHolds, true);
    assert.equal(result.report.resolved, 2);
    const skipped = result.provenance.filter((row) => row.skippedReason === 'MAX_EVENTS_EXCEEDED');
    assert.equal(skipped.length, 2);
  });

  it('caps fetch concurrency instead of flooding the public source', async () => {
    const many = ['AUSDT', 'BUSDT', 'CUSDT', 'DUSDT'].map((symbol) => ({ ...candidate, symbol }));
    const { repo, events } = await seeded(many);
    let active = 0;
    let maximum = 0;
    const result = await runScannerOutcomeBatchFromSource({
      repository: repo, ownerId: 'user-a', events, evaluatedAtIso: EVALUATED_AT, concurrency: 2,
      fetchCandles: async () => {
        active += 1; maximum = Math.max(maximum, active);
        try { await new Promise<void>((resolve) => setTimeout(resolve, 5)); return [raw('2026-12-02T15:45:00.000Z', 104, 99)]; }
        finally { active -= 1; }
      },
    });
    assert.ok(maximum <= 2, `observed ${maximum} concurrent source calls`);
    assert.equal(result.report.resolved, 4);
  });

  it('serializes exchange calls with a minimum interval and a bounded time window', async () => {
    let clock = 0;
    const waits: number[] = [];
    const requested: URL[] = [];
    const fetchImpl = (async (url: URL | string) => {
      requested.push(new URL(String(url)));
      return { ok: true, json: async () => ({ code: '00000', data: [['1796226300000', '100', '106', '99', '105']] }) } as unknown as Response;
    }) as unknown as typeof fetch;
    const fetcher = createBitgetPostSignalCandleFetcher({
      fetchImpl, now: () => clock, minIntervalMs: 150,
      sleep: async (ms) => { waits.push(ms); clock += ms; },
    });
    const request = { symbol: 'MEMEUSDT', market: 'CRYPTO_FUTURES', granularity: '15m', limit: 200, fromMs: Date.parse(SCANNED_AT), toMs: Date.parse(EVALUATED_AT) };
    const first = await fetcher(request);
    clock += 40; // 두 번째 호출은 아직 간격이 남았다.
    const second = await fetcher(request);
    assert.deepEqual(waits, [110]);
    assert.equal(first.length, 1);
    assert.equal(second.length, 1);
    const url = requested[0]!;
    assert.equal(url.pathname, '/api/v2/mix/market/history-candles');
    assert.equal(url.searchParams.get('productType'), 'USDT-FUTURES');
    assert.equal(url.searchParams.get('startTime'), String(Date.parse(SCANNED_AT)));
    assert.equal(url.searchParams.get('endTime'), String(Date.parse(EVALUATED_AT)));
    assert.equal(url.searchParams.get('limit'), '200');
    assert.deepEqual(parseBitgetCandles({ code: '00000', data: [['1', '1', '2', '1', '2'], ['bad']] }).length, 1);
  });

  it('keeps the 15th-round contract through the source path (ambiguous bar, drift expiry)', async () => {
    const ambiguous = await seeded();
    const first = await runScannerOutcomeBatchFromSource({
      repository: ambiguous.repo, ownerId: 'user-a', events: ambiguous.events, evaluatedAtIso: EVALUATED_AT,
      fetchCandles: async () => [raw('2026-12-02T15:45:00.000Z', 106, 94)],
    });
    assert.equal(first.report.resolved, 1);
    const conflict = (await ambiguous.repo.listOutcomes('user-a'))[0]!;
    assert.equal(conflict.outcome, 'LOSS');
    assert.equal(conflict.targetBeforeStop, null, '동시 도달 봉은 순서를 주장하지 않는다');
    assert.equal(conflict.netPnl, null);

    const drifting = await seeded();
    const second = await runScannerOutcomeBatchFromSource({
      repository: drifting.repo, ownerId: 'user-a', events: drifting.events, evaluatedAtIso: EVALUATED_AT,
      fetchCandles: async () => [raw('2026-12-02T15:45:00.000Z', 104, 99)],
    });
    assert.equal(second.report.resolved, 1);
    const expired = (await drifting.repo.listOutcomes('user-a'))[0]!;
    assert.equal(expired.outcome, 'EXPIRED', '종가 표류를 WIN으로 승격하지 않는다');
    assert.equal(expired.targetBeforeStop, null);
  });

  it('fails closed on invalid evaluation time', async () => {
    const { repo, events } = await seeded();
    await assert.rejects(
      () => runScannerOutcomeBatchFromSource({
        repository: repo, ownerId: 'user-a', events, evaluatedAtIso: 'nope', fetchCandles: async () => [],
      }),
      /SCANNER_POST_BARS_EVALUATED_AT_INVALID/,
    );
    assert.throws(
      () => normalizePostSignalBars({ signalId: 'x', symbol: 'y', granularity: '15m', source: 's', bars: [], floorIso: SCANNED_AT, evaluatedAtIso: 'nope' }),
      /SCANNER_POST_BARS_TIME_INVALID/,
    );
  });

  it('reports deadline-truncated events explicitly instead of silently dropping them', async () => {
    const many = ['AUSDT', 'BUSDT'].map((symbol) => ({ ...candidate, symbol }));
    const { repo, events } = await seeded(many);
    const result = await runScannerOutcomeBatchFromSource({
      repository: repo, ownerId: 'user-a', events, evaluatedAtIso: EVALUATED_AT,
      deadlineMs: 1, itemTimeoutMs: 1, concurrency: 1,
      fetchCandles: async () => new Promise<never>(() => undefined),
    });
    assert.equal(result.report.inputEvents, 2);
    assert.equal(result.report.accountingIdentityHolds, true);
    assert.equal(result.report.resolved, 0);
    assert.ok(result.provenance.length === 2);
    assert.ok(result.provenance.every((row) => row.fetchFailed || row.skippedReason === 'DEADLINE_EXHAUSTED'));
    assert.equal((await repo.listOutcomes('user-a')).length, 0);
  });
});
