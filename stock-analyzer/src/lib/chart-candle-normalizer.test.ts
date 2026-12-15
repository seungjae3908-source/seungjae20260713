import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeChartCandles,
  chartMarketTimeZone,
  parseChartCandleTime,
  latestCandleByTime,
  type ChartCandleTimeframe,
} from './chart-candle-normalizer.ts';
import {
  UnifiedChartDataError,
  buildUnifiedChartUrls,
  fetchUnifiedChartData,
  normalizeUnifiedSymbol,
} from './unified-chart-data.ts';

function candle(time: unknown, close: number, extra: Record<string, unknown> = {}) {
  return {
    time,
    open: close - 1,
    high: close + 2,
    low: close - 2,
    close,
    volume: 100,
    ...extra,
  };
}

async function waitForAbortAwareDelay(ms: number, signal?: AbortSignal) {
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timeout);
      signal?.removeEventListener('abort', onAbort);
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const timeout = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

test('timestamps are parsed without inventing a current-time fallback', () => {
  assert.equal(parseChartCandleTime(1_700_000_000), 1_700_000_000);
  assert.equal(parseChartCandleTime(1_700_000_000_000), 1_700_000_000);
  // Compact clock times are KST (Kiwoom); date-only values keep UTC midnight.
  assert.equal(parseChartCandleTime('20260102030405'), Date.UTC(2026, 0, 1, 18, 4, 5) / 1_000);
  assert.equal(parseChartCandleTime('20260102'), Date.UTC(2026, 0, 2) / 1_000);
  assert.equal(parseChartCandleTime('not-a-time'), null);
  assert.equal(parseChartCandleTime(''), null);
});

test('a Kiwoom KST compact bar and the same Yahoo UTC bar are one instant', () => {
  assert.equal(
    parseChartCandleTime('20261016150000'),
    parseChartCandleTime('2026-10-16T06:00:00Z'),
  );
  assert.equal(parseChartCandleTime('202610161500'), parseChartCandleTime('2026-10-16T06:00:00Z'));
  assert.equal(chartMarketTimeZone('KR'), 'Asia/Seoul');
  assert.equal(chartMarketTimeZone('US'), 'America/New_York');
  assert.equal(chartMarketTimeZone('UPBIT'), 'Asia/Seoul');
});

test('normalization sorts candles, drops invalid rows, and keeps the latest duplicate', () => {
  const result = normalizeChartCandles(
    [
      candle(1_700_000_300, 102),
      candle('missing', 999),
      candle(1_700_000_000, 100),
      candle(1_700_000_300, 103, { volume: 200 }),
      candle(1_700_000_600, 104, { high: 90 }),
    ],
    '5m',
    1_700_000_400,
  );
  assert.deepEqual(result.candles.map((item) => item.time), [1_700_000_000, 1_700_000_300]);
  assert.equal(result.candles[1].close, 103);
  assert.equal(result.candles[1].volume, 200);
  assert.equal(result.droppedRows, 2);
  assert.equal(result.duplicateRows, 1);
});

test('provider close state is authoritative', () => {
  const result = normalizeChartCandles(
    [candle(1_700_000_000, 100, { isClosed: false }), candle(1_700_000_300, 101, { isClosed: true })],
    '5m',
    1_700_100_000,
  );
  assert.equal(result.candles[0].isClosed, false);
  assert.equal(result.candles[0].closeStateSource, 'provider');
  assert.equal(result.candles[1].isClosed, true);
  assert.equal(result.candles[1].closeStateSource, 'provider');
});

test('a following candle closes the previous candle without closing the active candle early', () => {
  const result = normalizeChartCandles(
    [candle(1_700_000_000, 100), candle(1_700_000_300, 101)],
    '5m',
    1_700_000_450,
  );
  assert.equal(result.candles[0].isClosed, true);
  assert.equal(result.candles[0].closeStateSource, 'sequence');
  assert.equal(result.candles[1].isClosed, false);
  assert.equal(result.candles[1].closeStateSource, 'unknown');
});

