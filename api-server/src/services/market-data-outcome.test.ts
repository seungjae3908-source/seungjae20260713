import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import {
  MARKET_DATA_FUTURE_TOLERANCE_MS,
  MARKET_DATA_OUTCOME_VERSION,
  providerFailureOutcome,
  summarizeMarketDataOutcome,
  timeframeIntervalMs,
} from '../services/market-data-outcome.service';

const NOW = Date.UTC(2026, 11, 7, 1, 30, 0);
const M15 = 15 * 60_000;

function candlesEndingAt(lastOpenMs: number, count: number, intervalMs = M15) {
  return Array.from({ length: count }, (_, index) => ({ time: lastOpenMs - (count - 1 - index) * intervalMs }));
}

test('프로바이더 실패: 0건이라고 주장하지 않고 count=null 로 남긴다', () => {
  const outcome = providerFailureOutcome({
    provider: 'upbit',
    code: 'UPBIT_CANDLES_UNAVAILABLE',
    message: '업비트 캔들 조회 실패',
    timeframe: '15m',
    requestedCount: 120,
    nowMs: NOW,
  });

  assert.equal(outcome.version, MARKET_DATA_OUTCOME_VERSION);
  assert.equal(outcome.state, 'PROVIDER_FAILED');
  assert.equal(outcome.providerResponded, false);
  assert.equal(outcome.count, null, '응답을 못 받았으면 0건이 아니라 미확인(null)이다');
  assert.equal(outcome.missingCandles, null);
  assert.equal(outcome.renderable, false);
  assert.equal(outcome.fresh, false);
  assert.equal(outcome.reason, 'PROVIDER_FAILURE:UPBIT_CANDLES_UNAVAILABLE');
  assert.equal(outcome.lastCandleAt, null);
});

test('실제 0건: 프로바이더가 응답했고 정말 0건이면 EMPTY 로 구분한다', () => {
  const outcome = summarizeMarketDataOutcome({
    provider: 'bitget',
    candles: [],
    requestedCount: 200,
    timeframe: '15m',
    nowMs: NOW,
  });

  assert.equal(outcome.state, 'EMPTY');
  assert.equal(outcome.providerResponded, true);
  assert.equal(outcome.count, 0, '확인된 0건은 0으로 기록한다');
  assert.equal(outcome.missingCandles, 200);
  assert.equal(outcome.renderable, false);
  assert.equal(outcome.reason, 'PROVIDER_RETURNED_ZERO_CANDLES');
  assert.match(outcome.warnings[0], /조회 실패와 구분/);
});

test('정상: 마지막 봉이 간격 안에 있으면 OK 이고 최신성·나이를 계산한다', () => {
  const lastOpen = NOW - M15;
  const outcome = summarizeMarketDataOutcome({
    provider: 'upbit',
    candles: candlesEndingAt(lastOpen, 120),
    requestedCount: 120,
    timeframe: '15m',
    nowMs: NOW,
  });

  assert.equal(outcome.state, 'OK');
  assert.equal(outcome.count, 120);
  assert.equal(outcome.missingCandles, 0);
  assert.equal(outcome.firstCandleAt, new Date(lastOpen - 119 * M15).toISOString());
  assert.equal(outcome.lastCandleAt, new Date(lastOpen).toISOString());
  assert.equal(outcome.ageMs, M15);
  assert.equal(outcome.fresh, true);
  assert.equal(outcome.renderable, true);
  assert.deepEqual(outcome.warnings, []);
});

