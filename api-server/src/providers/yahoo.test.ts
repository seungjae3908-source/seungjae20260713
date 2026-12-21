import assert from 'node:assert/strict';
import test from 'node:test';

import { getCandles, getIndexQuote, getQuote, resetYahooRequestGateForTests } from './yahoo';

const originalFetch = globalThis.fetch;
const originalNow = Date.now;

function response(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

function updatedAtOf(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || !('updatedAt' in value)) return undefined;
  const updatedAt = (value as { updatedAt?: unknown }).updatedAt;
  return typeof updatedAt === 'string' ? updatedAt : undefined;
}

function chartResult(options: {
  regularMarketTime?: number;
  timestamp?: number;
  price?: number;
} = {}) {
  const price = options.price ?? 250;
  const timestamp = options.timestamp ?? Math.floor(Date.parse('2026-09-10T09:30:00.000Z') / 1000);
  return {
    chart: {
      result: [{
        meta: {
          currency: 'USD',
          regularMarketPrice: price,
          regularMarketTime: options.regularMarketTime,
          previousClose: price - 1,
        },
        timestamp: [timestamp],
        indicators: {
          quote: [{
            open: [price - 0.5],
            high: [price + 1],
            low: [price - 1],
            close: [price],
            volume: [1000],
          }],
        },
      }],
    },
  };
}

test.afterEach(() => {
  globalThis.fetch = originalFetch;
  Date.now = originalNow;
  resetYahooRequestGateForTests();
});

test('preserves Yahoo regularMarketTime instead of request wall clock', async () => {
  Date.now = () => Date.parse('2026-09-10T10:00:00.000Z');
  const providerTime = Math.floor(Date.parse('2026-09-10T09:42:17.000Z') / 1000);
  globalThis.fetch = async () => response(chartResult({ regularMarketTime: providerTime }));

  const quote = await getQuote('AAPL');
  assert.equal(updatedAtOf(quote), '2026-09-10T09:42:17.000Z');
  assert.notEqual(updatedAtOf(quote), new Date(Date.now()).toISOString());
});

test('uses the timestamp aligned with the last valid Yahoo candle when meta time is absent', async () => {
  Date.now = () => Date.parse('2026-09-10T10:00:00.000Z');
  const candleTime = Math.floor(Date.parse('2026-09-10T09:31:00.000Z') / 1000);
  globalThis.fetch = async () => response(chartResult({ timestamp: candleTime }));

  const quote = await getQuote('MSFT');
  const index = await getIndexQuote('^GSPC');
  assert.equal(updatedAtOf(quote), '2026-09-10T09:31:00.000Z');
  assert.equal(index.updatedAt, '2026-09-10T09:31:00.000Z');
});

test('fails closed on materially future Yahoo provider time', async () => {
  Date.now = () => Date.parse('2026-09-10T10:00:00.000Z');
  const futureTime = Math.floor(Date.parse('2026-09-10T10:10:01.000Z') / 1000);
  globalThis.fetch = async () => response(chartResult({ regularMarketTime: futureTime }));

  await assert.rejects(getQuote('NVDA'), /YAHOO_PROVIDER_TIMESTAMP_INVALID/);
});

function dailySeriesResult(options: {
  symbol: string;
  closes: number[];
  dayStarts: string[];
  regularMarketPrice: number;
  regularMarketTime: string;
  chartPreviousClose: number;
  previousClose?: number;
}) {
  return {
    chart: {
      result: [{
        meta: {
          symbol: options.symbol,
          currency: 'KRW',
          regularMarketPrice: options.regularMarketPrice,
          regularMarketTime: Math.floor(Date.parse(options.regularMarketTime) / 1000),
          chartPreviousClose: options.chartPreviousClose,
          previousClose: options.previousClose,
          gmtoffset: 32_400,
        },
        timestamp: options.dayStarts.map(value => Math.floor(Date.parse(value) / 1000)),
        indicators: {
          quote: [{
            open: options.closes,
            high: options.closes,
            low: options.closes,
            close: options.closes,
            volume: options.closes.map(() => 100),
          }],
        },
      }],
    },
  };
}

test('daily change uses the prior daily bar, never the 1mo chartPreviousClose', async () => {
  Date.now = () => Date.parse('2026-10-16T07:00:00.000Z');
  globalThis.fetch = async () => response(dailySeriesResult({
    symbol: '^KS11',
    closes: [3000, 3100, 3200],
    dayStarts: ['2026-10-14T00:00:00.000Z', '2026-10-15T00:00:00.000Z', '2026-10-16T00:00:00.000Z'],
    regularMarketPrice: 3200,
    regularMarketTime: '2026-10-16T06:30:00.000Z',
    chartPreviousClose: 3800,
  }));

  const index = await getIndexQuote('^KS11');
  assert.equal(index.changeAmount, 100);
  assert.ok(Math.abs(index.changePercent - (100 / 3100) * 100) < 1e-9);

  globalThis.fetch = async () => response(dailySeriesResult({
    symbol: '005930.KS',
    closes: [70000, 71000, 72000],
    dayStarts: ['2026-10-14T00:00:00.000Z', '2026-10-15T00:00:00.000Z', '2026-10-16T00:00:00.000Z'],
    regularMarketPrice: 72000,
    regularMarketTime: '2026-10-16T06:30:00.000Z',
    chartPreviousClose: 85000,
  }));
  const quote = await getQuote('005930.KS') as { previousClose?: number; changeAmount?: number };
  assert.equal(quote.previousClose, 71000);
  assert.equal(quote.changeAmount, 1000);
});

