import { expect, test, type Page, type Route } from '@playwright/test';

const forbiddenRequest = /\/(?:stocks\/auto-trade|trade-automation|paper-trading|crypto\/(?:spot\/accounts|futures\/(?:auto|account|positions))|orders?|cancel)(?:[/?]|$)/i;

async function installAiReviewSession(page: Page) {
  const id = '77777777-7777-4777-8777-777777777777';
  await page.addInitScript(id => {
    const encode = (v: object) => btoa(JSON.stringify(v)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
    const expires_at = 4_102_444_800;
    localStorage.setItem('sb-127-auth-token', JSON.stringify({ access_token: `${encode({ alg: 'none', typ: 'JWT' })}.${encode({ sub: id, role: 'authenticated', exp: expires_at })}.e2e`,
      refresh_token: 'offline-test-refresh', expires_at, expires_in: 3600, token_type: 'bearer',
      user: { id, aud: 'authenticated', role: 'authenticated', email: 'ai-review@accounts.invalid',
        app_metadata: { provider: 'email', providers: ['email'] }, user_metadata: {}, identities: [], created_at: '2026-08-01T00:00:00Z' } }));
  }, id);
  const profile = { id, login_name: 'ai-review', display_name: 'AI Review', role: 'member', status: 'approved',
    membership_level: 'regular', is_active: true, permissions_updated_at: '2026-08-01T00:00:00Z', updated_at: '2026-08-01T00:00:00Z' };
  await page.route('**/__e2e-supabase/**', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(profile) }));
  await page.route('**/api/auth/profile**', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(profile) }));
}

function aiReviewResponse(signalId: string, evidenceKey: string) {
  return { ok: true, signalId, evidenceKey, status: 'REVIEWED', model: 'offline-fixture', reason: null,
    facts: ['공개 스캐너의 추세 근거'], analysis: { summaryShort: '공개 근거를 검토했으며 수익성은 확인되지 않았습니다.',
      factEvidenceRefs: [0], inferences: ['추론은 실제 수익이 아닙니다.'], uncertainty: ['비용 반영 OOS 검증이 필요합니다.'], riskFlags: [] },
    safety: { publicEvidenceOnly: true, executionAuthority: 'NONE', orderAllowed: false, paperOrderAllowed: false,
      profitabilityPass: false, profitProbability: null, scoreImpact: 0, rankImpact: 0 } };
}

test('AI evidence review is explicit, grounded and has zero order authority', async ({ page }) => {
  const requests: string[] = []; let reviews = 0;
  page.on('request', r => { if (forbiddenRequest.test(new URL(r.url()).pathname)) requests.push(r.url()); });
  await installBaseMocks(page, []); await installAiReviewSession(page);
  await page.route('**/api/market/scan**', route => fulfill(route, scannerResponse()));
  await page.route('**/api/market/scan/ai-review', async route => {
    reviews++;
    const body = route.request().postDataJSON();
    expect(Object.keys(body).sort()).toEqual(['evidenceKey', 'signalId']);
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(aiReviewResponse(body.signalId, body.evidenceKey)) });
  });
  await page.setViewportSize({ width: 390, height: 844 }); await page.goto('/__phase11-technical-workspace-e2e');
  await page.getByRole('button', { name: /^삼성전자 005930 · KR · STOCK$/ }).click();
  const panel = page.getByTestId('scanner-mobile-sheet').getByTestId('scanner-ai-evidence-review');
  expect(reviews).toBe(0);
  await panel.getByRole('button', { name: 'AI 근거 검토', exact: true }).click();
  await expect(panel).toContainText('공개 근거를 검토했으며 수익성은 확인되지 않았습니다.');
  await expect(panel).toContainText('비용 반영 OOS 검증이 필요합니다.');
  await expect(panel).toContainText('공개 스캐너의 추세 근거');
  await expect(panel).toContainText('점수·순위는 변경하지 않습니다.');
  expect(reviews).toBe(1); expect(requests).toEqual([]);
});

test('mismatched or order-authorizing AI responses cannot appear as a review', async ({ page }) => {
  await installBaseMocks(page, []); await installAiReviewSession(page);
  await page.route('**/api/market/scan**', route => fulfill(route, scannerResponse()));
  await page.route('**/api/market/scan/ai-review', async route => {
    const body = route.request().postDataJSON(); const result = aiReviewResponse('wrong-signal', body.evidenceKey);
    result.safety.orderAllowed = true;
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(result) });
  });
  await page.setViewportSize({ width: 390, height: 844 }); await page.goto('/__phase11-technical-workspace-e2e');
  await page.getByRole('button', { name: /^삼성전자 005930 · KR · STOCK$/ }).click();
  const panel = page.getByTestId('scanner-mobile-sheet').getByTestId('scanner-ai-evidence-review');
  await panel.getByRole('button', { name: 'AI 근거 검토', exact: true }).click();
  await expect(panel.getByRole('alert')).toContainText('AI 검토를 받지 못했습니다.');
  await expect(panel).not.toContainText('공개 근거를 검토했으며 수익성은 확인되지 않았습니다.');
});

