import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import express, { type RequestHandler } from 'express';
import type { AddressInfo } from 'node:net';
import type { AuthenticatedRequest, MemberProfile } from '../middleware/auth';
import { ScanProviderUnavailableError } from '../services/bounded-scanner.service';
import { createScannerProviderHealth } from '../services/scanner-provider-health.contract';
import { ScannerRequestGuard } from '../services/scanner-request-guard.service';
import type { ScannerResponse } from '../services/scanner-signal.types';
import {
  STOCK_SCANNER_ROUTE_BUDGET_MS,
  stockScannerIntelligenceBudgetMs,
  stockScannerScanDeadlineMs,
} from '../services/stock-signal-scanner.service';
import {
  STOCK_SCANNER_ROUTE_DEADLINE_MS,
  createBoundedMarketScanRouter,
  type StockScannerRunner,
} from './bounded-market-scan';

interface ScanResponseBody {
  ok?: boolean;
  requestId?: string;
  partial?: boolean;
  elapsedMs?: number;
  dataState?: string;
  outcome?: string;
  error?: string;
  cards?: unknown[];
  orderSubmitted?: boolean;
  exchangeRequestSent?: boolean;
  providerHealth?: Array<{
    provider?: string;
    state?: string;
    latencyMs?: number | null;
    retryCount?: number;
    timeout?: boolean;
    lastSuccessfulFetch?: string | null;
    freshness?: string;
    failureReason?: string | null;
  }>;
  execution?: {
    partial?: boolean;
    timedOut?: boolean;
    timeoutCount?: number;
    providerErrorCount?: number;
    elapsedMs?: number;
    deadlineMs?: number;
  };
}

type ScannerResponseOverrides = Omit<Partial<ScannerResponse>, 'execution'> & {
  execution?: Partial<ScannerResponse['execution']>;
};

const completeResult = (overrides: ScannerResponseOverrides = {}): ScannerResponse => {
  const { execution, ...responseOverrides } = overrides;
  return {
    ok: true,
    requestId: 'request-smoke-stock',
    assetClass: 'stock',
    market: 'KR',
    timeframe: '1D',
    cards: [],
    alerts: [],
    failures: [],
    execution: {
      requestedCount: 2,
      startedCount: 2,
      completedCount: 2,
      excludedCount: 2,
      providerErrorCount: 0,
      timeoutCount: 0,
      partial: false,
      timedOut: false,
      cancelled: false,
      duplicate: false,
      elapsedMs: 100,
      deadlineMs: 12_000,
      itemTimeoutMs: 4_000,
      maxConcurrency: 2,
      ...execution,
    },
    universe: {
      totalCount: 2,
      cursor: 0,
      nextCursor: null,
      source: 'test-public-provider',
      partial: execution?.partial ?? false,
      stale: false,
      listingStatusCoverage: 'listed-or-unknown',
    },
    dataState: 'complete',
    message: '스캔은 정상 완료됐지만 조건에 맞는 종목이 없습니다.',
    generatedAt: '2026-08-05T00:00:00.000Z',
    orderSubmitted: false,
    exchangeRequestSent: false,
    ...responseOverrides,
  };
};

function member(): MemberProfile {
  return {
    id: 'member-regular-smoke',
    login_name: 'regular-smoke',
    display_name: 'regular-smoke',
    role: 'member',
    status: 'approved',
    membership_level: 'regular',
    is_active: true,
  };
}

function inject(profile: MemberProfile): RequestHandler {
  return (req, _res, next) => {
    const authenticated = req as AuthenticatedRequest;
    authenticated.member = profile;
    authenticated.accessToken = 'test-token';
    next();
  };
}

function appApiRequestTimeoutMs(): number {
  const source = readFileSync(
    path.resolve(process.cwd(), 'stock-analyzer/src/lib/auth-bootstrap.ts'),
    'utf8',
  );
  const match = source.match(/APP_API_REQUEST_TIMEOUT_MS\s*=\s*([\d_]+)/);
  assert.ok(match, 'frontend App API request deadline must remain explicit');
  const parsed = Number(match[1].replaceAll('_', ''));
  assert.ok(Number.isFinite(parsed) && parsed > 0, 'frontend App API request deadline must be finite');
  return parsed;
}

