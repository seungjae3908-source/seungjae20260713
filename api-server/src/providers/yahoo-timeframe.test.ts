import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregateYahooDerivedTimeframe, yahooChartParams, getCandles, getQuote } from './yahoo';

function publicChart(symbol = 'AAPL') {
  return new Response(JSON.stringify({ chart: { result: [{ meta: { symbol, regularMarketTime: 1_700_000_000 }, timestamp: [1_700_000_000],
    indicators: { quote: [{ open: [100], high: [102], low: [99], close: [101], volume: [10] }] } }] } }));
}

test('scanner bounds history without changing long-history chart requests', async t => {
  const reads: URL[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => { reads.push(new URL(String(input))); return publicChart(); });
  await getCandles('AAPL', '1D', { purpose: 'scanner' });
  await getCandles('AAPL', '60m', { purpose: 'scanner' });
  await getCandles('AAPL', '1D');
  assert.deepEqual(reads.map(url => url.searchParams.get('range')), ['1y', '2mo', '10y']);
});

test('a fast successful chart does not start a redundant late hedge', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return publicChart(); });
  await getQuote('AAPL');
  await new Promise(resolve => setTimeout(resolve, 210));
  assert.equal(calls, 1);
});

test('Korean scanner uses the roster exchange, never a guessed KOSPI alias', async t => {
  const symbols: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const symbol = decodeURIComponent(new URL(String(input)).pathname.split('/').at(-1)!);
    symbols.push(symbol); return publicChart(symbol);
  });
  await getCandles('247540', '1D', { purpose: 'scanner', exchange: 'KOSDAQ' });
  await getCandles('005930', '1D', { purpose: 'scanner', exchange: 'KOSPI' });
  await getCandles('000020', '1D', { purpose: 'scanner', exchange: '유가증권' });
  await assert.rejects(getCandles('247540', '1D', { purpose: 'scanner', exchange: 'KONEX' }), /EXCHANGE_MAPPING_UNAVAILABLE/);
  assert.deepEqual(symbols, ['247540.KQ', '005930.KS', '000020.KS']);
});

test('Yahoo rejects cross-symbol evidence and never invents missing prices', async t => {
  t.mock.method(globalThis, 'fetch', async () => publicChart('MSFT'));
  await assert.rejects(getCandles('AAPL', '1D'), /YAHOO_PROVIDER_SYMBOL_MISMATCH/);
});

test('pre-abort makes zero public calls and active abort terminates non-cooperative fetch', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', () => { calls++; return new Promise(() => {}); });
  const early = new AbortController(); early.abort(new Error('EARLY_ABORT'));
  await assert.rejects(getCandles('AAPL', '1D', { signal: early.signal }), /EARLY_ABORT/);
  assert.equal(calls, 0);
  const active = new AbortController();
  const pending = getCandles('AAPL', '1D', { signal: active.signal });
  active.abort(new Error('ACTIVE_ABORT'));
  await assert.rejects(pending, /ACTIVE_ABORT/);
  assert.equal(calls, 1);
});

test('hard public deadline settles even if both transports ignore abort', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const signals: AbortSignal[] = [];
  t.mock.method(globalThis, 'fetch', (_input: unknown, init?: RequestInit) => { signals.push(init!.signal as AbortSignal); return new Promise(() => {}); });
  const pending = getCandles('AAPL', '1D');
  const rejection = assert.rejects(pending, /YAHOO_CHART_BUDGET_EXCEEDED/);
  t.mock.timers.tick(180);
  t.mock.timers.tick(2_620);
  await rejection;
  assert.equal(signals.length, 2);
  assert.ok(signals.every(signal => signal.aborted));
});

function candle(time: string, open: number, high: number, low: number, close: number, volume: number) {
  return { time, open, high, low, close, volume };
}

test('Yahoo intraday requests preserve the requested supported interval', () => {
  assert.deepEqual(yahooChartParams('1m'), { range: '7d', interval: '1m' });
  assert.deepEqual(yahooChartParams('5m'), { range: '60d', interval: '5m' });
  assert.deepEqual(yahooChartParams('15m'), { range: '60d', interval: '15m' });
  assert.deepEqual(yahooChartParams('30m'), { range: '1mo', interval: '30m' });
  assert.deepEqual(yahooChartParams('1H'), { range: '2y', interval: '60m' });
});

test('Yahoo direct requests reject unsupported intervals instead of returning mislabeled candles', () => {
  assert.throws(() => yahooChartParams('3m'), /YAHOO_UNSUPPORTED_TIMEFRAME:3m/);
  assert.throws(() => yahooChartParams('4H'), /YAHOO_UNSUPPORTED_TIMEFRAME:4H/);
  assert.throws(() => yahooChartParams('unknown'), /YAHOO_UNSUPPORTED_TIMEFRAME:unknown/);
});

test('Yahoo derives a real 3m candle from three contiguous observed 1m candles', () => {
  const rows = [
    candle('2026-08-18T14:30:00.000Z', 100, 102, 99, 101, 10),
    candle('2026-08-18T14:31:00.000Z', 101, 104, 100, 103, 20),
    candle('2026-08-18T14:32:00.000Z', 103, 105, 102, 104, 30),
  ];

  assert.deepEqual(aggregateYahooDerivedTimeframe('3m', rows), [
    candle('2026-08-18T14:30:00.000Z', 100, 105, 99, 104, 60),
  ]);
});

test('Yahoo derives a real 4H candle from four contiguous observed 60m candles', () => {
  const rows = [
    candle('2026-08-18T14:30:00.000Z', 100, 102, 99, 101, 10),
    candle('2026-08-18T15:30:00.000Z', 101, 104, 100, 103, 20),
    candle('2026-08-18T16:30:00.000Z', 103, 106, 102, 105, 30),
    candle('2026-08-18T17:30:00.000Z', 105, 108, 104, 107, 40),
  ];

  assert.deepEqual(aggregateYahooDerivedTimeframe('4H', rows), [
    candle('2026-08-18T14:30:00.000Z', 100, 108, 99, 107, 100),
  ]);
});