test('switching the selected market cancels a late AI review and never shows it for another signal', async ({ page }) => {
  await installBaseMocks(page, []); await installAiReviewSession(page);
  await page.route('**/api/market/scan**', route => {
    const us = new URL(route.request().url()).searchParams.get('market') === 'US';
    return fulfill(route, scannerResponse(us ? { market: 'US', symbol: 'AAPL', name: 'Apple' } : {}));
  });
  let started = false;
  await page.route('**/api/market/scan/ai-review', async route => {
    started = true; const body = route.request().postDataJSON();
    await new Promise(r => setTimeout(r, 1000));
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(aiReviewResponse(body.signalId, body.evidenceKey)) }).catch(() => {});
  });
  await page.setViewportSize({ width: 390, height: 844 }); await page.goto('/__phase11-technical-workspace-e2e');
  await page.getByRole('button', { name: /^삼성전자 005930 · KR · STOCK$/ }).click();
  const sheet = page.getByTestId('scanner-mobile-sheet');
  await sheet.getByRole('button', { name: 'AI 근거 검토', exact: true }).click();
  await expect.poll(() => started).toBe(true);
  await sheet.getByRole('button', { name: 'Signal Detail 닫기' }).click();
  await page.getByRole('region', { name: '검색 시장' }).getByRole('tab', { name: /^미국주식/ }).click();
  await page.getByRole('button', { name: /^Apple AAPL · US · STOCK$/ }).click();
  await page.waitForTimeout(1100);
  await expect(sheet.getByTestId('scanner-ai-evidence-review')).not.toContainText('공개 근거를 검토했으며 수익성은 확인되지 않았습니다.');
});

type ResponseOptions = {
  market?: string;
  assetClass?: 'stock' | 'coin_spot' | 'coin_futures';
  symbol?: string;
  name?: string;
  timeframe?: string;
  partial?: boolean;
  failure?: boolean;
  generatedAt?: string;
};