test('스테일: 간격의 3배를 넘긴 마지막 봉은 STALE 로 표시하되 그릴 수는 있다', () => {
  const staleLastOpen = NOW - M15 * 5;
  const outcome = summarizeMarketDataOutcome({
    provider: 'upbit',
    candles: candlesEndingAt(staleLastOpen, 10),
    requestedCount: 10,
    timeframe: '15m',
    nowMs: NOW,
  });

  assert.equal(outcome.state, 'STALE');
  assert.equal(outcome.reason, 'LAST_CANDLE_OLDER_THAN_EXPECTED');
  assert.equal(outcome.fresh, false);
  assert.equal(outcome.renderable, true, '오래된 캔들이라도 차트에는 그릴 수 있다');
  assert.equal(outcome.count, 10);
  assert.match(outcome.warnings.at(-1) ?? '', /지연 표시/);

  // 일봉은 주말을 감안해 간격의 4배까지 허용한다: 2일 전 일봉은 스테일이 아니다.
  const daily = summarizeMarketDataOutcome({
    provider: 'yahoo',
    candles: candlesEndingAt(NOW - 2 * 86_400_000, 5, 86_400_000),
    timeframe: '1D',
    nowMs: NOW,
  });
  assert.equal(daily.state, 'OK');
  assert.equal(daily.staleAfterMs, 4 * 86_400_000);

  // 미래 시각은 최신 봉으로 인정하지 않는다.
  const future = summarizeMarketDataOutcome({
    provider: 'yahoo',
    candles: candlesEndingAt(NOW + MARKET_DATA_FUTURE_TOLERANCE_MS + M15, 3),
    timeframe: '15m',
    nowMs: NOW,
  });
  assert.equal(future.state, 'STALE');
  assert.equal(future.reason, 'LAST_CANDLE_IN_FUTURE');
  assert.equal(future.fresh, false);
});

test('부분: 요청보다 적게 받으면 실패가 아니라 PARTIAL 로 부족분을 남긴다', () => {
  const outcome = summarizeMarketDataOutcome({
    provider: 'yahoo',
    candles: candlesEndingAt(NOW - M15, 5),
    requestedCount: 200,
    timeframe: '15m',
    nowMs: NOW,
  });

  assert.equal(outcome.state, 'PARTIAL');
  assert.equal(outcome.count, 5);
  assert.equal(outcome.missingCandles, 195);
  assert.equal(outcome.fresh, true);
  assert.equal(outcome.renderable, true);
  assert.equal(outcome.reason, 'PARTIAL_HISTORY:5/200');
});

test('형식 오류: 페이로드가 배열이 아니거나 전 행의 시각이 불량이면 INVALID 로 0건과 구분한다', () => {
  const notArray = summarizeMarketDataOutcome({ provider: 'bitget', candles: null, nowMs: NOW });
  assert.equal(notArray.state, 'INVALID');
  assert.equal(notArray.providerResponded, true);
  assert.equal(notArray.count, null, '해석 실패는 0건이 아니다');
  assert.equal(notArray.reason, 'PAYLOAD_NOT_AN_ARRAY');

  const badRows = summarizeMarketDataOutcome({
    provider: 'bitget',
    candles: [{ time: 'nope' }, { time: null }, { time: undefined }],
    nowMs: NOW,
  });
  assert.equal(badRows.state, 'INVALID');
  assert.equal(badRows.count, null);
  assert.equal(badRows.droppedRows, 3);
  assert.equal(badRows.reason, 'ALL_ROWS_INVALID_TIMESTAMP');

  // 일부만 불량이면 남은 캔들로 판정하고 버린 행 수를 기록한다.
  const partlyBad = summarizeMarketDataOutcome({
    provider: 'bitget',
    candles: [...candlesEndingAt(NOW - M15, 4), { time: 'nope' }],
    requestedCount: 5,
    timeframe: '15m',
    nowMs: NOW,
  });
  assert.equal(partlyBad.state, 'PARTIAL', '요청 5건 중 쓸 수 있는 캔들이 4건이면 부분이다');
  assert.equal(partlyBad.count, 4);
  assert.equal(partlyBad.droppedRows, 1);
  assert.equal(partlyBad.missingCandles, 1);
  assert.match(partlyBad.warnings.join(' '), /1건을 제외/);
});

