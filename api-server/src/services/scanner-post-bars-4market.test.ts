import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { planScannerSignalEvents } from './scanner-natural-signal.service';
import {
  BITGET_POST_BARS_SOURCE,
  UPBIT_POST_BARS_SOURCE,
  YAHOO_POST_BARS_SOURCE,
  classifyMarketTime,
  collectScannerPostBars,
  countBarGaps,
  createFourMarketPostSignalCandleFetcher,
  createUpbitPostSignalCandleFetcher,
  createYahooPostSignalCandleFetcher,
  normalizePostSignalBars,
  parseUpbitCandles,
  parseYahooChart,
  postBarsSourceLabelOf,
  runScannerOutcomeBatchFromSource,
  sessionModelOf,
  yahooSymbolOf,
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
  async listSignals(owner: string) { return [...this.signals.values()].filter((row) => row.ownerId === owner); }
  async listOutcomes(owner: string) { return [...this.outcomes.values()].filter((row) => row.ownerId === owner); }
}

const CODE_SHA = 'e2194b3f82394c10a0d7b239e48b8c82a19b0b1e0b8636c083b7dbc6ba66b873';
const SCANNED_AT = '2026-12-02T15:30:00.000Z';
const DATA_AT = '2026-12-02T15:15:00.000Z';
const EVALUATED_AT = '2026-12-02T16:15:00.000Z';

function candidate(symbol: string, signal = 'LONG_CANDIDATE') {
  return {
    symbol, signal, grade: 'A', score: 80,
    entryRef: 100, stopRef: 95, stopDistPct: 5, targetPct: 5, targetRef: 105,
    barTs: Date.parse(DATA_AT), lastBarTs: Date.parse(DATA_AT), tags: ['X'],
    dataQuality: { stale: false, closedBars: 59 },
  };
}