function scannerResponse(options: ResponseOptions = {}) {
  const market = options.market ?? 'KR';
  const assetClass = options.assetClass ?? 'stock';
  const symbol = options.symbol ?? '005930';
  const name = options.name ?? '삼성전자';
  const timeframe = options.timeframe ?? '1D';
  const partial = options.partial ?? false;
  const card = {
    signalId: `signal:${market}:${symbol}:${timeframe}`,
    aiReviewEvidenceKey: 'a'.repeat(64),
    assetClass,
    market,
    exchange: assetClass === 'coin_spot' ? 'UPBIT' : assetClass === 'coin_futures' ? 'BITGET' : 'KRX',
    symbol,
    name,
    currency: assetClass === 'coin_spot' ? 'KRW' : assetClass === 'coin_futures' ? 'USDT' : market === 'US' ? 'USD' : 'KRW',
    assetType: assetClass === 'stock' ? 'STOCK' : assetClass === 'coin_spot' ? 'CRYPTO_SPOT' : 'CRYPTO_FUTURES',
    listingStatus: 'LISTED',
    price: assetClass === 'coin_spot' ? 100_000_000 : assetClass === 'coin_futures' ? 70_000 : 75_000,
    changePercent: 1.25,
    direction: assetClass === 'coin_futures' ? 'SHORT' : 'LONG',
    action: assetClass === 'coin_futures' ? 'SHORT' : 'BUY',
    signalState: 'WATCHING',
    score: 82,
    confidence: 78,
    dataCompleteness: partial ? 70 : 92,
    riskScore: 24,
    riskLevel: 'LOW',
    liquidity: 1_000_000_000,
    volume: 100_000,
    tradingValue: 7_500_000_000,
    spreadPercent: 0.05,
    volatilityPercent: 1.4,
    matched: ['추세 일치', '유동성·거래대금'],
    notMatched: [],
    unverified: partial ? ['뉴스·공시'] : [],
    evidence: [{
      key: 'trend',
      label: '추세 일치',
      status: 'matched',
      source: 'public-candles',
      observedAt: '2026-08-05T00:00:00.000Z',
      reasons: ['실제 공개 캔들로 추세를 확인했습니다.'],
    }],
    pricePlan: {
      entryZone: { from: 74_000, to: 75_000 },
      invalidation: 70_000,
      stopLoss: 70_000,
      targets: [82_000, 86_000],
      riskReward: 1.6,
    },
    dataState: partial ? 'partial' : 'complete',
    dataSources: assetClass === 'coin_spot'
      ? ['upbit-public-ticker', 'upbit-public-candles']
      : assetClass === 'coin_futures'
        ? ['bitget-public-ticker', 'bitget-public-candles']
        : ['market-quote', 'market-candles'],
    observedAt: '2026-08-05T00:00:00.000Z',
    expiresAt: '2026-08-05T03:00:00.000Z',
    strongSignalEligible: false,
    warnings: [
      ...(partial ? ['일부 데이터 미확인'] : []),
      ...(assetClass === 'coin_spot'
        ? ['현물 Scanner에는 숏·레버리지를 적용하지 않습니다.']
        : []),
    ],
    dataQuality: { state: partial ? 'DEGRADED' : 'TRUSTED', score: partial ? 70 : 96, strongSignalAllowed: !partial, issues: [] },
    aiValidation: { status: 'PASS', provider: 'fixture-validator', counterEvidence: [], missingData: partial ? ['뉴스·공시'] : [], risks: partial ? ['일부 데이터 미확인'] : [], explanation: '공개 데이터 근거만 검증했습니다.' },
  };
  return {
    ok: true,
    requestId: `request:${market}:${symbol}:${timeframe}`,
    assetClass,
    market,
    timeframe,
    cards: [card],
    alerts: [],
    failures: options.failure
      ? [{ symbol: 'FAILED', reason: 'provider_error', message: 'fixture provider error' }]
      : [],
    execution: {
      requestedCount: options.failure ? 2 : 1,
      startedCount: options.failure ? 2 : 1,
      completedCount: 1,
      excludedCount: 0,
      providerErrorCount: options.failure ? 1 : 0,
      timeoutCount: 0,
      partial,
      timedOut: false,
      cancelled: false,
      duplicate: false,
      elapsedMs: 25,
      deadlineMs: 12_000,
      itemTimeoutMs: 3_500,
      maxConcurrency: 1,
      providerAcceptedCount: 1,
      dataSuccessCount: 1,
      insufficientDataCount: 0,
      filteredByStrategyCount: 0,
      hardFilterRejectedCount: 0,
      finalDisplayedCount: 1,
    },
    universe: {
      totalCount: options.failure ? 2 : 1,
      cursor: 0,
      nextCursor: null,
      source: assetClass === 'coin_spot'
        ? 'upbit-public'
        : assetClass === 'coin_futures'
          ? 'bitget-public'
          : market === 'US'
            ? 'finnhub-symbol-master'
            : 'krx-symbol-master',
      partial,
      stale: false,
      listingStatusCoverage: 'listed-or-unknown',
    },
    dataState: partial ? 'partial' : 'complete',
    outcome: 'CANDIDATES_AVAILABLE',
    message: partial ? '공개 공급자 일부 지연 결과입니다.' : '공개 데이터 분석을 완료했습니다.',
    generatedAt: options.generatedAt ?? '2026-08-05T00:00:00.000Z',
    orderSubmitted: false,
    exchangeRequestSent: false,
  };
}

function validZeroScannerResponse() {
  const response = scannerResponse();
  response.cards = [];
  response.execution.requestedCount = 80;
  response.execution.startedCount = 80;
  response.execution.completedCount = 80;
  response.execution.excludedCount = 80;
  response.execution.providerAcceptedCount = 80;
  response.execution.dataSuccessCount = 80;
  response.execution.insufficientDataCount = 0;
  response.execution.filteredByStrategyCount = 0;
  response.execution.finalDisplayedCount = 0;
  response.universe.totalCount = 80;
  response.universe.source = 'krx-symbol-master+public-market-provider';
  response.outcome = 'VALID_ZERO_SIGNAL';
  response.message = '공개 공급자 80종목 분석 완료 · 현재 신호 없음';
  return response;
}

async function fulfill(route: Route, payload: unknown, delayMs = 0) {
  if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
  // A successful fixture must describe the requested timeframe, just like
  // the real API. Identity-mismatch tests use route.fulfill directly.
  if (typeof payload === 'object' && payload !== null && 'ok' in payload && payload.ok === true) {
    payload = { ...payload, timeframe: new URL(route.request().url()).searchParams.get('timeframe') ?? '1D' };
  }
  await route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify(payload),
  }).catch(() => undefined);
}

async function installBaseMocks(page: Page, unexpectedHttp: string[]) {
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.includes('/chart')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          ticker: '005930',
          timeframe: '1D',
          provider: 'fixture',
          fetchedAt: '2026-08-05T00:00:00.000Z',
          candles: [],
        }),
      });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  page.on('response', (response) => {
    if (response.status() >= 400 && ![401, 403, 409, 429, 502].includes(response.status())) {
      unexpectedHttp.push(`${response.status()} ${response.url()}`);
    }
  });
}