test('Yahoo derived timeframes never bridge an overnight or missing-data gap', () => {
  const rows = [
    candle('2026-08-18T14:30:00.000Z', 100, 101, 99, 100, 10),
    candle('2026-08-18T14:31:00.000Z', 100, 101, 99, 100, 10),
    candle('2026-08-19T14:30:00.000Z', 110, 111, 109, 110, 10),
    candle('2026-08-19T14:31:00.000Z', 110, 111, 109, 110, 10),
    candle('2026-08-19T14:32:00.000Z', 110, 112, 109, 111, 10),
  ];

  assert.deepEqual(aggregateYahooDerivedTimeframe('3m', rows), [
    candle('2026-08-19T14:30:00.000Z', 110, 112, 109, 111, 30),
  ]);
});

test('Yahoo 4H keeps the afternoon session bucket instead of dropping it', () => {
  const hours = [0, 1, 2, 3, 4, 5, 6].map((hour) => candle(
    new Date(Date.UTC(2026, 11, 14, hour, 0, 0)).toISOString(),
    100 + hour, 101 + hour, 99 + hour, 100.5 + hour, 10 + hour,
  ));
  const result = aggregateYahooDerivedTimeframe('4H', hours);
  assert.equal(result.length, 2);
  assert.equal(result[0].time, '2026-12-14T00:00:00.000Z');
  assert.equal(result[0].open, 100);
  assert.equal(result[0].high, 104);
  assert.equal(result[0].low, 99);
  assert.equal(result[0].close, 103.5);
  assert.equal(result[0].volume, 10 + 11 + 12 + 13);
  // 13:00-15:30 KST 오후 세션 3봉
  assert.equal(result[1].time, '2026-12-14T04:00:00.000Z');
  assert.equal(result[1].high, 107);
  assert.equal(result[1].close, 106.5);
  assert.equal(result[1].volume, 14 + 15 + 16);
});

test('Yahoo 4H keeps a short closing bucket only when it has at least two bars', () => {
  const five = [0, 1, 2, 3, 4].map((hour) => candle(
    new Date(Date.UTC(2026, 11, 14, hour, 0, 0)).toISOString(),
    100, 101, 99, 100, 10,
  ));
  assert.equal(aggregateYahooDerivedTimeframe('4H', five).length, 1);
  const six = five.concat(candle('2026-12-14T05:00:00.000Z', 100, 101, 99, 100, 10));
  assert.equal(aggregateYahooDerivedTimeframe('4H', six).length, 2);
});

test('Yahoo drops a trailing placeholder bar (flat OHLC, zero volume)', async t => {
  const payload = {
    chart: {
      result: [{
        meta: { symbol: 'AAPL', regularMarketTime: 1_700_007_200 },
        timestamp: [1_700_000_000, 1_700_003_600, 1_700_007_200],
        indicators: {
          quote: [{
            open: [100, 101, 102],
            high: [102, 103, 102],
            low: [99, 100, 102],
            close: [101, 102, 102],
            volume: [10, 20, 0],
          }],
        },
      }],
    },
  };
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(payload)));
  const rows = await getCandles('AAPL', '1H');
  assert.equal(rows.length, 2);
  assert.equal(rows.at(-1)?.time, new Date(1_700_003_600 * 1_000).toISOString());
});

test('preferred share dash ticker falls back to Yahoo -P symbol only on not-found', async t => {
  const symbols: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const symbol = decodeURIComponent(new URL(String(input)).pathname.split('/').at(-1)!);
    symbols.push(symbol);
    if (symbol === 'ABR-D') return new Response('not found', { status: 404 });
    return publicChart(symbol);
  });
  const rows = await getCandles('ABR-D', '1D', { purpose: 'scanner' });
  assert.ok(rows.length > 0);
  assert.ok(symbols.includes('ABR-D'));
  assert.ok(symbols.includes('ABR-PD'));
});

test('Korean ETF suffix mismatch retries the other exchange suffix after not-found', async t => {
  const symbols: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const symbol = decodeURIComponent(new URL(String(input)).pathname.split('/').at(-1)!);
    symbols.push(symbol);
    if (symbol === '102110.KQ') return new Response('not found', { status: 404 });
    return publicChart(symbol);
  });
  const rows = await getCandles('102110.KQ', '1D', { purpose: 'scanner' });
  assert.ok(rows.length > 0);
  assert.ok(symbols.includes('102110.KQ'));
  assert.ok(symbols.includes('102110.KS'));
});

test('scanner chart uses the 6s scanner network budget instead of the 2.8s browser default', async t => {
  // 회귀: 예전에는 스캐너 예산(6초)을 넘겨도 fetchJson 하드 타임아웃이 2.8초로 고정돼
  // 3초 내외로 응답하는 종목이 YAHOO_FETCH_TIMEOUT/HEDGED_PAIR_FAILED 로 실패했다.
  t.mock.method(globalThis, 'fetch', async () => {
    await new Promise(resolve => setTimeout(resolve, 3_050));
    return new Response(JSON.stringify({ chart: { result: [{ meta: { symbol: 'AAPL', regularMarketTime: 1_700_000_000 }, timestamp: [1_700_000_000],
      indicators: { quote: [{ open: [100], high: [102], low: [99], close: [101], volume: [10] }] } }] } }));
  });
  const candles = await getCandles('AAPL', '1D', { purpose: 'scanner' });
  assert.ok(Array.isArray(candles) && candles.length > 0);
});
