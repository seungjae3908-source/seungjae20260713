import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import cryptoRouter from './crypto';

const FIXED_NOW = Date.UTC(2026, 11, 5, 0, 36, 0);
const STEP = 5 * 60_000;

type Row = [string, string, string, string, string, string, string];

function row(ts: number, close = '100'): Row {
  return [String(ts), '99', '101', '98', close, '10', '1000'];
}

/**
 * Public Bitget mix candles are returned oldest → newest (verified live
 * 2026-12-05, limit=200 monotonic ascending). The fixtures intentionally use
 * several orderings so the route contract cannot regress to array-position
 * assumptions.
 */
function bitgetPayload(symbol: string): { code: string; msg: string; requestTime: number; data: unknown } {
  const base = Array.from({ length: 5 }, (_, index) => row(FIXED_NOW - (4 - index) * STEP, String(100 + index)));
  const common = { code: '00000', msg: 'success', requestTime: FIXED_NOW };
  if (symbol === 'DESCUSDT') return { ...common, data: [...base].reverse() };
  if (symbol === 'DUPUSDT') return { ...common, data: [base[0], base[1], base[1], base[2], base[3], base[4]] };
  if (symbol === 'EMPTYUSDT') return { ...common, data: [] };
  if (symbol === 'BADTSUSDT') {
    return {
      ...common,
      data: [
        ['not-a-number', '99', '101', '98', '100', '10', '1000'] as unknown as Row,
        ...base,
      ],
    };
  }
  return { ...common, data: base };
}

async function withServer(run: (baseUrl: string) => Promise<void>) {
  const nativeFetch = globalThis.fetch;
  const externalCalls: string[] = [];
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const raw = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
    const url = new URL(raw);
    if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') {
      return nativeFetch(input, init);
    }
    if (url.hostname !== 'api.bitget.com') {
      externalCalls.push(url.hostname);
      throw new Error(`UNEXPECTED_NETWORK:${url.hostname}`);
    }
    const symbol = url.searchParams.get('symbol') ?? 'BTCUSDT';
    return new Response(JSON.stringify(bitgetPayload(symbol)), {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  }) as typeof fetch;

  const app = express();
  app.use('/api', cryptoRouter);
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    globalThis.fetch = nativeFetch;
  }
}

async function fetchCandles(baseUrl: string, symbol: string) {
  const response = await fetch(`${baseUrl}/api/crypto/futures/candles?symbol=${symbol}&granularity=5m&limit=50`);
  assert.equal(response.status, 200);
  const body = await response.json() as { ok?: boolean; candles?: Array<{ time: number | null }>; count?: number };
  assert.equal(body.ok, true);
  return body;
}

function assertAscendingAndLatest(times: number[]) {
  assert.ok(times.length > 0);
  for (let index = 1; index < times.length; index += 1) {
    assert.ok(times[index] >= times[index - 1], `캔들은 시간 오름차순이어야 한다 (index ${index})`);
  }
  assert.equal(Math.max(...times), times.at(-1), '마지막 캔들이 가장 큰 유효 타임스탬프여야 한다');
}

test('/api/crypto/futures/candles 는 오름차순 입력을 그대로 오름차순으로 반환한다', async () => {
  await withServer(async (baseUrl) => {
    const body = await fetchCandles(baseUrl, 'BTCUSDT');
    const times = (body.candles ?? []).map((candle) => candle.time) as number[];
    assert.equal(times.length, 5);
    assertAscendingAndLatest(times);
  });
});

test('/api/crypto/futures/candles 는 내림차순 공급자 응답도 오름차순으로 정렬한다', async () => {
  await withServer(async (baseUrl) => {
    const body = await fetchCandles(baseUrl, 'DESCUSDT');
    const times = (body.candles ?? []).map((candle) => candle.time) as number[];
    assert.equal(times.length, 5);
    assertAscendingAndLatest(times);
    // 가장 오래된 봉을 최신으로 표시하면 실패해야 한다.
    assert.notEqual(times.at(-1), Math.min(...times));
  });
});

test('/api/crypto/futures/candles 는 중복 타임스탬프가 있어도 비내림차순과 최신 봉 계약을 지킨다', async () => {
  await withServer(async (baseUrl) => {
    const body = await fetchCandles(baseUrl, 'DUPUSDT');
    const times = (body.candles ?? []).map((candle) => candle.time) as number[];
    assertAscendingAndLatest(times);
  });
});

test('/api/crypto/futures/candles 는 빈 배열을 성공으로 꾸미지 않고 빈 캔들로 정직하게 반환한다', async () => {
  await withServer(async (baseUrl) => {
    const body = await fetchCandles(baseUrl, 'EMPTYUSDT');
    assert.deepEqual(body.candles, []);
    assert.equal(body.count, 0);
  });
});

test('/api/crypto/futures/candles 는 유효하지 않은 타임스탬프 봉을 응답에 남기지 않는다', async () => {
  await withServer(async (baseUrl) => {
    const body = await fetchCandles(baseUrl, 'BADTSUSDT');
    const times = (body.candles ?? []).map((candle) => candle.time);
    assert.ok(times.every((time) => typeof time === 'number' && Number.isFinite(time)), 'time=null 캔들이 노출되면 안 된다');
    assertAscendingAndLatest(times as number[]);
  });
});