for (const [width, height] of [[320, 760], [360, 800], [390, 844], [412, 915], [430, 932]] as const) {
  test(`signal scanner is usable without overflow or order requests at ${width}x${height}`, async ({ page }) => {
    const forbidden: string[] = [];
    const unexpectedHttp: string[] = [];
    const consoleErrors: string[] = [];
    const pageErrors: string[] = [];
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (forbiddenRequest.test(path)) forbidden.push(path);
    });
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text());
    });
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await installBaseMocks(page, unexpectedHttp);
    await page.route('**/api/market/scan**', (route) => fulfill(route, scannerResponse()));

    await page.setViewportSize({ width, height });
    await page.goto('/__phase11-technical-workspace-e2e');
    await expect(page.getByRole('heading', { name: 'AI 검색기', level: 1 })).toBeVisible();
    await expect(page.getByRole('region', { name: '검색 시장' }).getByRole('tab', { name: /^국내주식/ })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('button', { name: /^삼성전자 005930 · KR · STOCK$/ })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    const scrollBoundary = await page.locator('main').evaluate((main) => {
      const parentScrollers: string[] = [];
      let parent = main.parentElement;
      while (parent) {
        const style = getComputedStyle(parent);
        if (/(auto|scroll)/.test(style.overflowY) && parent.scrollHeight > parent.clientHeight + 1) parentScrollers.push(parent.tagName);
        parent = parent.parentElement;
      }
      return { mainScrollable: main.scrollHeight > main.clientHeight, parentScrollers };
    });
    expect(scrollBoundary.parentScrollers).toEqual([]);
    const touchTargets = await page.getByTestId('scanner-master-list').locator('button').evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().height));
    expect(touchTargets.every((height) => height >= 44)).toBe(true);
    await page.getByRole('button', { name: /^삼성전자 005930 · KR · STOCK$/ }).click();
    const mobileSheet = page.getByTestId('scanner-mobile-sheet');
    await expect(mobileSheet).toBeVisible();
    expect(await mobileSheet.evaluate((sheet) => sheet.scrollWidth <= sheet.clientWidth + 1)).toBe(true);
    const sheetTargets = await mobileSheet.locator('button').evaluateAll((buttons) => buttons.map((button) => button.getBoundingClientRect().height));
    expect(sheetTargets.every((height) => height >= 44)).toBe(true);
    const nav = page.getByRole('navigation', { name: '주요 메뉴' });
    await expect(nav).toBeVisible();
    const layers = await Promise.all([
      mobileSheet.evaluate((node) => Number(getComputedStyle(node).zIndex)),
      nav.evaluate((node) => Number(getComputedStyle(node).zIndex)),
    ]);
    expect(layers[0]).toBeGreaterThan(layers[1]);
    await mobileSheet.getByRole('button', { name: 'Signal Detail 닫기' }).click();
    await expect(mobileSheet).toBeHidden();
    expect(forbidden).toEqual([]);
    expect(unexpectedHttp).toEqual([]);
    expect(consoleErrors).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
}

test('signal click explains why, preserves PricePlan, and exposes only safe continuation actions', async ({ page }) => {
  const forbidden: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (request.method() !== 'GET' && forbiddenRequest.test(url.pathname)) forbidden.push(`${request.method()} ${url.pathname}`);
  });
  await installBaseMocks(page, []);
  await page.route('**/api/market/scan**', (route) => fulfill(route, scannerResponse()));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/__phase11-technical-workspace-e2e');
  await page.getByRole('button', { name: /^삼성전자 005930 · KR · STOCK$/ }).click();
  const detail = page.getByTestId('scanner-mobile-sheet').getByTestId('signal-detail');
  await expect(detail).toBeVisible();
  await expect(detail).toContainText('왜 이 신호인가');
  await expect(detail).toContainText('실제 공개 캔들로 추세를 확인했습니다.');
  await expect(detail).toContainText('74,000~75,000');
  await expect(detail).toContainText('서버 계획');
  await expect(detail).toContainText('public-candles');
  await detail.getByRole('button', { name: '주문 준비 열기' }).click();
  await expect(detail.getByTestId('order-preparation')).toContainText('실행 아님');
  await expect(detail.getByTestId('order-preparation')).toContainText(/검색·분석 전용|승인 대기 등록/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  expect(forbidden).toEqual([]);
});