async function withServer(
  scanner: StockScannerRunner,
  run: (baseUrl: string) => Promise<void>,
  deadlineMs?: number,
): Promise<void> {
  const app = express();
  app.use(inject(member()));
  app.use('/api/market/scan', createBoundedMarketScanRouter({
    scanner,
    guard: new ScannerRequestGuard(),
    deadlineMs,
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  try {
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('stock scanner server response budget remains below the browser app API deadline', () => {
  const browserDeadlineMs = appApiRequestTimeoutMs();
  assert.ok(STOCK_SCANNER_ROUTE_DEADLINE_MS > 0);
  assert.ok(STOCK_SCANNER_ROUTE_DEADLINE_MS < browserDeadlineMs);
  assert.ok(browserDeadlineMs - STOCK_SCANNER_ROUTE_DEADLINE_MS >= 1_000);
});

test('stock scanner internal deadlines always end before the route deadline', () => {
  assert.equal(STOCK_SCANNER_ROUTE_DEADLINE_MS, STOCK_SCANNER_ROUTE_BUDGET_MS);
  for (const universeElapsedMs of [0, 250, 1_500, 3_000]) {
    const scanDeadlineMs = stockScannerScanDeadlineMs(universeElapsedMs);
    const intelligenceMs = stockScannerIntelligenceBudgetMs(universeElapsedMs + scanDeadlineMs);
    assert.ok(universeElapsedMs + scanDeadlineMs < STOCK_SCANNER_ROUTE_DEADLINE_MS, `scan ends before route at ${universeElapsedMs}ms`);
    assert.ok(
      universeElapsedMs + scanDeadlineMs + intelligenceMs < STOCK_SCANNER_ROUTE_DEADLINE_MS,
      `scan + enrichment end before route at ${universeElapsedMs}ms`,
    );
  }
  assert.equal(stockScannerIntelligenceBudgetMs(STOCK_SCANNER_ROUTE_DEADLINE_MS), 0);
});

test('normal zero-match scan returns HTTP 200 empty with provider health', async () => {
  await withServer(
    {
      scan: async () => Object.assign(completeResult(), {
        providerHealth: [createScannerProviderHealth({
          provider: 'yahoo',
          state: 'READY',
          latencyMs: 73,
          lastSuccessfulFetch: '2026-08-21T03:00:00.000Z',
          freshness: 'FRESH',
        })],
      }),
    },
    async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/market/scan?market=KR&indicators=PER%20낮음`);
      assert.equal(response.status, 200);
      const body = await response.json() as ScanResponseBody;
      assert.equal(body.ok, true);
      assert.equal(body.partial, false);
      assert.equal(body.execution?.partial, false);
      assert.equal(body.elapsedMs, 100);
      assert.equal(body.elapsedMs, body.execution?.elapsedMs);
      assert.equal(body.dataState, 'complete');
      assert.deepEqual(body.cards, []);
      assert.equal(body.providerHealth?.[0]?.provider, 'yahoo');
      assert.equal(body.providerHealth?.[0]?.state, 'READY');
      assert.equal(body.providerHealth?.[0]?.latencyMs, 73);
      assert.equal(body.providerHealth?.[0]?.freshness, 'FRESH');
    },
  );
});

test('scalping and swing primary timeframes cannot be mixed', async () => {
  let scannerCalls = 0;
  await withServer(
    { scan: async () => { scannerCalls += 1; return completeResult(); } },
    async (baseUrl) => {
      const wrongScalping = await fetch(`${baseUrl}/api/market/scan?market=KR&strategy=scalping&timeframe=1D`);
      assert.equal(wrongScalping.status, 400);
      assert.equal((await wrongScalping.json() as ScanResponseBody).error, 'SCAN_STRATEGY_TIMEFRAME_MISMATCH');

      const wrongSwing = await fetch(`${baseUrl}/api/market/scan?market=US&strategy=swing&timeframe=3m`);
      assert.equal(wrongSwing.status, 400);
      assert.equal((await wrongSwing.json() as ScanResponseBody).error, 'SCAN_STRATEGY_TIMEFRAME_MISMATCH');
    },
  );
  assert.equal(scannerCalls, 0);
});

test('scalping 3m request reaches scanner with explicit separated strategy', async () => {
  let capturedStrategy = '';
  let capturedTimeframe = '';
  await withServer(
    {
      scan: async (request) => {
        capturedStrategy = request.strategyMode ?? '';
        capturedTimeframe = String(request.filters.timeframe ?? '');
        return completeResult({ timeframe: '3m' });
      },
    },
    async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/market/scan?market=US&strategy=scalping&timeframe=3m`);
      assert.equal(response.status, 200);
    },
  );
  assert.equal(capturedStrategy, 'scalping');
  assert.equal(capturedTimeframe, '3m');
});

test('US swing 4H canonical mobile request reaches scanner instead of returning HTTP 400', async () => {
  let capturedMarket = '';
  let capturedStrategy = '';
  let capturedTimeframe = '';
  await withServer(
    {
      scan: async (request) => {
        capturedMarket = request.market;
        capturedStrategy = request.strategyMode ?? '';
        capturedTimeframe = String(request.filters.timeframe ?? '');
        return completeResult({ market: 'US', timeframe: '4H' });
      },
    },
    async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/market/scan?market=US&strategy=swing&timeframe=4H`);
      assert.equal(response.status, 200);
      const body = await response.json() as ScanResponseBody;
      assert.equal(body.ok, true);
      assert.equal(body.error, undefined);
    },
  );
  assert.equal(capturedMarket, 'US');
  assert.equal(capturedStrategy, 'swing');
  assert.equal(capturedTimeframe, '4H');
});

test('some item timeouts return explicit partial HTTP 200', async () => {
  await withServer(
    {
      scan: async () => completeResult({
        execution: {
          requestedCount: 10,
          startedCount: 5,
          completedCount: 4,
          timeoutCount: 1,
          partial: true,
          timedOut: true,
          elapsedMs: 11_900,
        },
        dataState: 'partial',
        message: '일부 데이터가 지연됐습니다.',
      }),
    },
    async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/market/scan?market=KR`);
      assert.equal(response.status, 200);
      const body = await response.json() as ScanResponseBody;
      assert.equal(body.partial, true);
      assert.equal(body.execution?.partial, true);
      assert.equal(body.execution?.timedOut, true);
      assert.equal(body.execution?.timeoutCount, 1);
      assert.equal(body.elapsedMs, 11_900);
      assert.equal(body.elapsedMs, body.execution?.elapsedMs);
      assert.equal(body.dataState, 'partial');
    },
  );
});

test('route deadline returns explicit unavailable partial HTTP 200 and aborts scanner work', async () => {
  let scannerAborted = false;
  const scanner: StockScannerRunner = {
    // Return the promise directly so an abort rejection can win Promise.race
    // before the route-deadline rejection. The route must still emit its
    // bounded HTTP 200 fallback instead of leaving the browser hanging.
    scan: (request) => new Promise<ScannerResponse>((_resolve, reject) => {
      const onAbort = () => {
        scannerAborted = true;
        reject(request.signal?.reason ?? new Error('aborted'));
      };
      if (request.signal?.aborted) onAbort();
      else request.signal?.addEventListener('abort', onAbort, { once: true });
    }),
  };

  await withServer(
    scanner,
    async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/market/scan?market=KR`);
      assert.equal(response.status, 200);
      const body = await response.json() as ScanResponseBody;
      assert.equal(body.ok, true);
      assert.equal(body.partial, true);
      assert.equal(body.execution?.partial, true);
      assert.equal(body.execution?.timedOut, true);
      assert.equal(body.execution?.timeoutCount, 1);
      assert.equal(body.execution?.deadlineMs, 25);
      assert.equal(body.dataState, 'unavailable');
      assert.deepEqual(body.cards, []);
      assert.equal(body.providerHealth?.[0]?.provider, 'scanner-route');
      assert.equal(body.providerHealth?.[0]?.state, 'TIMEOUT');
      assert.equal(body.providerHealth?.[0]?.timeout, true);
      assert.equal(body.providerHealth?.[0]?.latencyMs, 25);
      assert.equal(body.orderSubmitted, false);
      assert.equal(body.exchangeRequestSent, false);
    },
    25,
  );
  assert.equal(scannerAborted, true);
});

test('unreliable provider scan returns explicit fail-closed HTTP 200 degradation and exposes provider health', async () => {
  await withServer(
    {
      scan: async () => {
        const error = new ScanProviderUnavailableError('provider unavailable');
        Object.assign(error, {
          providerHealth: [createScannerProviderHealth({
            provider: 'yahoo',
            state: 'TIMEOUT',
            latencyMs: 1_650,
            retryCount: 1,
            timeout: true,
            lastSuccessfulFetch: '2026-08-21T02:55:00.000Z',
            freshness: 'STALE',
            failureReason: 'YAHOO_CHART_BUDGET_EXCEEDED',
          })],
        });
        throw error;
      },
    },
    async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/market/scan?market=KR`);
      assert.equal(response.status, 200);
      const body = await response.json() as ScanResponseBody;
      assert.equal(body.ok, true);
      assert.equal(body.error, undefined);
      assert.equal(body.dataState, 'unavailable');
      assert.deepEqual(body.cards, []);
      assert.equal(body.partial, true);
      assert.equal(body.outcome, 'REQUEST_TIMEOUT');
      assert.equal(body.execution?.partial, true);
      assert.equal(body.execution?.providerErrorCount, 1);
      assert.equal(body.execution?.timedOut, true);
      assert.equal(body.elapsedMs, body.execution?.elapsedMs);
      assert.ok((body.elapsedMs ?? STOCK_SCANNER_ROUTE_DEADLINE_MS) < STOCK_SCANNER_ROUTE_DEADLINE_MS);
      assert.equal(body.providerHealth?.[0]?.provider, 'yahoo');
      assert.equal(body.providerHealth?.[0]?.state, 'TIMEOUT');
      assert.equal(body.providerHealth?.[0]?.timeout, true);
      assert.equal(body.providerHealth?.[0]?.latencyMs, 1_650);
      assert.equal(body.providerHealth?.[0]?.failureReason, 'YAHOO_CHART_BUDGET_EXCEEDED');
      assert.equal(body.orderSubmitted, false);
      assert.equal(body.exchangeRequestSent, false);
    },
  );
});

