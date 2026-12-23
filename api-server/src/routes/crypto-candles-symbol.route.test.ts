import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import cryptoRouter from './crypto';

function upbitRows(): unknown[] {
  return [{
    market: 'KRW-BTC',
    candle_date_time_utc: '2026-12-14T05:00:00',
    candle_date_time_kst: '2026-12-14T14:00:00',
    opening_price: 100,
    high_price: 101,
    low_price: 99,
    trade_price: 100.5,
    candle_acc_trade_volume: 10,
    candle_acc_trade_price: 1000,
  }];
}

async function withServer(
  handler: (url: URL) => Response | Promise<Response>,
  run: (baseUrl: string) => Promise<void>,
) {
  const nativeFetch = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const raw = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
    const url = new URL(raw);
    if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return nativeFetch(input, init);
    return handler(url);
  }) as typeof fetch;

  const app = express();
  app.use(express.json());
  app.use('/api', cryptoRouter);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const { port } = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    globalThis.fetch = nativeFetch;
  }
}

test('업비트 캔들 라우트는 KRW-BTC 마켓 코드를 KRW-KRW-BTC로 이중 접두하지 않는다', async () => {
  const requested: URL[] = [];
  await withServer((url) => {
    requested.push(url);
    return new Response(JSON.stringify(url.hostname === 'api.upbit.com' ? upbitRows() : []), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/crypto/spot/candles?symbol=KRW-BTC&unit=60&count=5`);
    assert.equal(response.status, 200);
    const body = await response.json() as { ok: boolean; market: string; count: number };
    assert.equal(body.ok, true);
    assert.equal(body.market, 'KRW-BTC');
    assert.equal(body.count, 1);
  });
  assert.equal(requested.length, 1);
  assert.equal(requested[0].hostname, 'api.upbit.com');
  assert.equal(requested[0].searchParams.get('market'), 'KRW-BTC');
});

test('업비트 캔들 라우트는 429를 받으면 짧게 재시도해 차트를 살린다', async () => {
  let attempts = 0;
  await withServer((url) => {
    if (url.hostname !== 'api.upbit.com') return new Response('[]', { status: 200 });
    attempts += 1;
    if (attempts === 1) return new Response('rate limited', { status: 429 });
    return new Response(JSON.stringify(upbitRows()), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/crypto/spot/candles?symbol=BTC&unit=60&count=5`);
    assert.equal(response.status, 200);
    const body = await response.json() as { ok: boolean; count: number };
    assert.equal(body.ok, true);
    assert.equal(body.count, 1);
  });
  assert.equal(attempts, 2);
});

test('비트겟 캔들 라우트는 BTC-USDT 표기를 BTCUSDT로 정규화한다', async () => {
  const requested: URL[] = [];
  await withServer((url) => {
    requested.push(url);
    const rows = [[1797253200000, '99', '101', '98', '100', '10', '1000']];
    return new Response(JSON.stringify({ code: '00000', msg: 'success', data: rows }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/crypto/futures/candles?symbol=BTC-USDT&granularity=1H&limit=5`);
    assert.equal(response.status, 200);
    const body = await response.json() as { ok: boolean; symbol: string; count: number };
    assert.equal(body.ok, true);
    assert.equal(body.symbol, 'BTCUSDT');
    assert.equal(body.count, 1);
  });
  assert.equal(requested.length, 1);
  assert.equal(requested[0].searchParams.get('symbol'), 'BTCUSDT');
});
