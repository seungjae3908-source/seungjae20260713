import assert from 'node:assert/strict';
import test from 'node:test';

import { getIndexQuote, getQuote, getQuotesBatch } from './yahoo';
import * as yahoo from './yahoo';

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

test('Yahoo 배치 시세: crumb 세션으로 다종목을 1요청에 받고 가격/등락을 채운다', async () => {
  const urls: string[] = [];
  let quoteUrl = '';
  globalThis.fetch = async (input) => {
    const url = String(input);
    urls.push(url);
    if (url.startsWith('https://fc.yahoo.com')) {
      return new Response('', { status: 404, headers: { 'set-cookie': 'A1=abc; Path=/', 'content-type': 'text/html' } });
    }
    if (url.includes('/v1/test/getcrumb')) {
      return new Response('crumb123', { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    if (url.includes('/v7/finance/quote')) {
      quoteUrl = url;
      return response({
        quoteResponse: {
          result: [
            { symbol: 'AAPL', regularMarketPrice: 332.67, regularMarketPreviousClose: 338.65, regularMarketChange: -5.98, regularMarketChangePercent: -1.77, regularMarketVolume: 46435656, regularMarketOpen: 339.7, regularMarketDayHigh: 340.4, regularMarketDayLow: 331.2, regularMarketTime: 1797282001 },
            { symbol: 'MSFT', regularMarketPrice: 428.19, regularMarketPreviousClose: 439.9, regularMarketVolume: 1000, regularMarketTime: 1797282001 },
          ],
        },
      });
    }
    throw new Error(`UNEXPECTED_URL:${url}`);
  };

  const quotes = await yahoo.getQuotesBatch([
    { ticker: 'AAPL', name: 'Apple', market: 'US', currency: 'USD' } as any,
    { ticker: 'MSFT', name: 'Microsoft', market: 'US', currency: 'USD' } as any,
  ]);
  assert.match(quoteUrl, /crumb=crumb123/);
  assert.match(quoteUrl, /symbols=AAPL%2CMSFT/);
  assert.equal(quotes.get('AAPL')?.price, 332.67);
  assert.equal(quotes.get('AAPL')?.name, 'Apple');
  assert.equal(quotes.get('AAPL')?.changePercent, -1.77);
  assert.equal(quotes.get('AAPL')?.volume, 46435656);
  assert.equal(quotes.get('MSFT')?.price, 428.19);
  assert.ok(quotes.get('MSFT')?.changeAmount !== undefined);
});

test('동시 슬롯 대기 시간은 2.8초 응답 예산에 포함되지 않는다', async () => {
  let fetchCalls = 0;
  let aaplFetchAt = 0;
  globalThis.fetch = (input) => {
    const url = String(input);
    if (url.includes('/AAPL?')) {
      aaplFetchAt = Date.now();
      return Promise.resolve(response(chartResult()));
    }
    fetchCalls += 1;
    // 두 파(16건)가 각각 2초씩 슬롯을 점유해 뒤에 줄 선 AAPL 은 3.8초 이상 기다린다.
    if (fetchCalls <= 16) {
      return new Promise<Response>((resolve) => {
        setTimeout(() => resolve(response(chartResult())), 2_000);
      });
    }
    return Promise.resolve(response(chartResult()));
  };
  const startedAt = Date.now();
  const firstWave = Array.from({ length: 8 }, (_, index) => getQuote(`HOLD${index}`));
  await new Promise((resolve) => setTimeout(resolve, 50));
  const secondWave = Array.from({ length: 8 }, (_, index) => getQuote(`SW${index}`));
  await new Promise((resolve) => setTimeout(resolve, 100));
  const queued = getQuote('AAPL');
  const [, , quote] = await Promise.all([Promise.all(firstWave), Promise.all(secondWave), queued]);
  assert.equal(Number(quote.price), 250);
  assert.ok(aaplFetchAt - startedAt >= 3_500, `슬롯 대기 후 시작되어야 한다: ${aaplFetchAt - startedAt}ms`);
  assert.ok(Date.now() - startedAt < 8_000);
});