test('unexpected scanner faults remain HTTP 500 and never gain mutation authority', async () => {
  await withServer(
    {
      scan: async () => {
        throw new Error('UNEXPECTED_SCANNER_FAULT: invariant failed');
      },
    },
    async (baseUrl) => {
      const response = await fetch(`${baseUrl}/api/market/scan?market=KR`);
      assert.equal(response.status, 500);
      const body = await response.json() as ScanResponseBody;
      assert.equal(body.ok, false);
      assert.equal(body.error, 'UNEXPECTED_SCANNER_FAULT');
      assert.deepEqual(body.cards, []);
      assert.equal(body.orderSubmitted, false);
      assert.equal(body.exchangeRequestSent, false);
    },
  );
});

test('scanner smoke path sends zero order-capable requests', async () => {
  const requestedPaths: string[] = [];
  await withServer(
    { scan: async () => completeResult({ market: 'US' }) },
    async (baseUrl) => {
      const url = `${baseUrl}/api/market/scan?market=US&strategy=position&timeframe=1D`;
      requestedPaths.push(new URL(url).pathname);
      const response = await fetch(url);
      assert.equal(response.status, 200);
      const body = await response.json() as ScannerResponse;
      assert.equal(body.orderSubmitted, false);
      assert.equal(body.exchangeRequestSent, false);
    },
  );
  assert.deepEqual(requestedPaths, ['/api/market/scan']);
  assert.ok(requestedPaths.every((path) => !/(?:account|order|cancel|trade|position|execute|approve|private)/i.test(path)));
});

test('같은 회원이 같은 조건으로 20초 안에 다시 조회하면 스캔 결과를 재사용한다', async () => {
  let scannerCalls = 0;
  await withServer(
    {
      scan: async () => {
        scannerCalls += 1;
        return completeResult();
      },
    },
    async (baseUrl) => {
      const url = `${baseUrl}/api/market/scan?market=KR&timeframe=4H&strategy=swing&batchSize=10&minimumScore=55`;
      const first = await fetch(url);
      assert.equal(first.status, 200);
      assert.equal(first.headers.get('x-scanner-cache'), 'MISS');
      const firstBody = await first.json() as ScanResponseBody;
      const second = await fetch(url);
      assert.equal(second.status, 200);
      assert.equal(second.headers.get('x-scanner-cache'), 'HIT');
      const secondBody = await second.json() as ScanResponseBody;
      assert.equal(scannerCalls, 1);
      assert.equal(secondBody.requestId, firstBody.requestId);
    },
  );
});