test('all four markets continue from canonical signal identity to AI Chart with zero order mutations', async ({ page }) => {
  const mutations: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() !== 'GET' && forbiddenRequest.test(path)) mutations.push(`${request.method()} ${path}`);
  });
  await installBaseMocks(page, []);
  await page.route('**/api/market/scan**', (route) => {
    const market = new URL(route.request().url()).searchParams.get('market') === 'US' ? 'US' : 'KR';
    return fulfill(route, scannerResponse({ market, symbol: market === 'US' ? 'AAPL' : '005930', name: market === 'US' ? 'Apple' : '삼성전자' }));
  });
  await page.route('**/api/scanner/crypto/spot**', (route) => fulfill(route, scannerResponse({ market: 'UPBIT_KRW', assetClass: 'coin_spot', symbol: 'BTC', name: '비트코인', timeframe: '5m' })));
  await page.route('**/api/scanner/crypto/futures**', (route) => fulfill(route, scannerResponse({ market: 'BITGET_USDT_FUTURES', assetClass: 'coin_futures', symbol: 'BTCUSDT', name: 'BTCUSDT', timeframe: '5m' })));

  const cases = [
    { market: /^국내주식/, card: /^삼성전자 005930/, url: /market=KR.*symbol=005930/ },
    { market: /^미국주식/, card: /^Apple AAPL/, url: /market=US.*symbol=AAPL/ },
    { market: /^코인현물/, card: /^비트코인 BTC/, url: /market=UPBIT.*symbol=BTC/ },
    { market: /^코인선물/, card: /^BTCUSDT · 코인 선물 · BITGET$/, url: /market=BITGET.*symbol=BTCUSDT/ },
  ];
  for (const item of cases) {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/__phase11-technical-workspace-e2e');
    await page.getByRole('region', { name: '검색 시장' }).getByRole('tab', { name: item.market }).click();
    await page.getByRole('button', { name: item.card }).click();
    const detail = page.getByTestId('scanner-mobile-sheet').getByTestId('signal-detail');
    await expect(detail).toBeVisible();
    await detail.getByRole('button', { name: 'AI 차트 분석기에서 보기' }).click();
    await expect(page).toHaveURL(item.url);
  }
  expect(mutations).toEqual([]);
});

test('actual-provider semantics with zero signals remains a valid flow fixture', async ({ page }) => {
  await installBaseMocks(page, []);
  await page.route('**/api/market/scan**', (route) => fulfill(route, validZeroScannerResponse()));
  await page.goto('/__phase11-technical-workspace-e2e');
  await expect(page.getByTestId('scanner-zero-outcome')).toContainText('현재 조건에 맞는 신호 없음');
  await expect(page.getByTestId('scanner-zero-outcome')).toContainText('공급자 데이터와 분석은 정상');
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('blocked empty data is not displayed as a verified no-signal result', async ({ page }) => {
  await installBaseMocks(page, []);
  await page.route('**/api/market/scan**', route => {
    const response = validZeroScannerResponse();
    return fulfill(route, { ...response, dataState: 'untrusted', outcome: 'DATA_QUALITY_REJECT',
      message: '상위 시간봉 검증 실패 · 정상 검색 결과가 아닙니다.' });
  });
  await page.goto('/__phase11-technical-workspace-e2e');
  await expect(page.getByTestId('scanner-zero-outcome')).toContainText('데이터 품질 기준 미통과');
  await expect(page.getByTestId('scanner-zero-outcome')).not.toContainText('공급자 데이터와 분석은 정상');
});

test('a failed market switch never shows the previous market cards or treats them as partial results', async ({ page }) => {
  await installBaseMocks(page, []);
  await page.route('**/api/market/scan**', async (route) => {
    if (new URL(route.request().url()).searchParams.get('market') === 'US') {
      return route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'PROVIDER_UNAVAILABLE' }) });
    }
    return fulfill(route, scannerResponse());
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/__phase11-technical-workspace-e2e');
  await expect(page.getByRole('button', { name: /^삼성전자 005930/ })).toBeVisible();
  await page.getByRole('region', { name: '검색 시장' }).getByRole('tab', { name: /^미국주식/ }).click();
  await expect(page.getByRole('button', { name: /^삼성전자 005930/ })).toHaveCount(0);
  await expect(page.getByRole('alert')).toBeVisible();
});