test('uses the last bar as previous close when today has no daily bar yet', async () => {
  Date.now = () => Date.parse('2026-10-16T01:00:00.000Z');
  globalThis.fetch = async () => response(dailySeriesResult({
    symbol: '^KS11',
    closes: [3000, 3100],
    dayStarts: ['2026-10-14T00:00:00.000Z', '2026-10-15T00:00:00.000Z'],
    regularMarketPrice: 3131,
    regularMarketTime: '2026-10-16T00:30:00.000Z',
    chartPreviousClose: 3800,
  }));

  const index = await getIndexQuote('^KS11');
  assert.equal(index.changeAmount, 31);
});

test('falls back to meta.previousClose only when the series has no prior bar', async () => {
  Date.now = () => Date.parse('2026-10-16T07:00:00.000Z');
  globalThis.fetch = async () => response(dailySeriesResult({
    symbol: '^KS11',
    closes: [3200],
    dayStarts: ['2026-10-16T00:00:00.000Z'],
    regularMarketPrice: 3200,
    regularMarketTime: '2026-10-16T06:30:00.000Z',
    chartPreviousClose: 3800,
    previousClose: 3150,
  }));

  const index = await getIndexQuote('^KS11');
  assert.equal(index.changeAmount, 50);
});

test('retries HTTP 429 briefly so one rate-limited symbol does not fail the whole scanner page', async () => {
  Date.now = () => Date.parse('2026-09-10T10:00:00.000Z');
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls <= 2) return new Response('Too Many Requests', { status: 429 });
    return response(chartResult({ regularMarketTime: Math.floor(Date.parse('2026-09-10T09:59:00.000Z') / 1000) }));
  };

  try {
    const quote = await getQuote('AAPL');
    assert.equal(calls, 3);
    assert.equal(updatedAtOf(quote), '2026-09-10T09:59:00.000Z');
  } finally {
    globalThis.fetch = originalFetch;
    Date.now = originalNow;
  }
});

test('still fails closed when HTTP 429 persists beyond the retry budget', async () => {
  Date.now = () => Date.parse('2026-09-10T10:00:00.000Z');
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return new Response('Too Many Requests', { status: 429 }); };

  try {
    await assert.rejects(getQuote('AAPL'), /YAHOO_CHART_HTTP_429|YAHOO_CHART_BUDGET_EXCEEDED|YAHOO_RATE_LIMIT_COOLDOWN/);
    assert.ok(calls >= 3, `expected at least 3 attempts, got ${calls}`);
  } finally {
    globalThis.fetch = originalFetch;
    Date.now = originalNow;
  }
});

test('opens the 429 breaker and sends no requests while cooling down', async () => {
  Date.now = () => Date.parse('2026-09-10T10:00:00.000Z');
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; return new Response('Too Many Requests', { status: 429 }); };

  await assert.rejects(getQuote('AAPL'), /YAHOO_CHART_HTTP_429|YAHOO_RATE_LIMIT_COOLDOWN/);
  const afterFirst = calls;
  assert.ok(afterFirst >= 4, `expected breaker to open after retries, got ${afterFirst} calls`);
  await assert.rejects(getQuote('AAPL'), /YAHOO_RATE_LIMIT_COOLDOWN/);
  assert.equal(calls, afterFirst, 'cooldown must not send further Yahoo requests');
});

test('reuses scanner chart responses within the cache TTL across lanes', async () => {
  Date.now = () => Date.parse('2026-09-10T10:00:00.000Z');
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return response(chartResult({ regularMarketTime: Math.floor(Date.parse('2026-09-10T09:59:00.000Z') / 1000) }));
  };

  await getQuote('AAPL', { purpose: 'scanner' });
  await getQuote('AAPL', { purpose: 'scanner' });
  assert.equal(calls, 1, 'second scanner quote must come from cache');
  await getQuote('AAPL');
  assert.equal(calls, 2, 'non-scanner callers stay uncached');
});

