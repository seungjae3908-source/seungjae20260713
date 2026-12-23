import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  BITGET_POST_BARS_SOURCE,
  YAHOO_POST_BARS_SOURCE,
  continuityCandidatesOf,
  createBitgetPostSignalCandleFetcher,
  normalizePostSignalBars,
  type PostBarsFetcher,
  type RawSourceBar,
} from './scanner-post-bars.service';
import { classifySourceFailure, missingSlotsOf, recoverMissingBars } from './scanner-missing-bar-recovery.service';
import { barHashOf, createRecoveryLedgerStore, readRecoveryLedger } from './scanner-recovery-ledger.service';

const EVALUATED_AT = '2026-12-01T07:00:00.000Z';
const T0 = Date.parse('2026-12-01T00:00:00.000Z');

function bar(minutes: number, close = 100, spread = 1): RawSourceBar {
  const ms = T0 + minutes * 60_000;
  return { sourceTimestamp: String(ms), timestamp: ms, open: close, high: close + spread, low: close - spread, close };
}

/** CRYPTO_FUTURES(24시간) 사후 봉 provenance. floor = 신호 시각. */
function futuresProvenance(bars: readonly RawSourceBar[], options: { granularity?: string; floorIso?: string; requestedFromIso?: string } = {}) {
  return normalizePostSignalBars({
    signalId: 'continuity-s1', symbol: 'BTCUSDT', market: 'CRYPTO_FUTURES', granularity: options.granularity ?? '15m',
    source: BITGET_POST_BARS_SOURCE, floorIso: options.floorIso ?? '2026-12-01T00:00:00.000Z',
    evaluatedAtIso: EVALUATED_AT, observedAtIso: EVALUATED_AT, bars,
  });
}

function fetcherReturning(bars: readonly RawSourceBar[]): PostBarsFetcher {
  return async () => bars;
}

