import test from 'node:test';
import assert from 'node:assert/strict';
import type { Candle } from '../sample/types';
import {
  ScannerUniverseService,
  clearScannerUniverseCacheForTests,
  excludeUnsupportedKrPublicProviderSymbols,
  requiresPublicOnlyKrUniverse,
  type ScannerUniverseEntry,
} from './scanner-universe.service';
import { aggregateUsSessionCandles, completedStockScannerCandles, stockScannerContextTimeframe } from './stock-signal-scanner.service';

test('US 1D 스캔의 상위 시간봉 맥락은 60분봉이다(4H 집계는 하루 1봉뿐이라 EMA60·HTF 재구성 불가)', () => {
  assert.equal(stockScannerContextTimeframe('US', '1D', 'position'), '60m');
  assert.equal(stockScannerContextTimeframe('US', '4H', 'swing'), '60m');
  assert.equal(stockScannerContextTimeframe('US', '15m', 'scalping'), '15m');
  assert.equal(stockScannerContextTimeframe('KR', '1D', 'position'), '4H');
});

test('stock scanner uses completed intraday bars and preserves invalid/future facts for explicit quality rejection', () => {
  const now = Date.parse('2026-10-12T15:30:00Z');
  const closed = row('2026-10-12T15:15:00Z', 100, 102, 99, 101, 10);
  const pending = { ...closed, time: '2026-10-12T15:29:00Z' };
  const future = { ...closed, time: '2026-10-12T15:31:00Z' };
  const invalid = { ...closed, time: 'invalid-time' };
  assert.deepEqual(completedStockScannerCandles('US', '15m', [closed, pending, future, invalid], now), [closed, future, invalid]);
  assert.equal(completedStockScannerCandles('KR', '15m', [{ ...closed, time: '20261012122900' }],
    Date.parse('2026-10-12T03:30:00Z')).length, 0, 'Kiwoom compact KST bars follow the same completion gate');
});

test('daily scanner bars become complete at the exchange local close, including New York DST', () => {
  const us = row('2026-10-12T13:30:00Z', 100, 102, 99, 101, 10);
  assert.equal(completedStockScannerCandles('US', '1D', [us], Date.parse('2026-10-12T19:59:00Z')).length, 0);
  assert.equal(completedStockScannerCandles('US', '1D', [us], Date.parse('2026-10-12T20:00:00Z')).length, 1);
  const kr = { ...us, time: '2026-10-12T00:00:00Z' };
  assert.equal(completedStockScannerCandles('KR', '1D', [kr], Date.parse('2026-10-12T06:29:00Z')).length, 0);
  assert.equal(completedStockScannerCandles('KR', '1D', [kr], Date.parse('2026-10-12T06:30:00Z')).length, 1);
});

function row(
  time: string,
  open: number,
  high: number,
  low: number,
  close: number,
  volume: number,
): Candle {
  return { time, open, high, low, close, volume };
}

function simple(time: string, value: number): Candle {
  return row(time, value, value + 2, value - 2, value + 1, value * 10);
}

test('KR scanner treats an unconfigured Kiwoom provider as public-only and excludes unsupported KRX codes', () => {
  assert.equal(requiresPublicOnlyKrUniverse(undefined, false), true);
  assert.equal(requiresPublicOnlyKrUniverse(undefined, true), false);
  assert.equal(requiresPublicOnlyKrUniverse('true', true), true);

  const entries: ScannerUniverseEntry[] = [
    {
      ticker: '005930', name: '삼성전자', market: 'KR', currency: 'KRW', assetType: 'STOCK',
      exchange: 'KOSPI', listingStatus: 'LISTED', source: 'krx-symbol-master',
    },
    {
      ticker: '0000Z0', name: '공개 공급자 미지원 상품', market: 'KR', currency: 'KRW', assetType: 'ETF',
      exchange: 'ETF·ETN', listingStatus: 'LISTED', source: 'krx-symbol-master',
    },
    {
      ticker: '069500', name: 'KODEX 200', market: 'KR', currency: 'KRW', assetType: 'ETF',
      exchange: 'ETF·ETN', listingStatus: 'LISTED', source: 'krx-symbol-master',
    },
    {
      ticker: '059180', name: '코넥스 종목', market: 'KR', currency: 'KRW', assetType: 'STOCK',
      exchange: '코넥스', listingStatus: 'LISTED', source: 'krx-symbol-master',
    },
  ];

  const filtered = excludeUnsupportedKrPublicProviderSymbols(entries);
  assert.deepEqual(filtered.entries.map((entry) => entry.ticker), ['005930', '069500']);
  assert.deepEqual(filtered.exclusions, [{
    ticker: '0000Z0',
    name: '공개 공급자 미지원 상품',
    exchange: 'ETF·ETN',
    assetType: 'ETF',
    reason: 'PUBLIC_PROVIDER_UNSUPPORTED_ALPHANUMERIC_KRX_SYMBOL',
  }, {
    ticker: '059180',
    name: '코넥스 종목',
    exchange: '코넥스',
    assetType: 'STOCK',
    reason: 'PUBLIC_PROVIDER_UNSUPPORTED_KONEX_EXCHANGE',
  }]);
});