test('the clock closes only a candle whose interval and grace have elapsed', () => {
  const open = normalizeChartCandles([candle(1_700_000_000, 100)], '5m', 1_700_000_304);
  const closed = normalizeChartCandles([candle(1_700_000_000, 100)], '5m', 1_700_000_305);
  assert.equal(open.candles[0].isClosed, false);
  assert.equal(closed.candles[0].isClosed, true);
  assert.equal(closed.candles[0].closeStateSource, 'clock');
});

test('time discontinuities are reported without synthesizing missing bars', () => {
  const result = normalizeChartCandles(
    [candle(1_700_000_000, 100), candle(1_700_000_900, 103)],
    '5m',
    1_700_001_500,
  );
  assert.equal(result.candles.length, 2);
  assert.equal(result.discontinuities.length, 1);
  assert.equal(result.discontinuities[0].estimatedMissingBars, 2);
  assert.match(result.warnings.join(' '), /시간 불연속 구간/);
});

test('all supported timeframes normalize without changing their source timestamps', () => {
  const timeframes: ChartCandleTimeframe[] = ['1m', '3m', '5m', '15m', '30m', '1H', '4H', '1D', '5D', '20D'];
  for (const timeframe of timeframes) {
    const result = normalizeChartCandles([candle(1_700_000_000, 100, { final: true })], timeframe, 1_700_000_001);
    assert.equal(result.candles[0].time, 1_700_000_000);
    assert.equal(result.candles[0].isClosed, true);
  }
});

test('multi-market request builder maps every required market and timeframe', () => {
  assert.deepEqual(
    buildUnifiedChartUrls({ market: 'KR', symbol: '005930', timeframe: '1m' }),
    ['/api/stocks/005930/candles?tf=1m', '/api/stocks/005930/chart?tf=1m'],
  );
  assert.deepEqual(
    buildUnifiedChartUrls({ market: 'US', symbol: 'aapl', timeframe: '4H' }),
    ['/api/stocks/AAPL/candles?tf=4H', '/api/stocks/AAPL/chart?tf=4H'],
  );
  assert.deepEqual(
    buildUnifiedChartUrls({ market: 'UPBIT', symbol: 'KRW-BTC', timeframe: '1H' }),
    ['/api/crypto/spot/candles?symbol=BTC&count=1500&unit=60'],
  );
  assert.deepEqual(
    buildUnifiedChartUrls({ market: 'UPBIT', symbol: 'BTC', timeframe: '1D' }),
    ['/api/crypto/spot/candles?symbol=BTC&count=1500&tf=1D'],
  );
  assert.deepEqual(
    buildUnifiedChartUrls({ market: 'BITGET', symbol: 'btc-usdt', timeframe: '15m' }),
    ['/api/crypto/futures/candles?symbol=BTCUSDT&granularity=15m&limit=1500'],
  );
});

test('symbols are normalized without silently replacing an invalid market symbol', () => {
  assert.equal(normalizeUnifiedSymbol('KR', ' 005930 '), '005930');
  assert.equal(normalizeUnifiedSymbol('US', 'brk.b'), 'BRK.B');
  assert.equal(normalizeUnifiedSymbol('UPBIT', 'KRW-BTC'), 'BTC');
  assert.equal(normalizeUnifiedSymbol('BITGET', 'btc/usdt'), 'BTCUSDT');
  // 비트겟 선물은 USDT 쌍이어야 차트가 빈다(BTC → BTCUSDT).
  assert.equal(normalizeUnifiedSymbol('BITGET', 'btc'), 'BTCUSDT');
  assert.equal(normalizeUnifiedSymbol('KR', 'INVALID'), '');
});

