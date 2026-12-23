import test from 'node:test';
import assert from 'node:assert/strict';
import type { CatalogEntry } from '../data/catalog';
import { CATALOG } from '../data/catalog';
import { clearUsUniverseCacheForTests, getUsUniverse } from '../providers/us-universe';
import {
  SCANNER_PROVIDER_ROSTER_MINIMUM,
  ScannerUniverseService,
  classifyScannerUniverseSource,
  clearScannerUniverseCacheForTests,
  markScannerUniverseFallbackUnknown,
  type ScannerUniverseEntry,
} from './scanner-universe.service';
import { BoundedWorkTimeoutError } from '../lib/bounded-work-pool';
import type { SignalContext } from '../sample/accumulation';
import type { Candle, Quote } from '../sample/types';
import { MarketDataService } from './market-data.service';
import { ScannerProviderHealthTracker } from './scanner-provider-health.service';
import {
  ScanProviderUnavailableError,
  ScanRequestAbortedError,
  createBoundedScannerService,
  normalizeScannerSelection,
  type BoundedScannerDependencies,
} from './bounded-scanner.service';

const item = (index: number): CatalogEntry => ({
  ticker: `T${String(index).padStart(3, '0')}`,
  name: `Test ${index}`,
  market: 'KR',
  currency: 'KRW',
});

const candleRows = (): Candle[] => Array.from({ length: 80 }, (_, index) => {
  const close = 100 + index * 0.4;
  return {
    time: Date.now() - (80 - index) * 86_400_000,
    open: close - 0.2,
    high: close + 1,
    low: close - 1,
    close,
    volume: 10_000 + index * 100,
  };
});

const quoteRow = (): Quote => ({
  price: 132,
  changeAmount: 1,
  changePercent: 0.8,
  volume: 20_000,
  marketCap: 10_000_000_000,
  week52High: 140,
  week52Low: 80,
});

const signalContext = (per = 5): SignalContext => ({
  financialSource: 'live',
  financials: { per, pbr: 0.8, roe: 12 },
  negativeEvents: [],
  positiveEvents: [],
  riskDataAvailable: true,
  newsScore: 0,
  newsPositive: 0,
  newsNegative: 0,
  currency: 'KRW',
});

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
// 벽시계 타이머 없이 "작업이 즉시 끝난다"를 표현한다(동시성 순서만 검증).
const yieldMicrotasks = async (turns = 3): Promise<void> => {
  for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
};

function deps(
  catalog: CatalogEntry[],
  overrides: Partial<BoundedScannerDependencies> = {},
): BoundedScannerDependencies {
  return {
    catalog,
    getCandles: async () => candleRows(),
    getQuote: async () => quoteRow(),
    getContext: async () => signalContext(),
    now: Date.now,
    ...overrides,
  };
}

test('normal scan completes with bounded concurrency and separated diagnostics', async () => {
  // 스캔 예산은 주입 가능한 시계로 계산된다. 고정 시계를 주입해 CPU 부하가
  // deadline 판정을 흔들지 않게 하고, 동시성·진단 분리 계약은 그대로 검증한다.
  const service = createBoundedScannerService(deps([item(1), item(2), item(3)], { now: () => 1_000 }));
  const result = await service.scan('KR', ['PER 낮음'], {}, {
    deadlineMs: 500,
    itemTimeoutMs: 200,
    concurrency: 2,
  });
  assert.equal(result.partial, false);
  assert.equal(result.completedCount, 3);
  assert.equal(result.providerAcceptedCount, 3);
  assert.equal(result.dataSuccessCount, 3);
  assert.equal(result.insufficientDataCount, 0);
  assert.equal(result.filteredByStrategyCount, 0);
  assert.equal(result.staleCount, 0);
  assert.equal(result.providerErrorCount, 0);
  assert.equal(result.workerErrorCount, 0);
  assert.equal(result.contextUnavailableCount, 0);
  assert.equal(result.cards.length, 3);
  assert.ok(result.maxConcurrency <= 2);
});