test('KR scanner universe deadline aborts live provider work and returns explicit stale fallback', async () => {
  clearScannerUniverseCacheForTests();
  const originalFetch = globalThis.fetch;
  const savedEnvironment = {
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
  };
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_SECRET_KEY;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  let abortedRequests = 0;

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => (
    await new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      assert.ok(signal, 'KRX universe request must carry an abort signal');
      const onAbort = () => {
        abortedRequests += 1;
        reject(signal.reason ?? new Error('aborted'));
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    })
  )) as typeof fetch;

  try {
    const result = await ScannerUniverseService.get('KR', undefined, 25);
    assert.equal(result.source, 'curated-fallback');
    assert.equal(result.partial, true);
    assert.equal(result.stale, true);
    assert.equal(result.providerErrorCount, 1);
    assert.ok(result.entries.length > 0);
    assert.equal(abortedRequests, 2);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(savedEnvironment)) {
      if (value == null) delete process.env[key];
      else process.env[key] = value;
    }
    clearScannerUniverseCacheForTests();
  }
});

test('US 3m aggregation sorts lower bars and preserves exact OHLCV', () => {
  const result = aggregateUsSessionCandles([
    row('2026-08-05T13:32:00.000Z', 12, 14, 11, 13, 30),
    row('2026-08-05T13:30:00.000Z', 10, 12, 9, 11, 10),
    row('2026-08-05T13:31:00.000Z', 11, 15, 8, 12, 20),
  ], 1, 3);

  assert.deepEqual(result, [{
    time: '2026-08-05T13:30:00.000Z',
    open: 10,
    high: 15,
    low: 8,
    close: 13,
    volume: 60,
  }]);
});

test('US 3m aggregation drops incomplete or missing lower-bar buckets without shifting later anchors', () => {
  const result = aggregateUsSessionCandles([
    simple('2026-08-05T13:33:00.000Z', 10),
    simple('2026-08-05T13:35:00.000Z', 11),
    simple('2026-08-05T13:36:00.000Z', 20),
    simple('2026-08-05T13:37:00.000Z', 21),
    simple('2026-08-05T13:38:00.000Z', 22),
  ], 1, 3);

  assert.equal(result.length, 1);
  assert.equal(result[0].time, '2026-08-05T13:36:00.000Z');
  assert.equal(result[0].open, 20);
  assert.equal(result[0].close, 23);
});

test('US 3m aggregation never crosses premarket, regular, after-hours or day boundaries', () => {
  const result = aggregateUsSessionCandles([
    simple('2026-08-05T13:27:00.000Z', 1),
    simple('2026-08-05T13:28:00.000Z', 2),
    simple('2026-08-05T13:29:00.000Z', 3),
    simple('2026-08-05T13:30:00.000Z', 10),
    simple('2026-08-05T13:31:00.000Z', 11),
    simple('2026-08-05T13:32:00.000Z', 12),
    simple('2026-08-05T20:00:00.000Z', 20),
    simple('2026-08-05T20:01:00.000Z', 21),
    simple('2026-08-05T20:02:00.000Z', 22),
    simple('2026-08-06T13:30:00.000Z', 30),
    simple('2026-08-06T13:31:00.000Z', 31),
    simple('2026-08-06T13:32:00.000Z', 32),
  ], 1, 3);

  assert.deepEqual(result.map((item) => item.time), [
    '2026-08-05T13:27:00.000Z',
    '2026-08-05T13:30:00.000Z',
    '2026-08-05T20:00:00.000Z',
    '2026-08-06T13:30:00.000Z',
  ]);
});

test('US 4H aggregation anchors at each session start and drops structural incomplete buckets', () => {
  const result = aggregateUsSessionCandles([
    simple('2026-08-05T08:00:00.000Z', 1),
    simple('2026-08-05T09:00:00.000Z', 2),
    simple('2026-08-05T10:00:00.000Z', 3),
    simple('2026-08-05T11:00:00.000Z', 4),
    simple('2026-08-05T13:30:00.000Z', 10),
    simple('2026-08-05T14:30:00.000Z', 11),
    simple('2026-08-05T15:30:00.000Z', 12),
    simple('2026-08-05T16:30:00.000Z', 13),
    simple('2026-08-05T17:30:00.000Z', 14),
    simple('2026-08-05T18:30:00.000Z', 15),
    simple('2026-08-05T20:00:00.000Z', 20),
    simple('2026-08-05T21:00:00.000Z', 21),
    simple('2026-08-05T22:00:00.000Z', 22),
    simple('2026-08-05T23:00:00.000Z', 23),
  ], 60, 240);

  assert.deepEqual(result.map((item) => item.time), [
    '2026-08-05T08:00:00.000Z',
    '2026-08-05T13:30:00.000Z',
    '2026-08-05T20:00:00.000Z',
  ]);
});

test('US session anchors remain correct across DST offsets', () => {
  const summer = aggregateUsSessionCandles([
    simple('2026-08-05T13:30:00.000Z', 1),
    simple('2026-08-05T14:30:00.000Z', 2),
    simple('2026-08-05T15:30:00.000Z', 3),
    simple('2026-08-05T16:30:00.000Z', 4),
  ], 60, 240);
  const winter = aggregateUsSessionCandles([
    simple('2026-01-05T14:30:00.000Z', 1),
    simple('2026-01-05T15:30:00.000Z', 2),
    simple('2026-01-05T16:30:00.000Z', 3),
    simple('2026-01-05T17:30:00.000Z', 4),
  ], 60, 240);

  assert.equal(summer.length, 1);
  assert.equal(summer[0].time, '2026-08-05T13:30:00.000Z');
  assert.equal(winter.length, 1);
  assert.equal(winter[0].time, '2026-01-05T14:30:00.000Z');
});
