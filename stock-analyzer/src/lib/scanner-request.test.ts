import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  getActiveQuerySignal,
  withActiveQuerySignal,
} from './query-abort-signal.ts';
import {
  deriveScannerDisplayOutcome,
  fetchSignalScanner,
  type ScannerResponse,
  type SignalScannerRequest,
} from './signal-scanner.ts';
import {
  buildSignalScannerRequestUrl,
  SIGNAL_SCANNER_READ_PATHS,
} from './signal-scanner-url.ts';

// The API test harness bundles these tests as CJS (import.meta.url becomes
// undefined there), while the frontend runner loads them as ESM. Resolve the
// repository root by walking up from cwd so both runtimes work.
function resolveRepositoryRoot(): string {
  let dir = process.cwd();
  for (let depth = 0; depth < 6; depth += 1) {
    if (
      fs.existsSync(path.join(dir, 'stock-analyzer/package.json'))
      && fs.existsSync(path.join(dir, 'api-server/package.json'))
    ) {
      return dir;
    }
    dir = path.dirname(dir);
  }
  throw new Error(`repository root not found from ${process.cwd()}`);
}
const repositoryRoot = resolveRepositoryRoot();
const source = (relativePath: string) => fs.readFileSync(
  path.join(repositoryRoot, relativePath),
  'utf8',
).replace(/\r\n/g, '\n'); // Keep the same source assertions on Windows checkouts.

function installWindowTimerBridge(): void {
  if (typeof window !== 'undefined') return;
  Object.defineProperty(globalThis, 'window', {
    value: globalThis,
    configurable: true,
    writable: true,
  });
}

function scannerRequest(seed: number): SignalScannerRequest {
  return {
    assetClass: 'stock',
    market: 'KR',
    strategy: 'scalping',
    timeframe: '5m',
    conditions: ['거래량 증가'],
    condition: 'trend',
    cursor: seed,
    batchSize: 24,
    minimumScore: 55,
    maximumRiskScore: 70,
  };
}