test('US default 4H swing reaches the provider instead of rejecting the UI timeframe', async () => {
  const timeframes: string[] = [];
  const service = createBoundedScannerService(deps([{ ...item(1), market: 'US', currency: 'USD' }], {
    getCandles: async (_item, timeframe) => {
      timeframes.push(timeframe);
      return candleRows();
    },
  }));
  const result = await service.scan('US', [], { timeframe: '4H' }, {
    deadlineMs: 500, itemTimeoutMs: 200, concurrency: 1,
  });
  assert.ok(timeframes.includes('4H'));
  assert.equal(result.completedCount, 1);
  assert.equal(result.providerErrorCount, 0);
});

test('healthy optional context queues behind the cap instead of becoming a false partial', async () => {
  let active = 0;
  let maximum = 0;
  let calls = 0;
  const catalog = Array.from({ length: 6 }, (_, index) => item(index + 1));
  const waiting: Array<() => void> = [];
  // setTimeout 대신 대기자 2명이 모이면 한 턴 뒤 함께 해제한다. 상한이 2를 넘으면
  // 해제 전에 추가 호출이 진입해 maximum이 2를 초과하므로 위반을 그대로 잡는다.
  const releasePair = () => { for (const release of waiting.splice(0, 2)) release(); };
  const service = createBoundedScannerService(deps(catalog, {
    now: () => 1_000,
    getContext: async () => {
      calls += 1;
      active += 1;
      maximum = Math.max(maximum, active);
      try {
        await new Promise<void>((resolve) => {
          waiting.push(resolve);
          // 매크로태스크(setImmediate)를 쓰면 호스트가 바쁠 때 150ms 컨텍스트
          // 데드라인 타이머가 먼저 발화해 거짓 partial이 된다. 대기자 2명이
          // 모이는 즉시 같은 마이크로태스크 구간에서 해제한다.
          if (waiting.length === 2) releasePair();
        });
        return signalContext();
      } finally {
        active -= 1;
      }
    },
  }));

  const result = await service.scan('KR', ['PER 낮음'], {}, {
    deadlineMs: 500,
    itemTimeoutMs: 200,
    concurrency: 6,
  });

  assert.equal(calls, 6);
  assert.ok(maximum <= 2, `optional context real concurrency exceeded 2: ${maximum}`);
  assert.equal(result.contextUnavailableCount, 0);
  assert.equal(result.partial, false);
  assert.equal(result.completedCount, 6);
  assert.equal(result.cards.length, 6);
});

test('zero matches is complete filtered data instead of a provider or insufficient-data failure', async () => {
  const service = createBoundedScannerService(deps(
    [item(1), item(2)],
    { now: () => 1_000, getContext: async () => signalContext(30) },
  ));
  const result = await service.scan('KR', ['PER 낮음'], {}, {
    deadlineMs: 500,
    itemTimeoutMs: 200,
    concurrency: 2,
  });
  assert.equal(result.partial, false);
  assert.equal(result.dataState, 'complete');
  assert.equal(result.providerAcceptedCount, 2);
  assert.equal(result.dataSuccessCount, 2);
  assert.equal(result.insufficientDataCount, 0);
  assert.equal(result.filteredByStrategyCount, 2);
  assert.equal(result.providerErrorCount, 0);
  assert.deepEqual(result.cards, []);
});

test('insufficient candles remain distinct from a normal empty strategy result', async () => {
  const service = createBoundedScannerService(deps([item(1), item(2)], {
    getCandles: async () => candleRows().slice(-10),
  }));
  const result = await service.scan('KR', ['PER 낮음'], {}, {
    deadlineMs: 500,
    itemTimeoutMs: 200,
    concurrency: 2,
  });
  assert.equal(result.partial, false);
  assert.equal(result.completedCount, 2);
  assert.equal(result.providerAcceptedCount, 2);
  assert.equal(result.dataSuccessCount, 0);
  assert.equal(result.insufficientDataCount, 2);
  assert.equal(result.filteredByStrategyCount, 0);
  assert.equal(result.providerErrorCount, 0);
  assert.deepEqual(result.cards, []);
  assert.match(result.message, /분석 데이터가 부족/);
});