test('scanner quote shares the in-flight 15m chart request with candles and derives change from meta', async () => {
  Date.now = () => Date.parse('2026-09-10T10:00:00.000Z');
  const urls: string[] = [];
  globalThis.fetch = async (input: RequestInfo | URL) => {
    urls.push(String(input));
    return response({
      chart: { result: [{
        meta: {
          currency: 'USD', symbol: 'AAPL',
          regularMarketPrice: 337.76,
          previousClose: 328.73,
          regularMarketVolume: 146212118,
          regularMarketTime: Math.floor(Date.parse('2026-09-10T09:59:00.000Z') / 1000),
          gmtoffset: -18000,
        },
        timestamp: [Math.floor(Date.parse('2026-09-10T09:30:00.000Z') / 1000)],
        indicators: { quote: [{ open: [330.1], high: [338.6], low: [326.33], close: [337.76], volume: [1200000] }] },
      }] },
    });
  };
  const [candles, quote] = await Promise.all([
    getCandles('AAPL', '15m', { purpose: 'scanner' }),
    getQuote('AAPL', { purpose: 'scanner' }) as Promise<{ price: number; previousClose: number; changePercent: number; volume: number }>,
  ]);
  assert.equal(candles.length, 1);
  assert.equal(urls.length, 1, '15m candles and scanner quote share one network request');
  assert.ok(urls[0].includes('interval=15m'));
  assert.equal(quote.price, 337.76);
  assert.equal(quote.previousClose, 328.73);
  assert.ok(Math.abs(quote.changePercent - 2.7469) < 0.01);
  assert.equal(quote.volume, 146212118);
});

test('scanner quote falls back to the daily quote chart when 15m meta lacks previous close', async () => {
  Date.now = () => Date.parse('2026-09-10T10:00:00.000Z');
  const urls: string[] = [];
  globalThis.fetch = async (input: RequestInfo | URL) => {
    urls.push(String(input));
    if (String(input).includes('interval=15m')) {
      return response({ chart: { result: [{
        meta: { currency: 'USD', symbol: 'AAPL', regularMarketPrice: 337.76, regularMarketTime: Math.floor(Date.parse('2026-09-10T09:59:00.000Z') / 1000) },
        timestamp: [Math.floor(Date.parse('2026-09-10T09:30:00.000Z') / 1000)],
        indicators: { quote: [{ open: [330], high: [338], low: [326], close: [337.76], volume: [1000] }] },
      }] } });
    }
    return response(chartResult({ regularMarketTime: Math.floor(Date.parse('2026-09-10T09:59:00.000Z') / 1000) }));
  };
  const quote = await getQuote('AAPL', { purpose: 'scanner' }) as { price?: number; previousClose?: number };
  assert.equal(urls.length, 2, 'falls back to the 1mo/1d quote chart');
  assert.ok(urls[1].includes('interval=1d'));
  assert.equal(quote.previousClose, 249);
});

test('scanner chart retries once when both hedged hosts exceed the network budget', async () => {
  Date.now = () => Date.parse('2026-09-10T10:00:00.000Z');
  let calls = 0;
  globalThis.fetch = async (_input: RequestInfo | URL, init?: RequestInit) => {
    calls += 1;
    if (calls <= 2) {
      return await new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        const fail = () => reject(signal?.reason ?? new Error('ABORTED'));
        if (signal?.aborted) { fail(); return; }
        signal?.addEventListener('abort', fail, { once: true });
      });
    }
    return response({
      chart: { result: [{
        meta: {
          currency: 'USD', symbol: 'AAPL',
          regularMarketPrice: 337.76,
          previousClose: 328.73,
          regularMarketVolume: 146212118,
          regularMarketTime: Math.floor(Date.parse('2026-09-10T09:59:00.000Z') / 1000),
          gmtoffset: -18000,
        },
        timestamp: [Math.floor(Date.parse('2026-09-10T09:30:00.000Z') / 1000)],
        indicators: { quote: [{ open: [330.1], high: [338.6], low: [326.33], close: [337.76], volume: [1200000] }] },
      }] },
    });
  };
  const quote = await getQuote('AAPL', { purpose: 'scanner' }) as { price?: number; previousClose?: number };
  assert.ok(calls >= 3, `expected a second attempt after the budget expired, got ${calls} calls`);
  assert.equal(quote.price, 337.76);
  assert.equal(quote.previousClose, 328.73);
});

test('maps KR ETF·ETN product market to Yahoo .KS in scanner mode (069500·102110 고착)', async () => {
  Date.now = () => Date.parse('2026-09-10T10:00:00.000Z');
  const urls: string[] = [];
  globalThis.fetch = async (input: unknown) => {
    urls.push(String(input));
    return response(chartResult({ regularMarketTime: Math.floor(Date.parse('2026-09-10T09:59:00.000Z') / 1000) }));
  };

  try {
    await getCandles({ ticker: '069500', name: 'KODEX 200' } as never, '15m', { exchange: 'ETF·ETN', purpose: 'scanner' });
    assert.ok(urls.length > 0, 'yahoo chart was requested');
    assert.ok(urls.every((url) => url.includes('/069500.KS?')), `expected .KS requests, got ${urls.join(',')}`);
  } finally {
    globalThis.fetch = originalFetch;
    Date.now = originalNow;
  }
});