test('시간봉 간격: 분/시/일/주/월을 해석하고 알 수 없는 값은 null 로 둔다', () => {
  assert.equal(timeframeIntervalMs('15m'), 15 * 60_000);
  assert.equal(timeframeIntervalMs('1H'), 3_600_000);
  assert.equal(timeframeIntervalMs('4h'), 4 * 3_600_000);
  assert.equal(timeframeIntervalMs('1D'), 86_400_000);
  assert.equal(timeframeIntervalMs('1W'), 7 * 86_400_000);
  assert.equal(timeframeIntervalMs('1M'), 30 * 86_400_000);
  assert.equal(timeframeIntervalMs('ALL'), null);
  assert.equal(timeframeIntervalMs(''), null);
  assert.equal(timeframeIntervalMs(undefined), null);
});

/**
 * 라우트 계약: 실패(502)와 0건(200)이 응답에서도 구분되어야 한다.
 * 기존 필드(ok/candles/count/error)는 그대로 두고 dataState 만 추가한다.
 */
async function withServer(run: (baseUrl: string) => Promise<void>) {
  const nativeFetch = globalThis.fetch;
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const raw = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
    const url = new URL(raw);
    if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return nativeFetch(input, init);
    if (url.hostname !== 'api.bitget.com') throw new Error(`UNEXPECTED_NETWORK:${url.hostname}`);
    const symbol = url.searchParams.get('symbol') ?? 'BTCUSDT';
    if (symbol === 'FAILUSDT') {
      return new Response(JSON.stringify({ code: '40099', msg: 'provider down' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (symbol === 'EMPTYUSDT') {
      return new Response(JSON.stringify({ code: '00000', msg: 'success', requestTime: NOW, data: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    // 라우트는 실제 Date.now() 로 스테일을 판정하므로 픽스처도 실제 시계에 맞춘다.
    const liveNow = Date.now();
    const rows = Array.from({ length: 5 }, (_, index) => {
      const ts = liveNow - (4 - index) * 5 * 60_000;
      return [String(ts), '99', '101', '98', '100', '10', '1000'];
    });
    return new Response(JSON.stringify({ code: '00000', msg: 'success', requestTime: NOW, data: rows }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  const { default: cryptoRouter } = await import('../routes/crypto');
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

test('라우트: 빈 배열 응답은 200 + dataState EMPTY, 프로바이더 실패는 502 + dataState PROVIDER_FAILED', async () => {
  await withServer(async (baseUrl) => {
    const emptyResponse = await fetch(`${baseUrl}/api/crypto/futures/candles?symbol=EMPTYUSDT&granularity=5m&limit=50`);
    const emptyBody = (await emptyResponse.json()) as any;
    assert.equal(emptyResponse.status, 200);
    assert.deepEqual(emptyBody.candles, []);
    assert.equal(emptyBody.dataState.state, 'EMPTY');
    assert.equal(emptyBody.dataState.providerResponded, true);
    assert.equal(emptyBody.dataState.count, 0);

    const failedResponse = await fetch(`${baseUrl}/api/crypto/futures/candles?symbol=FAILUSDT&granularity=5m&limit=50`);
    const failedBody = (await failedResponse.json()) as any;
    assert.equal(failedResponse.status, 502);
    assert.equal(failedBody.error, 'BITGET_CANDLES_UNAVAILABLE');
    assert.equal(failedBody.dataState.state, 'PROVIDER_FAILED');
    assert.equal(failedBody.dataState.providerResponded, false);
    assert.equal(failedBody.dataState.count, null, '실패 응답에서 count=0 을 쓰면 0건과 구분되지 않는다');

    const okResponse = await fetch(`${baseUrl}/api/crypto/futures/candles?symbol=BTCUSDT&granularity=5m&limit=5`);
    const okBody = (await okResponse.json()) as any;
    assert.equal(okResponse.status, 200);
    assert.equal(okBody.dataState.state, 'OK');
    assert.equal(okBody.dataState.count, 5);
    assert.equal(okBody.dataState.renderable, true);
  });
});