describe('continuity gap (P3-SIGNAL-EVAL-CONTINUITY-GAP)', () => {
  it('marks a 24h-market gap as GAP_DETECTED only, not as confirmed missing', () => {
    const bars = [bar(15), bar(30), bar(45), bar(90)];
    const provenance = futuresProvenance(bars);
    const scan = missingSlotsOf(provenance);
    assert.equal(scan.evidenceKind, 'CONTINUITY');
    assert.equal(scan.continuityGaps, 1);
    assert.deepEqual(scan.slots, [T0 + 60 * 60_000, T0 + 75 * 60_000], 'two candidate slots between 00:45 and 01:30');
    assert.equal(provenance.gapSamples.length, 1);
    assert.equal(provenance.gapSamples[0]!.stage, 'GAP_DETECTED', 'a continuity gap is a candidate, not a confirmed loss');
    assert.equal(provenance.gapSamples[0]!.classification, 'UNVERIFIED_MISSING');
    assert.equal(provenance.gapSamples[0]!.expectedBars, 2);
    assert.equal(provenance.gapSamples[0]!.evidenceKind, 'CONTINUITY');
  });

  it('handles several granularities and refuses to guess when bar spacing is not a multiple', () => {
    // 15m: 00:15 → 01:15 = 3 missing slots
    const quarter = continuityCandidatesOf(
      [{ timestamp: new Date(T0 + 15 * 60_000).toISOString(), high: 101, low: 99, close: 100 },
        { timestamp: new Date(T0 + 75 * 60_000).toISOString(), high: 101, low: 99, close: 100 }],
      15 * 60_000,
    );
    assert.equal(quarter.candidateSlots, 3);
    assert.equal(quarter.phaseMismatchGaps, 0);

    // 1h: 01:00 → 04:00 = 3 missing slots (같은 간격이라도 봉 크기가 다르면 슬롯 수가 다르다)
    const hourly = continuityCandidatesOf(
      [{ timestamp: new Date(T0 + 60 * 60_000).toISOString(), high: 101, low: 99, close: 100 },
        { timestamp: new Date(T0 + 240 * 60_000).toISOString(), high: 101, low: 99, close: 100 }],
      60 * 60_000,
    );
    assert.equal(hourly.candidateSlots, 2, '01:00→04:00 with 1h bars leaves 02:00 and 03:00');

    // 5m 봉인데 관측 간격이 7분 → 봉 간격의 정수배가 아니므로 슬롯을 만들지 않는다(위상 불일치).
    const mismatched = continuityCandidatesOf(
      [{ timestamp: new Date(T0 + 5 * 60_000).toISOString(), high: 101, low: 99, close: 100 },
        { timestamp: new Date(T0 + 12 * 60_000).toISOString(), high: 101, low: 99, close: 100 }],
      5 * 60_000,
    );
    assert.equal(mismatched.candidateSlots, 0);
    assert.equal(mismatched.phaseMismatchGaps, 1);

    // 실제 provenance에서도 위상 불일치는 잔여 후보 0으로 남고 재조회하지 않는다.
    const oddBars = [bar(5, 100), bar(12, 100), bar(17, 100)];
    const provenance = futuresProvenance(oddBars, { granularity: '5m' });
    assert.equal(provenance.phaseMismatchGaps, 1);
    assert.equal(missingSlotsOf(provenance).slots.length, 0);
  });

  it('never counts the pre-listing window as missing data', async () => {
    const bars = [bar(300, 100), bar(315, 100), bar(330, 100)]; // 05:00 시작(상장/데이터 시작 경계)
    const provenance = futuresProvenance(bars, { requestedFromIso: '2026-12-01T00:00:00.000Z' });
    assert.equal(provenance.preListingBoundary, true);
    assert.equal(provenance.firstBarIso, new Date(T0 + 300 * 60_000).toISOString());
    assert.equal(missingSlotsOf(provenance).slots.length, 0, 'the 5h before the first bar is not a missing slot');
    let calls = 0;
    const result = await recoverMissingBars({
      provenance, evaluatedAtIso: EVALUATED_AT, fetchCandles: async () => { calls += 1; return []; },
    });
    assert.equal(calls, 0);
    assert.equal(result.report.missingSlotsBefore, 0);
    assert.equal(result.report.stages!.detected, 0);
  });

  it('separates exchange maintenance/rate-limit failures from real missing data', async () => {
    const bars = [bar(15), bar(30), bar(90)];
    const provenance = futuresProvenance(bars);
    const slots = missingSlotsOf(provenance).slots;
    assert.equal(slots.length, 3, '00:30→01:30 with 15m bars leaves 00:45, 01:00, 01:15');

    const limited = await recoverMissingBars({
      provenance, evaluatedAtIso: EVALUATED_AT,
      fetchCandles: async () => { throw new Error('BITGET_HTTP_429_TOO_MANY_REQUESTS'); },
    });
    assert.equal(limited.report.recoveredCount, 0);
    assert.equal(limited.report.residualCount, 0, 'a rate limit is not missing data');
    assert.equal(limited.report.unresolvedCount, 3);
    assert.equal(limited.report.attempts[0]!.fetchFailureKind, 'RATE_LIMITED');
    assert.equal(limited.report.stages!.sourceUnavailable, 3);
    assert.equal(limited.report.stages!.unverified, 0);

    const maintenance = await recoverMissingBars({
      provenance, evaluatedAtIso: EVALUATED_AT,
      fetchCandles: async () => { throw new Error('BITGET_503_SERVICE_UNAVAILABLE_UNDER_MAINTENANCE'); },
    });
    assert.equal(maintenance.report.attempts[0]!.fetchFailureKind, 'SOURCE_MAINTENANCE');
    assert.equal(classifySourceFailure('socket hang up ETIMEDOUT'), 'TIMEOUT');
    assert.equal(classifySourceFailure('ENOTFOUND'), 'NETWORK');
  });

  it('sends the exchange-native granularity token for hourly/daily requests', async () => {
    const urls: string[] = [];
    const fetcher = createBitgetPostSignalCandleFetcher({
      minIntervalMs: 0,
      fetchImpl: (async (url: URL | string) => {
        urls.push(String(url));
        return new Response(JSON.stringify({ code: '00000', data: [['1796085000000', '100', '101', '99', '100', '1', '1']] }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    await fetcher({ symbol: 'BTCUSDT', market: 'CRYPTO_FUTURES', granularity: '1h', limit: 2, fromMs: T0, toMs: T0 + 3_600_000 });
    await fetcher({ symbol: 'BTCUSDT', market: 'CRYPTO_FUTURES', granularity: '4h', limit: 2, fromMs: T0, toMs: T0 + 3_600_000 });
    await fetcher({ symbol: 'BTCUSDT', market: 'CRYPTO_FUTURES', granularity: '1d', limit: 2, fromMs: T0, toMs: T0 + 3_600_000 });
    await fetcher({ symbol: 'BTCUSDT', market: 'CRYPTO_FUTURES', granularity: '15m', limit: 2, fromMs: T0, toMs: T0 + 3_600_000 });
    assert.deepEqual(urls.map((url) => new URL(url).searchParams.get('granularity')), ['1H', '4H', '1D', '15m']);
  });

  it('sorts, de-duplicates and reports reversed/conflicting bars before computing continuity', () => {    const bars: RawSourceBar[] = [
      bar(45), bar(15), bar(30),
      bar(30),                                     // 완전 중복 → 접기
      { ...bar(15), close: 101, high: 102 },       // 같은 시각·다른 값 → 충돌(첫 봉 유지)
      bar(90),
    ];
    const provenance = futuresProvenance(bars);
    assert.equal(provenance.fetched, 6);
    assert.equal(provenance.accepted, 4, 'sorted + de-duplicated');
    assert.ok(provenance.reordered > 0);
    assert.equal(provenance.duplicatesCollapsed, 1);
    assert.equal(provenance.duplicateConflicts, 1);
    assert.deepEqual(provenance.bars.map((row) => row.timestamp), [
      new Date(T0 + 15 * 60_000).toISOString(), new Date(T0 + 30 * 60_000).toISOString(),
      new Date(T0 + 45 * 60_000).toISOString(), new Date(T0 + 90 * 60_000).toISOString(),
    ]);
    // 충돌 봉은 버려지지 않고 첫 봉이 유지되며, 연속성 후보는 정렬·중복 제거된 집합에서 계산된다.
    assert.equal(missingSlotsOf(provenance).slots.length, 2);
  });

  it('confirms MISSING only after source verification and keeps the rest UNVERIFIED', async () => {
    const bars = [bar(15), bar(30), bar(45), bar(90)];
    const provenance = futuresProvenance(bars);
    const expected = [T0 + 60 * 60_000, T0 + 75 * 60_000];
    assert.deepEqual(missingSlotsOf(provenance).slots, expected);

    // 원천이 첫 슬롯만 확인해 주는 경우: 확인된 1건은 복구(과거 결측 확인), 나머지는 UNVERIFIED.
    const partial = await recoverMissingBars({
      provenance, evaluatedAtIso: EVALUATED_AT,
      fetchCandles: fetcherReturning([bar(60, 101)]),
    });
    assert.equal(partial.report.evidenceKind, 'CONTINUITY');
    assert.equal(partial.report.missingSlotsBefore, 2);
    assert.equal(partial.report.recoveredCount, 1, 'source confirmed the bar had been missing');
    assert.equal(partial.report.residualCount, 1, 'source had no bar → cannot be called missing');
    assert.equal(partial.report.unresolvedCount, 0);
    assert.deepEqual(partial.report.stages, {
      detected: 2, sourceVerified: 2, missingConfirmed: 1, noTrade: 0, unverified: 1, sourceUnavailable: 0, evidenceKind: 'CONTINUITY',
    });
    assert.equal(partial.report.missingSlotsBefore,
      partial.report.recoveredCount + partial.report.residualCount + partial.report.unresolvedCount);

    // 원천이 두 슬롯을 모두 확인해 주면 MISSING이 2건 확정된다.
    const full = await recoverMissingBars({
      provenance, evaluatedAtIso: EVALUATED_AT,
      fetchCandles: fetcherReturning([bar(60, 101), bar(75, 102)]),
    });
    assert.equal(full.report.stages!.missingConfirmed, 2);
    assert.equal(full.report.stages!.unverified, 0);
  });

  it('blocks look-ahead bars from being adopted as recovered evidence', async () => {
    const bars = [bar(15), bar(30), bar(90)];
    const provenance = futuresProvenance(bars);
    const evaluated = Date.parse(EVALUATED_AT);
    const result = await recoverMissingBars({
      provenance, evaluatedAtIso: EVALUATED_AT,
      // 01:00 슬롯은 평가 시각(07:00) 이전이지만, 02:00 봉은 15m 경계로 형성 중이 아니어도 미래 봉은 쓰지 않는다.
      fetchCandles: async () => [bar(60, 100), { sourceTimestamp: String(evaluated), timestamp: evaluated, open: 1, high: 2, low: 1, close: 2 }],
    });
    assert.equal(result.report.recoveredCount, 1);
    assert.equal(result.report.recovered[0]!.slotIso, new Date(T0 + 60 * 60_000).toISOString());
    assert.ok(result.recoveredBars.every((row) => Number(row.timestamp) <= evaluated), 'no future bar is adopted');
  });

  it('keeps calendar-derived keys byte-identical and records continuity evidence in the ledger', async () => {
    // 달력 시장(KRX) 키는 22차 산식 그대로다.
    const kr = normalizePostSignalBars({
      signalId: 'continuity-kr', symbol: '005930', market: 'KR_STOCK', granularity: '1h',
      source: YAHOO_POST_BARS_SOURCE, floorIso: '2026-12-01T00:00:00.000Z',
      evaluatedAtIso: EVALUATED_AT, observedAtIso: EVALUATED_AT,
      bars: [
        { sourceTimestamp: '1796084100', timestamp: Date.parse('2026-12-01T00:15:00.000Z'), open: 100, high: 101, low: 99, close: 100 },
        { sourceTimestamp: '1796088600', timestamp: Date.parse('2026-12-01T01:30:00.000Z'), open: 100, high: 101, low: 99, close: 100 },
      ],
    });
    const krSlots = missingSlotsOf(kr);
    assert.equal(krSlots.evidenceKind, 'CALENDAR');
    const krResult = await recoverMissingBars({
      provenance: kr, evaluatedAtIso: EVALUATED_AT,
      fetchCandles: fetcherReturning([{ sourceTimestamp: '1796085000', timestamp: Date.parse('2026-12-01T00:30:00.000Z'), open: 100, high: 101, low: 99, close: 100 }]),
    });
    const expectedKey = `recover-${createHash('sha256').update(['continuity-kr', 'KRX', krSlots.slots.join(',')].join('|')).digest('hex').slice(0, 32)}`;
    assert.equal(krResult.report.idempotencyKey, expectedKey, '22차 달력 키 산식 유지');

    // 연속성 원장: evidenceKind/stages/barHash/원본 timestamp가 함께 기록된다.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'continuity-ledger-'));
    try {
      const file = path.join(dir, 'ledger.jsonl');
      const ledger = createRecoveryLedgerStore({ path: file });
      const bars = [bar(15), bar(30), bar(45), bar(90)];
      const provenance = futuresProvenance(bars);
      const recoveredBar = bar(60, 101);
      const first = await recoverMissingBars({
        provenance, evaluatedAtIso: EVALUATED_AT, ledger, fetchCandles: fetcherReturning([recoveredBar]),
      });
      assert.equal(first.ledger.recorded, true);
      const [record] = readRecoveryLedger(file);
      assert.equal(record!.evidenceKind, 'CONTINUITY');
      assert.deepEqual(record!.stages, { detected: 2, sourceVerified: 2, missingConfirmed: 1, noTrade: 0, unverified: 1, sourceUnavailable: 0, evidenceKind: 'CONTINUITY' });
      assert.equal(record!.recovered[0]!.barHash, barHashOf(recoveredBar), 'ledger barHash links to the real source bar');
      assert.equal(record!.recovered[0]!.sourceTimestamp, String(Date.parse('2026-12-01T01:00:00.000Z')));
      assert.equal(record!.missingSlotsBefore, record!.recoveredCount + record!.residualCount + record!.unresolvedCount);
      assert.equal(record!.executionAuthority, 'NONE');
      assert.equal(record!.profitabilityClaimed, false);

      // 재시작/재실행: 원천 재조회 없이 재사용(중복 레코드 0).
      let fetches = 0;
      const second = await recoverMissingBars({
        provenance, evaluatedAtIso: EVALUATED_AT,
        fetchCandles: async () => { fetches += 1; return [recoveredBar]; },
        ledger: createRecoveryLedgerStore({ path: file }),
      });
      assert.equal(fetches, 0);
      assert.equal(second.ledger.reused, true);
      assert.equal(readRecoveryLedger(file).length, 1);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