function scannerSuccess(label: string): Response {
  return new Response(JSON.stringify({
    ok: true,
    requestId: `request-${label}`,
    assetClass: 'stock',
    market: 'KR',
    timeframe: '5m',
    cards: [{
      signalId: `signal-${label}`,
      symbol: '005930', name: 'fixture', price: 100, score: 85,
      matched: [], notMatched: [], unverified: [], evidence: [],
      pricePlan: { entryZone: null, stopLoss: null, invalidation: null, targets: [], riskReward: null },
      dataState: 'complete',
      strongSignalEligible: true,
      warnings: [],
    }],
    alerts: [{ idempotencyKey: `alert-${label}` }],
    failures: [],
    execution: {
      requestedCount: 1,
      startedCount: 1,
      completedCount: 1,
      excludedCount: 0,
      providerErrorCount: 0,
      timeoutCount: 0,
      partial: false,
      timedOut: false,
      cancelled: false,
      duplicate: false,
      elapsedMs: 1,
      deadlineMs: 1000,
      itemTimeoutMs: 500,
      maxConcurrency: 1,
    },
    universe: {
      totalCount: 1,
      cursor: 0,
      nextCursor: null,
      source: 'test',
      partial: false,
      stale: false,
      listingStatusCoverage: 'listed-or-unknown',
    },
    dataState: 'complete',
    message: `complete-${label}`,
    generatedAt: '2026-08-10T00:00:00.000Z',
    orderSubmitted: false,
    exchangeRequestSent: false,
  }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function scannerZero(overrides: Partial<ScannerResponse> = {}): ScannerResponse {
  return {
    ok: true,
    requestId: 'outcome-fixture',
    assetClass: 'stock',
    market: 'KR',
    timeframe: '1D',
    cards: [],
    alerts: [],
    failures: [],
    execution: {
      requestedCount: 2, startedCount: 2, completedCount: 2, excludedCount: 2,
      providerErrorCount: 0, timeoutCount: 0, partial: false, timedOut: false,
      cancelled: false, duplicate: false, elapsedMs: 10, deadlineMs: 1_000,
      itemTimeoutMs: 500, maxConcurrency: 1,
    },
    universe: {
      totalCount: 2, cursor: 0, nextCursor: null, source: 'fixture', partial: false,
      stale: false, listingStatusCoverage: 'listed-or-unknown',
    },
    dataState: 'complete',
    message: 'fixture',
    generatedAt: '2026-08-13T00:00:00.000Z',
    orderSubmitted: false,
    exchangeRequestSent: false,
    ...overrides,
  };
}

test('scanner display outcome distinguishes every zero-result failure boundary', () => {
  const base = scannerZero();
  assert.equal(deriveScannerDisplayOutcome(base), 'VALID_ZERO_SIGNAL');
  assert.equal(deriveScannerDisplayOutcome({ ...base, universe: { ...base.universe, totalCount: 0 } }), 'UNIVERSE_EMPTY');
  assert.equal(deriveScannerDisplayOutcome(scannerZero({
    failures: [{ symbol: '*', reason: 'provider_error', message: 'provider unavailable' }],
    execution: { ...base.execution, completedCount: 0, providerErrorCount: 2 },
    dataState: 'unavailable',
  })), 'PROVIDER_FAILURE');
  assert.equal(deriveScannerDisplayOutcome(scannerZero({
    failures: [{ symbol: 'KRW-BTC', reason: 'symbol_mapping', message: 'symbol mapping failed' }],
  })), 'SYMBOL_MAPPING_FAILURE');
  assert.equal(deriveScannerDisplayOutcome(scannerZero({
    execution: { ...base.execution, timeoutCount: 1, timedOut: true },
  })), 'REQUEST_TIMEOUT');
  assert.equal(deriveScannerDisplayOutcome(scannerZero({
    failures: [{ symbol: '005930', reason: 'invalid_data', message: 'invalid candle' }],
    execution: { ...base.execution, dataSuccessCount: 0, insufficientDataCount: 2 },
  })), 'DATA_QUALITY_REJECT');
  assert.equal(deriveScannerDisplayOutcome(scannerZero({
    execution: { ...base.execution, dataSuccessCount: 2, hardFilterRejectedCount: 2, filteredByStrategyCount: 2 },
  })), 'FILTER_TOO_STRICT');
  assert.equal(deriveScannerDisplayOutcome({ ...base, cards: [{} as ScannerResponse['cards'][number]] }, 0), 'FRONTEND_RENDER_FAILURE');
});

async function withMockFetch<T>(mock: typeof fetch, work: () => Promise<T>): Promise<T> {
  installWindowTimerBridge();
  const previousFetch = globalThis.fetch;
  globalThis.fetch = mock;
  try {
    return await work();
  } finally {
    globalThis.fetch = previousFetch;
  }
}

test('active scanner query signal is available synchronously and restored afterward', () => {
  const outer = new AbortController();
  const inner = new AbortController();
  assert.equal(getActiveQuerySignal(), undefined);

  withActiveQuerySignal(outer.signal, () => {
    assert.equal(getActiveQuerySignal(), outer.signal);
    withActiveQuerySignal(inner.signal, () => {
      assert.equal(getActiveQuerySignal(), inner.signal);
    });
    assert.equal(getActiveQuerySignal(), outer.signal);
  });

  assert.equal(getActiveQuerySignal(), undefined);
});

test('authorized fetch captures the active query signal before async session lookup', () => {
  const authFetch = source('stock-analyzer/src/lib/auth-fetch.ts');
  assert.match(authFetch, /const signal = init\.signal \?\? getActiveQuerySignal\(\)/);
  assert.match(authFetch, /const response = await fetch\(input, \{ \.\.\.init, headers, signal: controller\.signal \}\)/);
  assert.match(authFetch, /return await validateInvestmentResponse\(input, init, response\)/);
  const signalCapture = authFetch.indexOf('const signal =');
  const sessionLookup = authFetch.indexOf('getSupabase().auth.getSession()');
  assert.ok(sessionLookup >= 0, 'Supabase auth session lookup must remain explicit');
  assert.ok(
    signalCapture >= 0 && signalCapture < sessionLookup,
    'AbortSignal must be captured before the asynchronous auth session lookup',
  );
});

test('scanner query keys cover market, indicators, thresholds, and timeframe race inputs', () => {
  // 예전 테스트는 삭제된 stock-analyzer/src/pages/scanner.tsx 의 react-query 키를
  // 검사했다(파일이 없어 항상 ENOENT 실패). 현재 스캐너는 signal-scanner.tsx 가
  // 요청 객체를 만들어 JSON 문자열을 요청 키로 쓰므로, 그 요청/의존성에 시장·지표·
  // 임계값·타임프레임이 모두 들어 있는지 검사한다.
  const scanner = source('stock-analyzer/src/pages/signal-scanner.tsx');
  const requestStart = scanner.indexOf('const profileRequest = useMemo<SignalScannerRequest>');
  const requestEnd = scanner.indexOf('[auth.user?.id', requestStart);
  assert.ok(requestStart >= 0 && requestEnd > requestStart, 'scanner request must be present');
  const requestBlock = scanner.slice(requestStart, requestEnd);
  for (const field of [
    'market',
    'conditions',
    'minimumScore',
    'maximumRiskScore',
    'timeframe',
  ]) {
    assert.match(requestBlock, new RegExp(`\\b${field}\\b`));
  }
  const dependencies = scanner.slice(requestEnd, scanner.indexOf(']);', requestEnd));
  for (const dependency of ['profile.conditions', 'profile.timeframe', 'view', 'strategy']) {
    assert.ok(dependencies.includes(dependency), `request must re-run when ${dependency} changes`);
  }
  assert.match(scanner, /const requestKey = useMemo\(\(\) => JSON\.stringify\(request\), \[request\]\)/);
});

test('new signal scanner sends explicit strategy and only scanner read endpoints', () => {
  const scannerPage = source('stock-analyzer/src/pages/signal-scanner.tsx');
  const scannerProfiles = source('stock-analyzer/src/lib/signal-scanner-profile.ts');
  const forbidden = /\/api\/(?:account|orders?|cancel|positions?|execute|approve|private)\b/i;
  const base = {
    conditions: ['거래량 증가'],
    condition: 'trend' as const,
    cursor: 0,
    batchSize: 24,
    minimumScore: 55,
    maximumRiskScore: 70,
  };
  const requests: SignalScannerRequest[] = [
    { ...base, assetClass: 'stock', market: 'KR', strategy: 'scalping', timeframe: '5m' },
    { ...base, assetClass: 'stock', market: 'US', strategy: 'position', timeframe: '1D' },
    { ...base, assetClass: 'coin_spot', market: 'UPBIT', strategy: 'scalping', timeframe: '5m' },
    { ...base, assetClass: 'coin_futures', market: 'BITGET', strategy: 'swing', timeframe: '4H' },
  ];

  const observedStrategies = new Set<string>();
  for (const request of requests) {
    const built = buildSignalScannerRequestUrl(request);
    const url = new URL(built, 'https://scanner.test');
    assert.equal(SIGNAL_SCANNER_READ_PATHS.includes(url.pathname as typeof SIGNAL_SCANNER_READ_PATHS[number]), true);
    assert.equal(url.searchParams.has('strategy'), true);
    assert.equal(url.searchParams.get('strategy'), request.strategy);
    assert.equal(url.searchParams.get('timeframe'), request.timeframe);
    observedStrategies.add(url.searchParams.get('strategy') ?? '');
    assert.doesNotMatch(url.pathname, forbidden);
    if (request.assetClass === 'stock') {
      assert.equal(url.pathname, '/api/market/scan');
      assert.equal(url.searchParams.get('market'), request.market);
    } else {
      assert.equal(url.searchParams.get('condition'), request.condition);
    }
  }

  assert.deepEqual([...observedStrategies].sort(), ['position', 'scalping', 'swing']);
  assert.match(scannerPage, /strategy,\s*timeframe:\s*profile\.timeframe,/);
  assert.match(scannerProfiles, /scalping:\s*\{\s*timeframe:\s*'5m'/);
  assert.match(scannerProfiles, /swing:\s*\{\s*timeframe:\s*'4H'/);
  assert.match(scannerProfiles, /position:\s*\{\s*timeframe:\s*'1D'/);
  assert.doesNotMatch(scannerPage, forbidden);
});

test('four-market scanner transport enforces S-only server filtering before alerts or Paper capture', async () => {
  const base = scannerRequest(77_001);
  const requests: SignalScannerRequest[] = [
    base,
    { ...base, market: 'US', cursor: 77_002 },
    { ...base, assetClass: 'coin_spot', market: 'UPBIT', cursor: 77_003 },
    { ...base, assetClass: 'coin_futures', market: 'BITGET', cursor: 77_004 },
  ];
  const requestedUrls: string[] = [];
  let call = 0;
  await withMockFetch(async (input) => {
    const url = String(input);
    requestedUrls.push(url);
    const expected = requests[call++];
    const body = await scannerSuccess('s-only').json() as Record<string, unknown>;
    return new Response(JSON.stringify({
      ...body, market: expected.market, assetClass: expected.assetClass,
      timeframe: expected.timeframe, requestId: `s-only-${call}`,
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }, async () => {
    for (const request of requests) {
      const response = await fetchSignalScanner(request, new AbortController().signal);
      assert.equal(response.ok, true);
    }
  });
  assert.equal(requestedUrls.length, 4);
  for (let i = 0; i < requests.length; i++) {
    const url = new URL(requestedUrls[i], 'https://scanner.test');
    assert.equal(url.searchParams.get('grade'), 'S', 'no A-grade candidate may be requested');
    assert.equal(url.searchParams.getAll('grade').length, 1);
    assert.ok(SIGNAL_SCANNER_READ_PATHS.includes(url.pathname as typeof SIGNAL_SCANNER_READ_PATHS[number]));
  }
  const scanner = source('stock-analyzer/src/lib/signal-scanner.ts');
  // 소스 계약: 등급 제한은 scannerRequestUrl(request, gradeOnly) 한 곳에서만 결정되고,
  // 업스트림 호출과 single-flight 캐시 키가 반드시 같은 URL 빌더를 공유해야 한다.
  assert.match(scanner, /authorizedFetch\(scannerRequestUrl\(request, gradeOnly\)/);
  assert.match(scanner, /request\.cacheOwner \?\? 'unscoped', scannerRequestUrl\(request, gradeOnly\)/);
  // 기본값이 S 전용이어야 한다(A등급 자동 요청 금지).
  assert.match(scanner, /const gradeOnly = options\.gradeOnly !== false;/);
  assert.match(scanner, /gradeOnly \? `\$\{base\}&grade=S` : base/);
  assert.doesNotMatch(scanner, /grade=ALL/);
  assert.doesNotMatch(scanner, /\/api\/orders|\/api\/execute/);
});

test('same scanner request key reuses one in-flight upstream request', async () => {
  const request = scannerRequest(101);
  let upstreamCalls = 0;
  let release: ((response: Response) => void) | null = null;

  await withMockFetch(async () => {
    upstreamCalls += 1;
    return await new Promise<Response>((resolve) => { release = resolve; });
  }, async () => {
    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = fetchSignalScanner(request, firstController.signal);
    const second = fetchSignalScanner(request, secondController.signal);

    await Promise.resolve();
    assert.equal(upstreamCalls, 1, 'same requestKey must create at most one upstream request');
    assert.ok(release, 'mock upstream release must be registered');
    release(scannerSuccess('single-flight'));

    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.equal(firstResult.requestId, 'request-single-flight');
    assert.equal(secondResult.requestId, 'request-single-flight');
    assert.equal(upstreamCalls, 1);
  });
});

test('409 duplicate keeps last-good data and marks refresh as nonfatal', async () => {
  const request = scannerRequest(102);
  let upstreamCalls = 0;

  await withMockFetch(async () => {
    upstreamCalls += 1;
    if (upstreamCalls === 1) return scannerSuccess('409');
    return new Response(JSON.stringify({ error: 'SCAN_DUPLICATE_REQUEST' }), {
      status: 409,
      headers: { 'content-type': 'application/json' },
    });
  }, async () => {
    await fetchSignalScanner(request, new AbortController().signal);
    const fallback = await fetchSignalScanner(request, new AbortController().signal);

    assert.equal(upstreamCalls, 2);
    assert.equal(fallback.dataState, 'stale');
    assert.equal(fallback.cards.length, 1);
    assert.equal(fallback.execution.duplicate, true);
    assert.equal(fallback.refreshIssue?.status, 409);
    assert.equal(fallback.refreshIssue?.code, 'SCAN_DUPLICATE_REQUEST');
    assert.equal(fallback.alerts.length, 0);
  });
});

test('429 respects Retry-After, keeps last-good, and suppresses immediate upstream retry', async () => {
  const request = scannerRequest(103);
  let upstreamCalls = 0;

  await withMockFetch(async () => {
    upstreamCalls += 1;
    if (upstreamCalls === 1) return scannerSuccess('429');
    return new Response(JSON.stringify({ error: 'SCAN_RATE_LIMITED' }), {
      status: 429,
      headers: { 'content-type': 'application/json', 'Retry-After': '7' },
    });
  }, async () => {
    await fetchSignalScanner(request, new AbortController().signal);
    const limited = await fetchSignalScanner(request, new AbortController().signal);
    const backedOff = await fetchSignalScanner(request, new AbortController().signal);

    assert.equal(upstreamCalls, 2, 'Retry-After backoff must skip the immediate third upstream request');
    assert.equal(limited.dataState, 'stale');
    assert.equal(limited.refreshIssue?.status, 429);
    assert.equal(limited.refreshIssue?.retryAfterSeconds, 7);
    assert.equal(backedOff.refreshIssue?.status, 429);
    assert.equal(backedOff.refreshIssue?.code, 'SCAN_RATE_LIMIT_BACKOFF');
    assert.ok((backedOff.refreshIssue?.retryAfterSeconds ?? 0) >= 1);
    assert.equal(backedOff.cards.length, 1);
    assert.equal(backedOff.alerts.length, 0);
  });
});

test('502 provider failure keeps last-good as stale degraded evidence without strong eligibility', async () => {
  const request = scannerRequest(104);
  let upstreamCalls = 0;

  await withMockFetch(async () => {
    upstreamCalls += 1;
    if (upstreamCalls === 1) return scannerSuccess('502');
    return new Response(JSON.stringify({ error: 'SCANNER_PROVIDER_UNAVAILABLE' }), {
      status: 502,
      headers: { 'content-type': 'application/json' },
    });
  }, async () => {
    await fetchSignalScanner(request, new AbortController().signal);
    const fallback = await fetchSignalScanner(request, new AbortController().signal);

    assert.equal(upstreamCalls, 2);
    assert.equal(fallback.dataState, 'stale');
    assert.equal(fallback.universe.stale, true);
    assert.equal(fallback.execution.partial, true);
    assert.equal(fallback.refreshIssue?.status, 502);
    assert.equal(fallback.cards[0]?.dataState, 'stale');
    assert.equal(fallback.cards[0]?.strongSignalEligible, false);
    assert.match(fallback.refreshIssue?.message ?? '', /공급자 응답이 불안정/);
    assert.equal(fallback.alerts.length, 0);
  });
});

test('a missing Retry-After header uses body backoff rather than silently coercing null to zero', async () => {
  await withMockFetch(async () => new Response(JSON.stringify({ error: 'RATE_LIMIT', retryAfterSeconds: 9 }), { status: 429 }), async () => {
    await assert.rejects(fetchSignalScanner(scannerRequest(901), new AbortController().signal),
      (error: unknown) => typeof error === 'object' && error !== null && 'retryAfterSeconds' in error && error.retryAfterSeconds === 9);
  });
});

test('malformed success and wrong-market responses cannot become scanner data', async () => {
  for (const patch of [{ execution: null }, { market: 'US' }, { timeframe: '1D' }, { cards: [{}] }]) {
    await withMockFetch(async () => {
      const valid = await scannerSuccess('malformed').json();
      return new Response(JSON.stringify({ ...valid, ...patch }), { status: 200 });
    }, async () => {
      await assert.rejects(fetchSignalScanner(scannerRequest(902), new AbortController().signal), /SCANNER_RESPONSE_INVALID/);
    });
  }
});

test('last-good cache is bounded by age and never reused across member identities', async () => {
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  try {
    let calls = 0;
    await withMockFetch(async () => ++calls === 1 ? scannerSuccess('owner') : new Response('{}', { status: 502 }), async () => {
      const request = { ...scannerRequest(903), cacheOwner: 'member-A' };
      await fetchSignalScanner(request, new AbortController().signal);
      await assert.rejects(fetchSignalScanner({ ...request, cacheOwner: 'member-B' }, new AbortController().signal));
      now += 5 * 60_000 + 1;
      await assert.rejects(fetchSignalScanner(request, new AbortController().signal));
    });
  } finally { Date.now = originalNow; }
});

test('QueryClient wraps only scanner queries with the TanStack AbortSignal', () => {
  const app = source('stock-analyzer/src/App.tsx');
  assert.match(app, /resolved\.queryKey\?\.\[0\] !== 'scan'/);
  assert.match(app, /withActiveQuerySignal\(context\.signal, \(\) => queryFn\(context\)\)/);
  assert.match(app, /installScannerAbortBridge\(queryClient\)/);
});

test('scanner readiness UI distinguishes loading, complete, empty, partial, error, and retry', () => {
  const status = source('stock-analyzer/src/components/scanner-readiness-status.tsx');
  for (const marker of [
    'scanner-loading',
    'scanner-success',
    'scanner-empty',
    'scanner-partial',
    'scanner-provider-error',
    '다시 시도',
  ]) {
    assert.match(status, new RegExp(marker));
  }
});