function plan(candidates: unknown[]) {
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

function raw(timestamp: string, high: number, low: number): RawSourceBar {
  return { timestamp, open: (high + low) / 2, high, low, close: (high + low) / 2 };
}

async function seeded(candidates: unknown[]) {
  const repo = new MemoryRepository();
  const { events } = plan(candidates);
  for (const event of events) await persistSignalEvent(repo, event);
  return { repo, events };
}

describe('4-market post-signal candles (P3-SIGNAL-EVAL-4MARKET-POST-BARS)', () => {
  it('classifies KR/US regular sessions with DST awareness instead of assuming 24h trading', () => {
    assert.equal(sessionModelOf('KR_STOCK'), 'KR_REGULAR');
    assert.equal(sessionModelOf('US_STOCK'), 'US_REGULAR');
    assert.equal(sessionModelOf('CRYPTO_SPOT'), 'ALWAYS_OPEN');
    // 2026-12-01 10:00 KST / 16:00 KST / 일요일
    assert.equal(classifyMarketTime(Date.parse('2026-12-01T01:00:00.000Z'), 'KR_REGULAR'), 'SESSION');
    assert.equal(classifyMarketTime(Date.parse('2026-12-01T07:00:00.000Z'), 'KR_REGULAR'), 'OUTSIDE_SESSION');
    assert.equal(classifyMarketTime(Date.parse('2026-12-06T02:00:00.000Z'), 'KR_REGULAR'), 'OUTSIDE_SESSION');
    // 미국 동부: 2026-01-15 14:45Z = 09:45 EST(장중), 13:45Z = 08:45 EST(장외)
    assert.equal(classifyMarketTime(Date.parse('2026-01-15T14:45:00.000Z'), 'US_REGULAR'), 'SESSION');
    assert.equal(classifyMarketTime(Date.parse('2026-01-15T13:45:00.000Z'), 'US_REGULAR'), 'OUTSIDE_SESSION');
    // 서머타임: 2026-07-15 13:45Z = 09:45 EDT(장중)
    assert.equal(classifyMarketTime(Date.parse('2026-07-15T13:45:00.000Z'), 'US_REGULAR'), 'SESSION');
  });

  it('uses the trading calendar for session classification and never guesses uncovered years', () => {
    // 2026-12-25 성탄절 KST 11:00 — 달력이 없으면 '장중'으로 보였을 시각이다.
    assert.equal(classifyMarketTime(Date.parse('2026-12-25T02:00:00.000Z'), 'KR_REGULAR'), 'OUTSIDE_SESSION');
    // 2026-11-26 추수감사절 ET 11:00
    assert.equal(classifyMarketTime(Date.parse('2026-11-26T16:00:00.000Z'), 'US_REGULAR'), 'OUTSIDE_SESSION');
    assert.equal(classifyMarketTime(Date.parse('2027-01-05T02:00:00.000Z'), 'KR_REGULAR'), 'UNKNOWN_CALENDAR');
  });

  it('separates session breaks from real missing bars using the trading calendar', () => {
    const bar = (timestamp: string) => ({ timestamp, high: 101, low: 99, close: 100 });
    // 장중 공백(09:15 → 09:30 대신 10:00) — 15m 슬롯 2개가 실제로 비었다 → MISSING
    const hole = countBarGaps([
      bar('2026-12-01T00:00:00.000Z'), bar('2026-12-01T00:15:00.000Z'), bar('2026-12-01T01:00:00.000Z'),
    ], 900_000, 'KR_REGULAR');
    assert.equal(hole.missingGaps, 1);
    assert.equal(hole.sessionBreakGaps, 0);
    assert.deepEqual(hole.samples.map((row) => row.classification), ['MISSING']);
    assert.equal(hole.samples[0]!.calendarId, 'KRX');
    assert.ok(hole.samples[0]!.expectedBars > 0);

    // 15:15 마감 → 다음날 09:00 개장 — 거래 시간이 없는 정상 장외 공백 → SESSION_BREAK
    const overnight = countBarGaps([
      bar('2026-12-01T06:15:00.000Z'), bar('2026-12-02T00:00:00.000Z'),
    ], 900_000, 'KR_REGULAR');
    assert.equal(overnight.sessionBreakGaps, 1);
    assert.equal(overnight.missingGaps, 0);

    // 12/24 마감 → 12/28 개장 (성탄절 + 주말) — 휴장은 누락이 아니다 → SESSION_BREAK
    const holiday = countBarGaps([
      bar('2026-12-24T06:15:00.000Z'), bar('2026-12-28T00:00:00.000Z'),
    ], 900_000, 'KR_REGULAR');
    assert.equal(holiday.sessionBreakGaps, 1);
    assert.equal(holiday.missingGaps, 0, 'a holiday gap must never be reported as missing data');

    // 달력 커버리지 밖 연도는 추측하지 않는다 → UNVERIFIED_MISSING
    const uncovered = countBarGaps([
      bar('2030-03-04T00:00:00.000Z'), bar('2030-03-04T01:00:00.000Z'),
    ], 900_000, 'KRX');
    assert.equal(uncovered.unverifiedGaps, 1);
    assert.equal(uncovered.missingGaps, 0);
    assert.equal(uncovered.samples[0]!.reason, 'calendar coverage missing');

    // 미국 조기폐장일: 13:00 마감 이후는 정상 장외 → SESSION_BREAK
    const earlyClose = countBarGaps([
      bar('2026-11-27T17:30:00.000Z'), bar('2026-11-27T21:00:00.000Z'),
    ], 3_600_000, 'NYSE');
    assert.equal(earlyClose.sessionBreakGaps, 1);
    assert.equal(earlyClose.missingGaps, 0);

    const crypto = countBarGaps([bar('2026-12-01T00:00:00.000Z'), bar('2026-12-01T01:00:00.000Z')], 900_000, 'ALWAYS_OPEN');
    assert.equal(crypto.sessionBreakGaps, 0);
    assert.equal(crypto.unverifiedGaps, 1, '24h markets have no session break — every gap is unverified');
  });

  it('records market/session/gap provenance when normalizing a KR signal', () => {
    const provenance = normalizePostSignalBars({
      signalId: 's', symbol: '005930', market: 'KR_STOCK', granularity: '15m', source: YAHOO_POST_BARS_SOURCE,
      floorIso: '2026-12-01T00:00:00.000Z', evaluatedAtIso: '2026-12-02T07:00:00.000Z', observedAtIso: '2026-12-02T07:00:00.000Z',
      bars: [
        raw('2026-12-01T00:15:00.000Z', 10_100, 9_900),
        raw('2026-12-01T00:30:00.000Z', 10_100, 9_900),
        raw('2026-12-02T00:00:00.000Z', 10_100, 9_900),
      ],
    });
    assert.equal(provenance.market, 'KR_STOCK');
    assert.equal(provenance.sessionModel, 'KR_REGULAR');
    assert.equal(provenance.directionPolicy, 'LONG_ONLY');
    // 12/1 09:30 마감 이후 12/2 09:00 개장까지 — 12/1 오후 세션이 통째로 빠졌으므로 MISSING.
    assert.equal(provenance.missingGaps, 1);
    assert.equal(provenance.sessionBreakGaps, 0);
    assert.equal(provenance.unverifiedGaps, 0);
    assert.equal(provenance.calendarId, 'KRX');
    assert.equal(provenance.calendarVersion, 'krx-calendar-v1');
    assert.equal(provenance.calendarConfidence, 'CURATED');
    assert.equal(provenance.accepted, 3);
  });

  it('parses Upbit candles with UTC bar times and enforces market/to/count bounds', async () => {
    const payload = [
      { candle_date_time_utc: '2026-12-02T15:45:00', opening_price: 100, high_price: 104, low_price: 99, trade_price: 103 },
      { candle_date_time_utc: '2026-12-02T16:00:00', opening_price: 103, high_price: 106, low_price: 101, trade_price: 105 },
    ];
    const bars = parseUpbitCandles(payload);
    assert.deepEqual(bars.map((bar) => new Date(Number(bar.timestamp)).toISOString()), ['2026-12-02T15:45:00.000Z', '2026-12-02T16:00:00.000Z']);
    assert.throws(() => parseUpbitCandles({ nope: true }), /UPBIT_INVALID_RESPONSE/);

    const urls: URL[] = [];
    const fetcher = createUpbitPostSignalCandleFetcher({
      fetchImpl: (async (url: URL | string) => {
        urls.push(new URL(String(url)));
        return { ok: true, json: async () => payload } as unknown as Response;
      }) as unknown as typeof fetch,
      now: () => 1_000,
    });
    const result = await fetcher({ symbol: 'BTC', market: 'CRYPTO_SPOT', granularity: '15m', limit: 500, fromMs: Date.parse(SCANNED_AT), toMs: Date.parse(EVALUATED_AT) });
    assert.equal(result.length, 2);
    assert.equal(urls[0]!.pathname, '/v1/candles/minutes/15');
    assert.equal(urls[0]!.searchParams.get('market'), 'KRW-BTC');
    assert.equal(urls[0]!.searchParams.get('to'), EVALUATED_AT);
    assert.equal(urls[0]!.searchParams.get('count'), '200', 'count is capped at 200 regardless of requested limit');
    await assert.rejects(
      () => fetcher({ symbol: 'BTC', market: 'CRYPTO_SPOT', granularity: '7m', limit: 10, fromMs: 0, toMs: 1 }),
      /GRANULARITY_UNSUPPORTED/,
    );
  });

  it('parses Yahoo chart responses without interpolating null rows and maps KR symbols', async () => {
    const payload = {
      chart: {
        result: [{
          timestamp: [1796226300, 1796227200, 1796228100],
          indicators: { quote: [{ open: [100, null, 102], high: [104, 105, 106], low: [99, 100, 101], close: [103, null, 105] }] },
        }],
      },
    };
    const bars = parseYahooChart(payload);
    assert.equal(bars.length, 2, 'a null row is dropped, never filled');
    assert.deepEqual(bars.map((bar) => new Date(Number(bar.timestamp)).toISOString()), ['2026-12-02T15:45:00.000Z', '2026-12-02T16:15:00.000Z']);

    assert.equal(yahooSymbolOf('KR_STOCK', '005930'), '005930.KS');
    assert.equal(yahooSymbolOf('KR_STOCK', '247540.KQ'), '247540.KQ');
    assert.equal(yahooSymbolOf('US_STOCK', 'aapl'), 'AAPL');

    const urls: URL[] = [];
    const fetcher = createYahooPostSignalCandleFetcher({
      fetchImpl: (async (url: URL | string) => {
        urls.push(new URL(String(url)));
        return { ok: true, json: async () => payload } as unknown as Response;
      }) as unknown as typeof fetch,
      now: () => 1_000,
    });
    await fetcher({ symbol: 'AAPL', market: 'US_STOCK', granularity: '15m', limit: 200, fromMs: Date.parse(SCANNED_AT), toMs: Date.parse(EVALUATED_AT) });
    assert.equal(urls[0]!.pathname, '/v8/finance/chart/AAPL');
    assert.equal(urls[0]!.searchParams.get('interval'), '15m');
    assert.equal(urls[0]!.searchParams.get('period1'), String(Math.floor(Date.parse(SCANNED_AT) / 1_000)));
    assert.equal(urls[0]!.searchParams.get('period2'), String(Math.floor(Date.parse(EVALUATED_AT) / 1_000)));
    assert.equal(urls[0]!.searchParams.get('includePrePost'), 'false');
  });

  it('routes each market to its own public source and labels provenance', async () => {
    assert.equal(postBarsSourceLabelOf('CRYPTO_FUTURES'), BITGET_POST_BARS_SOURCE);
    assert.equal(postBarsSourceLabelOf('CRYPTO_SPOT'), UPBIT_POST_BARS_SOURCE);
    assert.equal(postBarsSourceLabelOf('KR_STOCK'), YAHOO_POST_BARS_SOURCE);
    const seen: string[] = [];
    const dispatcher = createFourMarketPostSignalCandleFetcher({
      now: () => 1_000,
      fetchImpl: (async (url: URL | string) => {
        const text = String(url);
        seen.push(text);
        if (text.includes('history-candles')) return { ok: true, json: async () => ({ code: '00000', data: [['1796226300000', '100', '104', '99', '103']] }) } as unknown as Response;
        if (text.includes('upbit')) return { ok: true, json: async () => [{ candle_date_time_utc: '2026-12-02T15:45:00', opening_price: 100, high_price: 104, low_price: 99, trade_price: 103 }] } as unknown as Response;
        return { ok: true, json: async () => ({ chart: { result: [{ timestamp: [1796226300], indicators: { quote: [{ open: [100], high: [104], low: [99], close: [103] }] } }] } }) } as unknown as Response;
      }) as unknown as typeof fetch,
    });
    const base = { limit: 50, fromMs: Date.parse(SCANNED_AT), toMs: Date.parse(EVALUATED_AT), granularity: '15m', symbol: 'X' };
    assert.equal((await dispatcher({ ...base, symbol: 'BTCUSDT', market: 'CRYPTO_FUTURES' })).length, 1);
    assert.equal((await dispatcher({ ...base, symbol: 'BTC', market: 'CRYPTO_SPOT' })).length, 1);
    assert.equal((await dispatcher({ ...base, symbol: '005930', market: 'KR_STOCK' })).length, 1);
    assert.equal((await dispatcher({ ...base, symbol: 'AAPL', market: 'US_STOCK' })).length, 1);
    assert.equal(seen.length, 4);
    await assert.rejects(async () => { await dispatcher({ ...base, market: 'FX' }); }, /MARKET_UNSUPPORTED/);
  });

  it('evaluates a mixed 4-market batch with one accounting identity and no cross-market leakage', async () => {
    const { repo, events } = await seeded([
      candidate('FUTUSDT'), candidate('SPOTX'), candidate('005930'), candidate('AAPL'),
    ]);
    const markets = ['CRYPTO_FUTURES', 'CRYPTO_SPOT', 'KR_STOCK', 'US_STOCK'] as const;
    const withMarket = events.map((event, index) => ({
      ...event,
      // 심볼과 시장을 함께 바꾼 사본(테스트 픽스처) — signalId는 원본 그대로 쓴다.
      snapshot: { ...event.snapshot, market: markets[index]! },
    })) as PersistentSignalEvent[];
    for (const event of withMarket) await repo.insertSignal(event);

    const calls: string[] = [];
    const fetchCandles = async (request: { market: string }) => {
      calls.push(request.market);
      if (request.market === 'CRYPTO_SPOT') return [raw('2026-12-02T15:45:00.000Z', 104, 94)]; // 손절 → LOSS
      if (request.market === 'KR_STOCK') return [raw('2026-12-02T15:45:00.000Z', 104, 99)]; // 표류 → EXPIRED
      return [raw('2026-12-02T15:45:00.000Z', 104, 99), raw('2026-12-02T16:00:00.000Z', 106, 101)]; // 목표 → WIN
    };
    const result = await runScannerOutcomeBatchFromSource({
      repository: repo, ownerId: 'user-a', events: withMarket, evaluatedAtIso: EVALUATED_AT, fetchCandles,
    });
    assert.deepEqual(calls.sort(), [...markets].sort(), 'each market queried exactly once');
    assert.equal(result.report.inputEvents, 4);
    assert.equal(result.report.resolved, 4);
    assert.equal(result.report.accountedEvents, 4);
    assert.equal(result.report.accountingIdentityHolds, true);
    const outcomes = Object.fromEntries((await repo.listOutcomes('user-a')).map((row) => [row.signalId, row.outcome]));
    assert.equal(outcomes[withMarket[0]!.signalId], 'WIN');
    assert.equal(outcomes[withMarket[1]!.signalId], 'LOSS');
    assert.equal(outcomes[withMarket[2]!.signalId], 'EXPIRED');
    assert.equal(outcomes[withMarket[3]!.signalId], 'WIN');
    const labels = new Map(result.provenance.map((row) => [row.market, row.source]));
    assert.equal(labels.get('CRYPTO_SPOT'), UPBIT_POST_BARS_SOURCE);
    assert.equal(labels.get('KR_STOCK'), YAHOO_POST_BARS_SOURCE);
  });

  it('preserves a previously resolved outcome and records a differing re-resolution as CONFLICT', async () => {
    const { repo, events } = await seeded([candidate('FUTUSDT')]);
    const first = await runScannerOutcomeBatchFromSource({
      repository: repo, ownerId: 'user-a', events, evaluatedAtIso: EVALUATED_AT,
      fetchCandles: async () => [raw('2026-12-02T15:45:00.000Z', 104, 99), raw('2026-12-02T16:00:00.000Z', 106, 101)],
    });
    assert.equal(first.report.resolved, 1);
    const original = (await repo.listOutcomes('user-a'))[0]!;
    assert.equal(original.outcome, 'WIN');

    // 새 원천/재평가가 다른 결과를 주면 덮어쓰지 않고 충돌로 분리한다.
    const second = await runScannerOutcomeBatchFromSource({
      repository: repo, ownerId: 'user-a', events, evaluatedAtIso: EVALUATED_AT,
      fetchCandles: async () => [raw('2026-12-02T15:45:00.000Z', 101, 94)],
    });
    assert.equal(second.report.conflicts, 1);
    assert.equal(second.report.items[0]!.code, 'EXISTING_OUTCOME_DIFFERS');
    assert.deepEqual((await repo.listOutcomes('user-a'))[0], original, 'the first resolution stays canonical');
  });

  it('does not evaluate a SHORT signal in LONG_ONLY markets but keeps futures SHORT evaluable', async () => {
    const { repo, events } = await seeded([candidate('KRX'), candidate('FUTSHORT', 'SHORT_CANDIDATE')]);
    const krShort: PersistentSignalEvent = { ...events[0]!, snapshot: { ...events[0]!.snapshot, market: 'KR_STOCK', direction: 'SHORT' } };
    const futuresShort: PersistentSignalEvent = { ...events[1]!, snapshot: { ...events[1]!.snapshot, market: 'CRYPTO_FUTURES' } };
    await repo.insertSignal(krShort);
    await repo.insertSignal(futuresShort);
    let calls = 0;
    const result = await runScannerOutcomeBatchFromSource({
      repository: repo, ownerId: 'user-a', events: [krShort, futuresShort], evaluatedAtIso: EVALUATED_AT,
      fetchCandles: async () => { calls += 1; return [raw('2026-12-02T15:45:00.000Z', 104, 99)]; },
    });
    assert.equal(calls, 1, 'the LONG_ONLY market is not queried for a SHORT signal');
    const krRow = result.provenance.find((row) => row.market === 'KR_STOCK')!;
    assert.equal(krRow.skippedReason, 'UNSUPPORTED_DIRECTION');
    assert.equal(krRow.directionPolicy, 'LONG_ONLY');
    assert.equal(result.report.pending, 1);
    assert.equal(result.report.resolved, 1, 'futures SHORT is a supported direction');
    assert.equal(result.report.accountingIdentityHolds, true);
  });

  it('keeps bounded queries and deadline accounting across markets', async () => {
    const candidates = ['A', 'B', 'C'].map((symbol) => candidate(symbol));
    const { repo, events } = await seeded(candidates);
    const withMarket = events.map((event, index) => ({
      ...event,
      snapshot: { ...event.snapshot, market: index === 0 ? 'KR_STOCK' : index === 1 ? 'CRYPTO_SPOT' : 'US_STOCK' },
    })) as PersistentSignalEvent[];
    for (const event of withMarket) await repo.insertSignal(event);
    let calls = 0;
    const limited = await collectScannerPostBars({
      events: withMarket, evaluatedAtIso: EVALUATED_AT, maxEvents: 1,
      fetchCandles: async () => { calls += 1; return []; },
    });
    assert.equal(calls, 1);
    assert.equal(limited.truncatedEvents, 2);
    assert.equal(limited.provenance.filter((row) => row.skippedReason === 'MAX_EVENTS_EXCEEDED').length, 2);

    const bounded = await runScannerOutcomeBatchFromSource({
      repository: repo, ownerId: 'user-a', events: withMarket, evaluatedAtIso: EVALUATED_AT,
      deadlineMs: 1, itemTimeoutMs: 1, concurrency: 1,
      fetchCandles: async () => new Promise<never>(() => undefined),
    });
    assert.equal(bounded.report.inputEvents, 3);
    assert.equal(bounded.report.accountingIdentityHolds, true);
    assert.ok(bounded.provenance.every((row) => row.fetchFailed || row.skippedReason === 'DEADLINE_EXHAUSTED'));
    assert.equal((await repo.listOutcomes('user-a')).length, 0, 'a deadline cannot fabricate an outcome');
  });
});