test('stale but usable data is counted separately without becoming provider failure', async () => {
  const service = createBoundedScannerService(deps([item(1), item(2)], {
    getCandles: async () => candleRows().map((candle) => ({ ...candle, time: Number(candle.time) - 10 * 86_400_000 })),
  }));
  const result = await service.scan('KR', ['PER 낮음'], {}, {
    deadlineMs: 500,
    itemTimeoutMs: 200,
    concurrency: 2,
  });
  assert.equal(result.providerAcceptedCount, 2);
  assert.equal(result.dataSuccessCount, 2);
  assert.equal(result.staleCount, 2);
  assert.equal(result.providerErrorCount, 0);
  assert.equal(result.cards.length, 2);
  assert.ok(result.cards.every((card) => card.dataState === 'stale'));
});

test('some item timeouts return explicit partial data', async () => {
  const service = createBoundedScannerService(deps([item(1), item(2), item(3)], {
    now: () => 1_000,
    getCandles: async (ticker) => {
      if (ticker === 'T001') return candleRows();
      await wait(120);
      return candleRows();
    },
  }));
  const result = await service.scan('KR', ['PER 낮음'], {}, {
    deadlineMs: 150,
    itemTimeoutMs: 35,
    concurrency: 2,
  });
  assert.equal(result.partial, true);
  assert.equal(result.timedOut, true);
  assert.equal(result.completedCount, 1);
  assert.equal(result.providerAcceptedCount, 1);
  assert.equal(result.dataSuccessCount, 1);
  assert.equal(result.providerErrorCount, 0);
  assert.equal(result.workerErrorCount, 0);
  assert.equal(result.timeoutCount, 2);
  assert.equal(result.cards.length, 1);
});