test('stock chart falls back only after a missing primary route and keeps strict normalization', async () => {
  const calls: string[] = [];
  const result = await fetchUnifiedChartData({
    market: 'KR',
    symbol: '005930',
    timeframe: '5m',
    fetcher: async (input) => {
      calls.push(String(input));
      if (calls.length === 1) {
        return new Response(JSON.stringify({ error: 'NOT_FOUND' }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({
        provider: 'test',
        fetchedAt: '2026-08-04T00:00:00.000Z',
        candles: [
          candle(1_700_000_000, 100),
          candle('invalid-time', 999),
          candle(1_700_000_300, 101),
        ],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });
  assert.equal(calls.length, 2);
  assert.equal(result.normalization.candles.length, 2);
  assert.equal(result.normalization.droppedRows, 1);
  assert.equal(result.provider, 'test');
});

test('stock chart uses the alternate endpoint after repeated HTTP 200 payloads remain insufficient', async () => {
  const calls: string[] = [];
  const result = await fetchUnifiedChartData({
    market: 'KR',
    symbol: '005930',
    timeframe: '1m',
    fetcher: async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('/candles?')) {
        return new Response(JSON.stringify({
          provider: 'primary-insufficient',
          candles: [],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        provider: 'alternate-real',
        fetchedAt: '2026-09-21T06:30:00.000Z',
        candles: [
          candle(1_700_000_000, 100),
          candle(1_700_000_060, 101),
        ],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });

  assert.deepEqual(calls, [
    '/api/stocks/005930/candles?tf=1m',
    '/api/stocks/005930/candles?tf=1m',
    '/api/stocks/005930/chart?tf=1m',
  ]);
  assert.equal(result.sourceUrl, '/api/stocks/005930/chart?tf=1m');
  assert.equal(result.provider, 'alternate-real');
  assert.equal(result.normalization.candles.length, 2);
});

test('KR primary candle request survives the authenticated cold-start tail beyond the former 2.5s cutoff', async () => {
  const calls: string[] = [];
  const result = await fetchUnifiedChartData({
    market: 'KR',
    symbol: '005930',
    timeframe: '5m',
    fetcher: async (input, init) => {
      calls.push(String(input));
      if (calls.length > 1) throw new Error(`hedged fallback not selected: ${String(input)}`);
      await waitForAbortAwareDelay(2_700, init?.signal);
      return new Response(JSON.stringify({
        provider: 'test-primary',
        fetchedAt: '2026-09-04T00:00:00.000Z',
        candles: [
          candle(1_700_000_000, 100),
          candle(1_700_000_300, 101),
        ],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });
  assert.deepEqual(calls, [
    '/api/stocks/005930/candles?tf=5m',
    '/api/stocks/005930/chart?tf=5m',
  ]);
  assert.equal(result.sourceUrl, '/api/stocks/005930/candles?tf=5m');
  assert.equal(result.provider, 'test-primary');
  assert.equal(result.normalization.candles.length, 2);
});

test('US primary candle request survives the bounded cold-start tail beyond the former 2.5s cutoff', async () => {
  const calls: string[] = [];
  const result = await fetchUnifiedChartData({
    market: 'US',
    symbol: 'AAPL',
    timeframe: '1D',
    fetcher: async (input, init) => {
      calls.push(String(input));
      if (calls.length > 1) throw new Error(`hedged fallback not selected: ${String(input)}`);
      await waitForAbortAwareDelay(3_000, init?.signal);
      return new Response(JSON.stringify({
        provider: 'test-primary',
        fetchedAt: '2026-09-07T00:00:00.000Z',
        candles: [
          candle(1_700_000_000, 100),
          candle(1_700_086_400, 101),
        ],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });
  assert.deepEqual(calls, [
    '/api/stocks/AAPL/candles?tf=1D',
    '/api/stocks/AAPL/chart?tf=1D',
  ]);
  assert.equal(result.sourceUrl, '/api/stocks/AAPL/candles?tf=1D');
  assert.equal(result.provider, 'test-primary');
  assert.equal(result.normalization.candles.length, 2);
});

test('HTTP 429 is classified as retryable rate limiting without using the fallback route', async () => {
  let calls = 0;
  await assert.rejects(
    fetchUnifiedChartData({
      market: 'US',
      symbol: 'AAPL',
      timeframe: '1m',
      fetcher: async () => {
        calls += 1;
        return new Response(JSON.stringify({ message: 'RATE_LIMITED' }), {
          status: 429,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    }),
    (error: unknown) => {
      assert.ok(error instanceof UnifiedChartDataError);
      assert.equal(error.kind, 'rate-limited');
      assert.equal(error.status, 429);
      assert.equal(error.retryable, true);
      return true;
    },
  );
  assert.equal(calls, 1);
});

test('malformed successful payload is rejected and an empty candle list stays explicit', async () => {
  await assert.rejects(
    fetchUnifiedChartData({
      market: 'UPBIT',
      symbol: 'BTC',
      timeframe: '15m',
      fetcher: async () => new Response('not-json', { status: 200 }),
    }),
    (error: unknown) => error instanceof UnifiedChartDataError && error.kind === 'malformed-response',
  );

  const empty = await fetchUnifiedChartData({
    market: 'BITGET',
    symbol: 'EMPTYUSDT',
    timeframe: '15m',
    fetcher: async () => new Response(JSON.stringify({ provider: 'test', candles: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }),
  });
  assert.equal(empty.normalization.candles.length, 0);
});

test('a transient successful-but-empty candle payload is retried before becoming terminal', async () => {
  let calls = 0;
  const recovered = await fetchUnifiedChartData({
    market: 'UPBIT',
    symbol: 'BTC',
    timeframe: '1m',
    fetcher: async () => {
      calls += 1;
      return new Response(JSON.stringify({
        provider: 'upbit-test',
        candles: calls === 1
          ? []
          : [candle(1_700_000_000, 100), candle(1_700_000_060, 101)],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });
  assert.equal(calls, 2);
  assert.equal(recovered.normalization.candles.length, 2);
});


test('latestCandleByTime 은 공급자 정렬 순서와 무관하게 가장 최신 봉을 고른다', () => {
  // Bitget 공개 응답은 과거→최신(실측 2026-12-05), Upbit 은 최신→과거.
  const ascending = [
    { time: '2026-12-05T00:25:00Z', close: 1 },
    { time: '2026-12-05T00:30:00Z', close: 2 },
    { time: '2026-12-05T00:35:00Z', close: 3 },
  ];
  const descending = [...ascending].reverse();
  const epochMs = [
    { time: 1_796_430_300_000, close: 1 },
    { time: 1_796_430_600_000, close: 2 },
  ];
  assert.equal(latestCandleByTime(ascending)?.close, 3);
  assert.equal(latestCandleByTime(descending)?.close, 3, '뒤집힌 응답에서도 최신 봉을 골라야 한다');
  assert.equal(latestCandleByTime(epochMs)?.close, 2);
  assert.equal(latestCandleByTime([]), undefined);
  assert.equal(latestCandleByTime(undefined), undefined);
});

// 이 계약 테스트는 두 곳에서 실행된다: (1) stock-analyzer 단독(node --test, cwd=stock-analyzer),
// (2) api-server 통합 러너(cwd=저장소 루트, 파일은 /tmp 로 번들됨). 후자에서는 import.meta.url
// 기준 상대경로가 저장소 파일을 가리키지 못하므로 cwd 기준 경로를 먼저 시도한다.
async function readRepoFile(repositoryRelativePath: string, testFileRelativePath: string): Promise<string> {
  const { readFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  try {
    return await readFile(join(process.cwd(), repositoryRelativePath), 'utf8');
  } catch {
    return await readFile(new URL(testFileRelativePath, import.meta.url), 'utf8');
  }
}

test('계약: 선물 캔들 라우트는 reverse 가 아니라 시간 오름차순 정렬을 보장한다', async () => {
  const route = await readRepoFile('api-server/src/routes/crypto.ts', '../../../api-server/src/routes/crypto.ts');
  // 정렬은 라우트가 호출하는 선물 캔들 로더에서 수행한다(같은 파일).
  // 라우트 본문과 로더 블록을 합쳐 검사해 구현 분리로 계약 검사가 헐거워지지 않게 한다.
  const loaderStart = route.indexOf('export async function loadBitgetFuturesCandlePayload');
  const routeStart = route.indexOf("router.get('/crypto/futures/candles'", loaderStart);
  const routeEnd = route.indexOf("router.get('/crypto/spot/accounts'", routeStart);
  assert.ok(loaderStart > 0 && routeStart > loaderStart && routeEnd > routeStart);
  const loaderBlock = route.slice(loaderStart, routeStart);
  const routeBlock = route.slice(routeStart, routeEnd);
  assert.equal(/\.reverse\(\)/u.test(loaderBlock + routeBlock), false, '공급자 정렬 가정으로 reverse 하면 안 된다');
  assert.match(loaderBlock, /\.sort\(\(left/u, '시간 오름차순 정렬이 필요하다');

  const page = await readRepoFile('stock-analyzer/src/pages/stock-info.tsx', '../pages/stock-info.tsx');
  assert.match(page, /latestCandleByTime\(candles\)/u);
  assert.equal(/candles\?\.at\(-1\)/u.test(page), false, '배열 마지막을 최신으로 가정하면 안 된다');
});

test('KR daily bar closes at 15:30 KST instead of waiting 24 hours from its timestamp', () => {
  const rows = [
    candle('20261211', 100),
    candle('20261214', 104),
  ];
  const beforeClose = normalizeChartCandles(rows, '1D', Date.UTC(2026, 11, 14, 6, 29, 50) / 1_000, { market: 'KR' });
  assert.equal(beforeClose.candles[1].isClosed, false);
  const afterClose = normalizeChartCandles(rows, '1D', Date.UTC(2026, 11, 14, 6, 30, 5) / 1_000, { market: 'KR' });
  assert.equal(afterClose.candles[1].isClosed, true);
  assert.equal(afterClose.candles[1].closeStateSource, 'clock');
  // 20:56 KST on the same session day must already include today's bar.
  const evening = normalizeChartCandles(rows, '1D', Date.UTC(2026, 11, 14, 11, 56, 0) / 1_000, { market: 'KR' });
  assert.equal(evening.candles[1].isClosed, true);
});

test('US daily bar closes at 16:00 ET (DST-aware) instead of 24h after the session open', () => {
  const winter = [candle('2026-12-11T14:30:00.000Z', 104)];
  assert.equal(
    normalizeChartCandles(winter, '1D', Date.UTC(2026, 11, 12, 1, 0, 0) / 1_000, { market: 'US' }).candles[0].isClosed,
    true,
  );
  assert.equal(
    normalizeChartCandles(winter, '1D', Date.UTC(2026, 11, 11, 20, 59, 0) / 1_000, { market: 'US' }).candles[0].isClosed,
    false,
  );
  const summer = [candle('2026-07-10T13:30:00.000Z', 104)];
  assert.equal(
    normalizeChartCandles(summer, '1D', Date.UTC(2026, 6, 10, 20, 0, 10) / 1_000, { market: 'US' }).candles[0].isClosed,
    true,
  );
});

test('24/7 crypto daily bars keep the plain interval close', () => {
  const rows = [candle('2026-12-13T15:00:00.000Z', 100)];
  assert.equal(
    normalizeChartCandles(rows, '1D', Date.UTC(2026, 11, 14, 14, 59, 0) / 1_000, { market: 'UPBIT' }).candles[0].isClosed,
    false,
  );
  assert.equal(
    normalizeChartCandles(rows, '1D', Date.UTC(2026, 11, 14, 15, 0, 5) / 1_000, { market: 'UPBIT' }).candles[0].isClosed,
    true,
  );
});