test('latest timeframe response wins and all four public markets remain separated', async ({ page }) => {
  const requests: string[] = [];
  const forbidden: string[] = [];
  const unexpectedHttp: string[] = [];
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (forbiddenRequest.test(url.pathname)) forbidden.push(url.pathname);
    if (url.pathname.includes('/api/market/scan') || url.pathname.includes('/api/scanner/crypto/')) {
      requests.push(`${url.pathname}?${url.searchParams.toString()}`);
    }
  });
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await installBaseMocks(page, unexpectedHttp);
  await page.route('**/api/market/scan**', async (route) => {
    const url = new URL(route.request().url());
    const timeframe = url.searchParams.get('timeframe') ?? '1D';
    const market = url.searchParams.get('market') === 'US' ? 'US' : 'KR';
    const delayed = timeframe === '5m' && market === 'KR';
    await fulfill(route, scannerResponse({
      market,
      timeframe,
      symbol: delayed ? 'OLD5M' : market === 'US' ? 'AAPL' : timeframe === '4H' ? 'LATEST4H' : 'BASE1D',
      name: delayed ? '이전 5분 응답' : market === 'US' ? 'Apple' : timeframe === '4H' ? '최신 4시간 응답' : '기준 일봉 응답',
    }), delayed ? 600 : 10);
  });
  await page.route('**/api/scanner/crypto/spot**', (route) => fulfill(route, scannerResponse({
    market: 'UPBIT_KRW',
    assetClass: 'coin_spot',
    symbol: 'BTC',
    name: '비트코인',
    timeframe: '3m',
  })));
  await page.route('**/api/scanner/crypto/futures**', (route) => fulfill(route, scannerResponse({
    market: 'BITGET_USDT_FUTURES',
    assetClass: 'coin_futures',
    symbol: 'BTCUSDT',
    name: 'BTCUSDT',
    timeframe: '3m',
  })));

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto('/__phase11-technical-workspace-e2e');
  // 시간봉은 투자 스타일 프로필이 자동 결정한다(단타 5m · 스윙 4H · 장기 1D).
  await page.getByRole('region', { name: '검색 전략' }).getByRole('button', { name: '스윙', exact: true }).click();
  await expect(page.getByRole('button', { name: /^최신 4시간 응답 LATEST4H · KR · STOCK$/ })).toBeVisible();
  await page.waitForTimeout(900);
  await expect(page.getByText('이전 5분 응답', { exact: true })).toHaveCount(0);

  const marketSelector = page.getByRole('region', { name: '검색 시장' });
  await marketSelector.getByRole('tab', { name: /^미국주식/ }).click();
  await expect(page.getByText('Apple', { exact: true })).toBeVisible();
  await marketSelector.getByRole('tab', { name: /^코인현물/ }).click();
  await expect(page.getByText('비트코인', { exact: true })).toBeVisible();
  await expect(page.getByTestId('scanner-market-signal-guide')).toContainText('현물 Scanner에는 숏·레버리지를 적용하지 않습니다');
  await marketSelector.getByRole('tab', { name: /^코인선물/ }).click();
  await expect(page.getByText('BTCUSDT', { exact: true }).first()).toBeVisible();

  expect(requests.some((item) => item.includes('market=KR'))).toBe(true);
  expect(requests.some((item) => item.includes('market=US'))).toBe(true);
  expect(requests.some((item) => item.includes('/api/scanner/crypto/spot'))).toBe(true);
  expect(requests.some((item) => item.includes('/api/scanner/crypto/futures'))).toBe(true);
  for (const request of requests) {
    const url = new URL(request, 'https://scanner.test');
    expect(['scalping', 'swing']).toContain(url.searchParams.get('strategy'));
  }
  expect(requests.some((item) => item.includes('strategy=swing') && item.includes('timeframe=4H'))).toBe(true);
  expect(forbidden).toEqual([]);
  expect(unexpectedHttp).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test('partial data and provider failure are distinguished without fake success', async ({ page }) => {
  const unexpectedHttp: string[] = [];
  let mode: 'partial' | 'error' = 'partial';
  await installBaseMocks(page, unexpectedHttp);
  await page.route('**/api/market/scan**', async (route) => {
    if (mode === 'error') {
      await route.fulfill({
        status: 502,
        contentType: 'application/json',
        body: JSON.stringify({
          ok: false,
          error: 'SCAN_PROVIDER_ERROR',
          cards: [],
          alerts: [],
          orderSubmitted: false,
          exchangeRequestSent: false,
        }),
      });
      return;
    }
    await fulfill(route, scannerResponse({ partial: true, failure: true }));
  });

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/__phase11-technical-workspace-e2e');
  await expect(page.getByTestId('scanner-partial')).toContainText('공개 공급자 일부 지연 결과입니다.');

  mode = 'error';
  // 같은 화면 재조회는 15초 스로틀이므로 시장 전환으로 새 오류 응답(502)을 유도한다.
  await page.getByRole('region', { name: '검색 시장' }).getByRole('tab', { name: /^미국주식/ }).click();
  await expect(page.getByRole('alert')).toContainText('시장데이터 공급자 응답이 불안정합니다', { timeout: 20_000 });
  expect(unexpectedHttp).toEqual([]);
});