test('per-item timeout signal reaches mandatory provider dependencies without becoming a provider rejection', async () => {
  let candleSignal: AbortSignal | undefined;
  let quoteSignal: AbortSignal | undefined;
  const waitForAbort = (signal?: AbortSignal) => new Promise<never>((_resolve, reject) => {
    assert.ok(signal, 'mandatory provider dependency must receive the per-item signal');
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  const service = createBoundedScannerService(deps([item(1)], {
    getCandles: async (_ticker, _timeframe, signal) => {
      candleSignal = signal;
      return waitForAbort(signal);
    },
    getQuote: async (ticker, signal) => {
      if (ticker === '^KS11') return quoteRow();
      quoteSignal = signal;
      return waitForAbort(signal);
    },
  }));

  await assert.rejects(
    service.scan('KR', ['PER 낮음'], {}, {
      deadlineMs: 120,
      itemTimeoutMs: 30,
      concurrency: 1,
    }),
    (error: unknown) => {
      assert.ok(error instanceof ScanProviderUnavailableError);
      assert.match(error.message, /providerErrors=0/u);
      assert.match(error.message, /workerErrors=0/u);
      assert.match(error.message, /timeouts=1/u);
      return true;
    },
  );
  assert.equal(candleSignal?.aborted, true);
  assert.equal(quoteSignal?.aborted, true);
});

test('actual mandatory provider rejection is counted as provider error', async () => {
  const service = createBoundedScannerService(deps([item(1), item(2)], {
    getCandles: async (ticker) => {
      if (ticker === 'T002') throw new Error('provider unavailable');
      return candleRows();
    },
  }));

  const result = await service.scan('KR', ['PER 낮음'], {}, {
    deadlineMs: 500,
    itemTimeoutMs: 200,
    concurrency: 2,
  });
  assert.equal(result.completedCount, 1);
  assert.equal(result.providerErrorCount, 1);
  assert.equal(result.failures?.length, 1);
  assert.equal(result.failures?.[0].reason, 'provider_error');
  assert.equal(result.failures?.[0].symbol, item(2).ticker);
  assert.equal(result.workerErrorCount, 0);
  assert.equal(result.timeoutCount, 0);
  assert.equal(result.partial, true);
});

test('공급자 무데이터 종목(NO_CLOSE)은 provider_error 가 아니라 데이터 부족으로 처리한다(페이지 고착 방지)', async () => {
  const service = createBoundedScannerService(deps([item(1), item(2)], {
    getCandles: async (ticker) => (ticker === 'T002' ? [] : candleRows()),
    getQuote: async (ticker) => {
      if (ticker === 'T002') throw new Error('YAHOO_PROVIDER_MARKER_20260711_NO_CLOSE:T002.KQ');
      return quoteRow();
    },
  }));

  const result = await service.scan('KR', ['PER 낮음'], {}, {
    deadlineMs: 500,
    itemTimeoutMs: 200,
    concurrency: 2,
  });
  assert.equal(result.completedCount, 2);
  assert.equal(result.providerErrorCount, 0);
  assert.equal(result.failures?.length ?? 0, 0);
  assert.equal(result.partial, false);
  assert.ok(result.insufficientDataCount >= 1);
});

test('internal scanner worker rejection is not mislabeled as provider failure', async () => {
  const service = createBoundedScannerService(deps([item(1)], {
    getCandles: async () => null as unknown as Candle[],
  }));

  await assert.rejects(
    service.scan('KR', ['PER 낮음'], {}, {
      deadlineMs: 500,
      itemTimeoutMs: 200,
      concurrency: 1,
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error instanceof ScanProviderUnavailableError, false);
      assert.match(error.message, /^SCAN_WORKER_ERROR:/u);
      assert.match(error.message, /providerErrors=0/u);
      assert.match(error.message, /workerErrors=1/u);
      return true;
    },
  );
});

test('complete provider failure remains strict', async () => {
  const service = createBoundedScannerService(deps([item(1), item(2)], {
    getCandles: async () => {
      throw new Error('provider unavailable');
    },
  }));
  await assert.rejects(
    service.scan('KR', ['PER 낮음'], {}, {
      deadlineMs: 300,
      itemTimeoutMs: 100,
      concurrency: 2,
    }),
    ScanProviderUnavailableError,
  );
});

test('optional context failure is partial evidence instead of a mandatory provider failure', async () => {
  const service = createBoundedScannerService(deps([item(1), item(2), item(3)], {
    getContext: async () => {
      throw new Error('optional context unavailable');
    },
  }));
  const result = await service.scan('KR', ['AI 점수 상위'], {}, {
    deadlineMs: 500,
    itemTimeoutMs: 200,
    concurrency: 3,
  });
  assert.equal(result.completedCount, 3);
  assert.equal(result.providerAcceptedCount, 3);
  assert.equal(result.providerErrorCount, 0);
  assert.equal(result.timeoutCount, 0);
  assert.equal(result.contextUnavailableCount, 3);
  assert.equal(result.partial, true);
  assert.equal(result.dataState, 'partial');
});

test('non-cooperative optional context is capped without retiring mandatory scanner lanes', async () => {
  const releases: Array<() => void> = [];
  let active = 0;
  let maximum = 0;
  let started = 0;
  const catalog = Array.from({ length: 6 }, (_, index) => item(index + 1));
  const service = createBoundedScannerService(deps(catalog, {
    now: () => 1_000,
    getContext: async () => {
      started += 1;
      active += 1;
      maximum = Math.max(maximum, active);
      await new Promise<void>((resolve) => releases.push(resolve));
      active -= 1;
      return signalContext();
    },
  }));

  // optional context 데드라인은 항목 예산의 3/4로 유도된다. 예산이 80ms면
  // 격리 창이 20ms뿐이라 CPU 기아에서 필수 레인이 항목 타임아웃으로 죽는다.
  // 예산을 키워(optional 3s / 항목 4s) 선택 컨텍스트 격리 계약만 남긴다.
  const result = await service.scan('KR', ['AI 점수 상위'], {}, {
    deadlineMs: 6_000,
    itemTimeoutMs: 4_000,
    concurrency: 6,
  });

  assert.equal(result.completedCount, 6);
  assert.equal(result.providerAcceptedCount, 6);
  assert.equal(result.providerErrorCount, 0);
  assert.equal(result.timeoutCount, 0);
  assert.equal(result.contextUnavailableCount, 6);
  assert.equal(result.partial, true);
  assert.ok(maximum <= 2, `optional context real concurrency exceeded 2: ${maximum}`);
  assert.ok(started <= 2, `timed-out optional context spawned replacement work: ${started}`);

  for (const release of releases) release();
  await wait(0);
  assert.equal(active, 0);
});

test('deadline prevents the full catalog from starting', async () => {
  const started: string[] = [];
  let active = 0;
  let maximum = 0;
  // 예산 소진을 주입 시계로 결정론적으로 만든다. 벽시계 90ms에 의존하면
  // CPU 기아에서 첫 항목이 늦게 시작해 deadline-유발 타임아웃으로 provider 오류가 된다.
  let fakeNow = 1_000;
  const catalog = Array.from({ length: 40 }, (_, index) => item(index));
  const service = createBoundedScannerService(deps(catalog, {
    now: () => fakeNow,
    getCandles: async (ticker) => {
      started.push(ticker);
      active += 1;
      maximum = Math.max(maximum, active);
      fakeNow += 30; // 종목 1건 처리에 30ms가 걸린 것으로 계산한다(실제 작업은 즉시 완료).
      try {
        await yieldMicrotasks();
        return candleRows();
      } finally {
        active -= 1;
      }
    },
  }));
  const result = await service.scan('KR', ['PER 낮음'], {}, {
    deadlineMs: 90,
    itemTimeoutMs: 45,
    concurrency: 3,
  });
  assert.equal(result.partial, true);
  assert.ok(result.scanned < catalog.length);
  assert.equal(started.length, result.scanned);
  assert.ok(maximum <= 3);
});

test('matched cards reuse one candles and context lookup per symbol', async () => {
  const candleCalls = new Map<string, number>();
  const contextCalls = new Map<string, number>();
  const catalog = [item(1), item(2), item(3)];
  const service = createBoundedScannerService(deps(catalog, {
    now: () => 1_000,
    getCandles: async (ticker) => {
      candleCalls.set(ticker, (candleCalls.get(ticker) ?? 0) + 1);
      return candleRows();
    },
    getContext: async (entry) => {
      contextCalls.set(entry.ticker, (contextCalls.get(entry.ticker) ?? 0) + 1);
      return signalContext();
    },
  }));
  const result = await service.scan('KR', ['PER 낮음'], {}, {
    // 즉시 끝나는 작업을 200ms 항목 예산에 묶으면 기아 상태에서 타임아웃으로 뒤바뀐다.
    deadlineMs: 30_000,
    itemTimeoutMs: 30_000,
    concurrency: 2,
  });
  assert.equal(result.completedCount, 3);
  for (const entry of catalog) {
    assert.equal(candleCalls.get(entry.ticker), 1);
    assert.equal(contextCalls.get(entry.ticker), 1);
  }
});

test('provider health remains timeout after logical cancellation even when raw work resolves later', async () => {
  const marketData = MarketDataService as unknown as {
    getQuote: (ticker: string) => Promise<Quote>;
  };
  const originalGetQuote = marketData.getQuote;
  let resolveQuote: ((value: Quote) => void) | undefined;
  marketData.getQuote = async () => new Promise<Quote>((resolve) => {
    resolveQuote = resolve;
  });

  const tracker = new ScannerProviderHealthTracker();
  const controller = new AbortController();
  const pending = tracker.getQuote('KR', '005930', controller.signal);
  const timeoutError = new BoundedWorkTimeoutError(25);

  try {
    controller.abort(timeoutError);
    await assert.rejects(pending, (error: unknown) => error === timeoutError);
    resolveQuote?.(quoteRow());
    await wait(0);

    const health = tracker.snapshot();
    assert.equal(health.some((row) => row.state === 'READY'), false);
    const quoteChain = health.find((row) => row.provider === 'stock-quote-chain');
    assert.equal(quoteChain?.state, 'TIMEOUT');
    assert.equal(quoteChain?.timeout, true);
  } finally {
    marketData.getQuote = originalGetQuote;
  }
});

test('request abort rejects instead of producing a late success', async () => {
  const controller = new AbortController();
  const service = createBoundedScannerService(deps([item(1), item(2)], {
    getCandles: async () => {
      await wait(80);
      return candleRows();
    },
  }));
  const pending = service.scan('KR', ['PER 낮음'], {}, {
    signal: controller.signal,
    deadlineMs: 500,
    itemTimeoutMs: 300,
    concurrency: 2,
  });
  setTimeout(() => controller.abort(new ScanRequestAbortedError()), 10);
  await assert.rejects(pending, ScanRequestAbortedError);
});

// Source-backed whole-roster evidence is a separate contract from the 200
// symbol per-request scanner budget. Six symbols are never all-market.
function providerStock(
  ticker: string,
  market: 'KR' | 'US' = 'US',
  source = market === 'US' ? 'finnhub-symbol-master' : 'krx-symbol-master',
  listingStatus: 'LISTED' | 'UNKNOWN' = 'LISTED',
): ScannerUniverseEntry {
  return {
    ticker, name: ticker, market,
    currency: market === 'US' ? 'USD' : 'KRW',
    exchange: market === 'US' ? 'NASDAQ' : 'KOSPI',
    assetType: 'STOCK', source: source as ScannerUniverseEntry['source'],
    listingStatus,
  };
}

test('six hard-coded symbols never become a whole US or KR provider roster', () => {
  assert.equal(SCANNER_PROVIDER_ROSTER_MINIMUM.US, 1_000);
  assert.equal(SCANNER_PROVIDER_ROSTER_MINIMUM.KR, 500);
  for (const market of ['US', 'KR'] as const) {
    const tiny = Array.from({ length: 6 }, (_, i) =>
      providerStock(market === 'US' ? `T${i}` : String(i).padStart(6,'0'), market));
    const result = classifyScannerUniverseSource(market, tiny);
    assert.equal(result.partial, true);
    assert.equal(result.providerErrorCount, 1);
  }
});

test('dynamic full-size provider roster is eligible for batching but not execution authority', () => {
  for (const market of ['US', 'KR'] as const) {
    const symbols = Array.from({ length: SCANNER_PROVIDER_ROSTER_MINIMUM[market] + 25 }, (_, i) =>
      providerStock(market === 'US' ? `AAA${i}` : String(i).padStart(6,'0'), market));
    const ready = classifyScannerUniverseSource(market, symbols);
    assert.equal(ready.partial, false);
    assert.equal(ready.stale, false);
    assert.equal(ready.providerErrorCount, 0);
    const truncated = classifyScannerUniverseSource(market, symbols.slice(0, 6));
    assert.equal(truncated.partial, true);
  }
});

test('static catalog, stale cache and mixed provider lists stay explicitly partial', () => {
  const inputs = [
    [providerStock('AAPL', 'US', 'curated-fallback', 'UNKNOWN')],
    [providerStock('AAPL', 'US', 'last-good-cache', 'UNKNOWN')],
    [providerStock('AAPL', 'US'), providerStock('MSFT', 'US', 'last-good-cache', 'UNKNOWN')],
  ];
  for (const entries of inputs) {
    const result = classifyScannerUniverseSource('US', entries);
    assert.equal(result.partial, true);
    assert.equal(result.providerErrorCount, 1);
  }
  const lastGood = classifyScannerUniverseSource('US', inputs[1]);
  assert.equal(lastGood.source, 'last-good-cache');
  assert.equal(lastGood.stale, true);
});

test('missing US token AND unavailable public directory use UNKNOWN fallback; pagination never disguises it as full universe', async () => {
  const keys = ['FINNHUB_API_KEY', 'VITE_FINNHUB_API_KEY', 'FINNHUB_KEY'] as const;
  const before = Object.fromEntries(keys.map((key) => [key, process.env[key]])) as Record<string, string | undefined>;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('OFFLINE_PUBLIC_DIRECTORY_UNAVAILABLE'); };
  try {
    keys.forEach((key) => delete process.env[key]);
    clearUsUniverseCacheForTests();
    clearScannerUniverseCacheForTests();
    const raw = await getUsUniverse();
    assert.ok(raw.length > 0, 'the app should retain a curated lookup fallback');
    assert.ok(raw.every((row) =>
      row.listingStatus === 'UNKNOWN' && row.source === 'static-catalog'));
    const paged: string[] = [];
    let cursor = 0;
    for (let step = 0; step < 100; step++) {
      const batch = await ScannerUniverseService.batch('US', cursor, 10);
      assert.equal(batch.partial, true);
      assert.equal(batch.stale, true);
      assert.equal(batch.source, 'curated-fallback');
      assert.ok(batch.entries.every((row) =>
        row.listingStatus === 'UNKNOWN' && row.source === 'curated-fallback'));
      assert.equal(batch.cursor, cursor);
      paged.push(...batch.entries.map((row) => row.ticker));
      if (batch.nextCursor === null) {
        assert.equal(paged.length, batch.totalCount);
        break;
      }
      assert.ok(batch.nextCursor > cursor);
      cursor = batch.nextCursor;
    }
    assert.equal(paged.length, new Set(paged).size);
    const curated = new Set(CATALOG.filter((row) => row.market === 'US')
      .map((row) => row.ticker.trim().toUpperCase()));
    assert.ok(paged.every((ticker) => curated.has(ticker)));
    assert.ok(paged.length <= curated.size);
  } finally {
    globalThis.fetch = originalFetch;
    for (const key of keys) {
      if (before[key] === undefined) delete process.env[key];
      else process.env[key] = before[key];
    }
    clearUsUniverseCacheForTests();
    clearScannerUniverseCacheForTests();
  }
});

test('outage fallback never retains previously LISTED symbols as currently verified', () => {
  const original = [
    providerStock('AAPL', 'US'),
    providerStock('MSFT', 'US'),
  ];
  const fallback = markScannerUniverseFallbackUnknown(original);
  assert.equal(fallback.length, 2);
  assert.ok(fallback.every((row) => row.source === 'last-good-cache'
    && row.listingStatus === 'UNKNOWN'));
  assert.equal(original[0].listingStatus, 'LISTED', 'fallback must not mutate the cached original');
  assert.notStrictEqual(fallback[0], original[0]);
  assert.deepEqual(
    fallback.map((row) => row.ticker),
    original.map((row) => row.ticker),
  );
  const evidence = classifyScannerUniverseSource('US', fallback);
  assert.equal(evidence.partial, true);
  assert.equal(evidence.stale, true);
  assert.equal(evidence.source, 'last-good-cache');
  assert.equal(evidence.providerErrorCount, 1);
});

test('UI profile condition aliases map to real scanner keys instead of being dropped', () => {
  assert.ok(normalizeScannerSelection(['ma_breakout', 'volume_spike', 'ai_score']).includes('ai_high'));
  assert.deepEqual(normalizeScannerSelection(['ma_breakout', 'volume_spike', 'ai_score']), ['ma_breakout', 'volume_spike', 'ai_high']);
  assert.deepEqual(
    normalizeScannerSelection(['volume_spike', 'transaction_value', 'ma_breakout', 'rsi', 'macd']),
    ['volume_spike', 'trading_value_up', 'ma_breakout', 'rsi_recovery', 'rsi_overheat', 'macd_turn'],
  );
  assert.deepEqual(
    normalizeScannerSelection(['trend_alignment', 'volume_spike', 'breakout', 'pullback']),
    ['ma_breakout', 'ma60_breakout', 'volume_spike', 'box_upper_breakout', 'resistance_breakout', 'pullback'],
  );
});

test('deadlineCapMs는 백그라운드가 명시한 예산만 허용하고 기본 12초 상한은 유지한다', async () => {
  const service = createBoundedScannerService(deps([item(1)], { now: () => 1_000 }));
  const background = await service.scan('KR', ['PER 낮음'], {}, {
    deadlineMs: 30_000,
    deadlineCapMs: 45_000,
    itemTimeoutMs: 9_000,
  });
  assert.equal(background.deadlineMs, 30_000);
  assert.equal(background.itemTimeoutMs, 9_000);
  const route = await service.scan('KR', ['PER 낮음'], {}, { deadlineMs: 30_000 });
  assert.equal(route.deadlineMs, 12_000);
  const overCap = await service.scan('KR', ['PER 낮음'], {}, { deadlineMs: 90_000, deadlineCapMs: 90_000 });
  assert.equal(overCap.deadlineMs, 60_000);
});