test('scanner lifecycle: refresh, normalization, monotonic guard, and isolation', async ({ page }) => {
  test.setTimeout(75_000);
  await installBaseMocks(page, []);

  let handler: (route: Route) => Promise<void> = async (route) => {
    await fulfill(route, scannerResponse({ generatedAt: '2026-08-05T00:00:00.000Z' }));
  };
  await page.route('**/api/market/scan**', (route) => handler(route));

  await page.goto('/__phase11-technical-workspace-e2e');
  await expect(page.getByRole('button', { name: /^삼성전자 005930 · KR · STOCK$/ })).toBeVisible();

  // 현재 UI는 별도 새로고침 버튼 대신 가시성 복귀 시 재조회한다(15초 스로틀).
  const refreshAfterThrottle = async () => {
    await page.waitForTimeout(15_300);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  };

  handler = async (route) => {
    const res = scannerResponse({ generatedAt: '2026-08-05T01:00:00.000Z' });
    const card = res.cards[0];
    res.cards = [card, { ...card, signalId: 'dup' }];
    await fulfill(route, res);
  };
  await refreshAfterThrottle();
  await expect(page.getByRole('button', { name: /^삼성전자 005930 · KR · STOCK$/ })).toHaveCount(1);

  handler = async (route) => {
    await fulfill(route, scannerResponse({ generatedAt: '2026-08-05T00:30:00.000Z', symbol: 'NEW', name: '새종목' }));
  };
  await refreshAfterThrottle();
  await expect(page.getByText('새종목', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^삼성전자 005930 · KR · STOCK$/ })).toHaveCount(1);
});

test('scanner automatic polling refreshes ranking, membership, dedupe, and freshness without user action', async ({ page }) => {
  test.setTimeout(150_000);
  const forbidden: string[] = [];
  const unexpectedHttp: string[] = [];
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (forbiddenRequest.test(path)) forbidden.push(path);
  });
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await installBaseMocks(page, unexpectedHttp);

  const card = (symbol: string, name: string, score: number) => ({
    ...scannerResponse({ symbol, name }).cards[0],
    signalId: `signal:KR:${symbol}:1D`,
    symbol,
    name,
    score,
  });
  const response = (generatedAt: string, cards: ReturnType<typeof card>[]) => {
    const payload = scannerResponse({
      generatedAt,
      symbol: cards[0]?.symbol ?? 'NONE',
      name: cards[0]?.name ?? '없음',
    });
    payload.cards = cards;
    payload.execution.requestedCount = cards.length;
    payload.execution.startedCount = cards.length;
    payload.execution.completedCount = cards.length;
    payload.execution.maxConcurrency = Math.max(1, cards.length);
    payload.universe.totalCount = cards.length;
    return payload;
  };

  const snapshots = [
    response('2026-08-05T00:00:00.000Z', [
      card('AAA', '알파', 90),
      card('BBB', '베타', 80),
    ]),
    response('2026-08-05T00:00:30.000Z', [
      card('BBB', '베타', 95),
      card('CCC', '감마', 85),
      { ...card('CCC', '감마', 85), signalId: 'signal:KR:CCC:1D:duplicate' },
      card('AAA', '알파', 70),
    ]),
    response('2026-08-05T00:01:00.000Z', [
      card('BBB', '베타', 96),
    ]),
    response('2026-08-05T00:00:45.000Z', [
      card('STALE', '오래된스냅샷', 99),
    ]),
  ];
  let scanCalls = 0;
  await page.route('**/api/market/scan**', async (route) => {
    const index = Math.min(scanCalls, snapshots.length - 1);
    scanCalls += 1;
    await fulfill(route, snapshots[index]);
  });

  await page.goto('/__phase11-technical-workspace-e2e');
  const scanner = page.locator('main', { has: page.getByTestId('scanner-market-selector') });
  await expect(scanner.getByText('알파', { exact: true })).toBeVisible();
  await expect(scanner.getByText('베타', { exact: true })).toBeVisible();

  const activeNames = async () => scanner.locator('article button[type="button"] > p:first-child').evaluateAll((nodes) =>
    nodes.map((node) => node.textContent?.trim() ?? '').filter(Boolean),
  );
  await expect.poll(activeNames).toEqual(['알파', '베타']);

  // 현재 UI는 60초 주기 자동 갱신과 가시성 복귀(15초 스로틀) 시 재조회를 함께 사용한다.
  const refreshAfterThrottle = async () => {
    await page.waitForTimeout(15_300);
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  };
  const baseCalls = scanCalls;

  await refreshAfterThrottle();
  await expect.poll(() => scanCalls).toBeGreaterThanOrEqual(baseCalls + 1);
  await expect(scanner.getByText('감마', { exact: true })).toHaveCount(1);
  await expect.poll(activeNames).toEqual(['베타', '감마', '알파']);

  await refreshAfterThrottle();
  await expect.poll(() => scanCalls).toBeGreaterThanOrEqual(baseCalls + 2);
  await expect(scanner.getByText('베타', { exact: true })).toBeVisible();
  await expect(scanner.getByText('알파', { exact: true })).toHaveCount(0);
  await expect(scanner.getByText('감마', { exact: true })).toHaveCount(0);
  await expect.poll(activeNames).toEqual(['베타']);

  await refreshAfterThrottle();
  await expect.poll(() => scanCalls).toBeGreaterThanOrEqual(baseCalls + 3);
  await expect(scanner.getByText('오래된스냅샷', { exact: true })).toHaveCount(0);
  await expect.poll(activeNames).toEqual(['베타']);
  expect(forbidden).toEqual([]);
  expect(unexpectedHttp).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test('scanner requestKey resets generatedAt freshness across real market and strategy timeframe contexts', async ({ page }) => {
  const unexpectedHttp: string[] = [];
  await installBaseMocks(page, unexpectedHttp);
  await page.route('**/api/market/scan**', async (route) => {
    const url = new URL(route.request().url());
    const market = url.searchParams.get('market') === 'US' ? 'US' : 'KR';
    const timeframe = url.searchParams.get('timeframe') ?? '4H';
    if (market === 'KR') {
      await fulfill(route, scannerResponse({ market: 'KR', timeframe, symbol: 'KRNEW', name: 'KR 최신 기준', generatedAt: '2026-08-05T10:00:00.000Z' }));
      return;
    }
    if (timeframe === '5m') {
      await fulfill(route, scannerResponse({ market: 'US', timeframe, symbol: 'US5M', name: 'US 5분 컨텍스트', generatedAt: '2026-08-05T09:00:00.000Z' }));
      return;
    }
    await fulfill(route, scannerResponse({ market: 'US', timeframe, symbol: 'US4H', name: 'US 4시간 컨텍스트', generatedAt: '2026-08-05T08:00:00.000Z' }));
  });

  await page.goto('/__phase11-technical-workspace-e2e');
  await expect(page.getByText('KR 최신 기준', { exact: true })).toBeVisible();
  const marketSelector = page.getByRole('region', { name: '검색 시장' });
  const strategySelector = page.getByRole('region', { name: '검색 전략' });
  await marketSelector.getByRole('tab', { name: /^미국주식/ }).click();
  await expect(page.getByText('US 4시간 컨텍스트', { exact: true })).toBeVisible();
  await expect(page.getByText(/스윙 · 4H ·/)).toBeVisible();
  // 시간봉 선택기는 투자 스타일 프로필로 대체됐다(단타 5m · 스윙 4H).
  await strategySelector.getByRole('button', { name: '단타', exact: true }).click();
  await expect(page.getByText('US 5분 컨텍스트', { exact: true })).toBeVisible();
  await expect(page.getByText(/단타 · 5m ·/)).toBeVisible();
  expect(unexpectedHttp).toEqual([]);
});

test('scanner market and timeframe race keeps the newest context when an older request responds late', async ({ page }) => {
  const unexpectedHttp: string[] = [];
  const requests: string[] = [];
  await installBaseMocks(page, unexpectedHttp);
  await page.route('**/api/market/scan**', async (route) => {
    const url = new URL(route.request().url());
    const market = url.searchParams.get('market') === 'US' ? 'US' : 'KR';
    const timeframe = url.searchParams.get('timeframe') ?? '4H';
    requests.push(`${market}:${timeframe}`);
    if (market === 'US' && timeframe === '4H') {
      await fulfill(route, scannerResponse({ market, timeframe, symbol: 'LATEUS4H', name: '늦은 US 4시간', generatedAt: '2026-08-05T12:00:00.000Z' }), 700);
      return;
    }
    if (market === 'US' && timeframe === '5m') {
      await fulfill(route, scannerResponse({ market, timeframe, symbol: 'CURRENTUS5M', name: '현재 US 5분', generatedAt: '2026-08-05T11:00:00.000Z' }), 10);
      return;
    }
    await fulfill(route, scannerResponse({ market: 'KR', timeframe, symbol: 'BASEKR', name: '기준 KR', generatedAt: '2026-08-05T10:00:00.000Z' }), 10);
  });

  await page.goto('/__phase11-technical-workspace-e2e');
  await expect(page.getByText('기준 KR', { exact: true })).toBeVisible();
  const marketSelector = page.getByRole('region', { name: '검색 시장' });
  const strategySelector = page.getByRole('region', { name: '검색 전략' });
  await marketSelector.getByRole('tab', { name: /^미국주식/ }).click();
  // 4H 응답(지연)보다 단타 5m 응답(빠름)이 먼저 도착해도 최신 컨텍스트가 유지돼야 한다.
  await strategySelector.getByRole('button', { name: '단타', exact: true }).click();
  await expect(page.getByText('현재 US 5분', { exact: true })).toBeVisible();
  await page.waitForTimeout(800);
  await expect(page.getByText('늦은 US 4시간', { exact: true })).toHaveCount(0);
  await expect(marketSelector.getByRole('tab', { name: /^미국주식/ })).toHaveAttribute('aria-selected', 'true');
  await expect(strategySelector.getByRole('button', { name: '단타', exact: true })).toHaveAttribute('aria-pressed', 'true');
  expect(requests).toContain('US:4H');
  expect(requests).toContain('US:5m');
  expect(unexpectedHttp).toEqual([]);
});
