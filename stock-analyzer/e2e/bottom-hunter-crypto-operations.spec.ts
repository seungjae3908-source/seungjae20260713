import { expect, test, type Page, type Route } from '@playwright/test';

const USER = '99999999-9999-4999-8999-999999999999';
const AUTH_KEY = 'sb-127-auth-token';
const NOW = '2026-12-27T02:30:00.000+09:00';
const SECRET_CHAT_ID = 'crypto-secret-chat-room-should-not-render';

function fulfill(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: 'application/json; charset=utf-8', body: JSON.stringify(body) });
}

async function installAdmin(page: Page, calls: { bottomHunterPosts: string[]; forbiddenMutations: string[]; cryptoGets: string[] }) {
  await page.addInitScript(({ authKey, user, now }) => {
    const encode = (value: Record<string, unknown>) => btoa(JSON.stringify(value))
      .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
    const expiresAt = 4_102_444_800;
    localStorage.setItem(authKey, JSON.stringify({
      access_token: `${encode({ alg: 'none', typ: 'JWT' })}.${encode({ sub: user, role: 'authenticated', exp: expiresAt })}.e2e`,
      refresh_token: 'bottom-hunter-crypto-refresh',
      expires_in: 3600,
      expires_at: expiresAt,
      token_type: 'bearer',
      user: {
        id: user, aud: 'authenticated', role: 'authenticated',
        email: 'bottom-hunter-crypto@accounts.invalid',
        app_metadata: { provider: 'email', providers: ['email'] },
        user_metadata: { display_name: '코인 운영자' },
        identities: [], created_at: now,
      },
    }));
  }, { authKey: AUTH_KEY, user: USER, now: NOW });

  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() !== 'GET' && path.startsWith('/api/bottom-hunter')) calls.bottomHunterPosts.push(`${request.method()} ${path}`);
    if (request.method() === 'GET' && path.startsWith('/api/bottom-hunter/crypto')) calls.cryptoGets.push(path);
    if (/\/(?:order|orders|cancel|transfer|withdraw|deposit)(?:\/|$)/i.test(path) && request.method() !== 'GET') {
      calls.forbiddenMutations.push(`${request.method()} ${path}`);
    }
  });

  await page.route('**/__e2e-supabase/**', async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.endsWith('/rest/v1/profiles')) {
      return fulfill(route, {
        id: USER, login_name: 'crypto-operator', display_name: '코인 운영자', role: 'admin',
        status: 'approved', membership_level: 'admin', is_active: true,
        permissions_updated_at: NOW, updated_at: NOW,
      });
    }
    if (pathname.endsWith('/auth/v1/user')) {
      return fulfill(route, {
        id: USER, aud: 'authenticated', role: 'authenticated', email: 'bottom-hunter-crypto@accounts.invalid',
        app_metadata: { provider: 'email', providers: ['email'] }, user_metadata: { display_name: '코인 운영자' },
        identities: [], created_at: NOW,
      });
    }
    return fulfill(route, { ok: true });
  });
}

const signal = {
  signal_id: 'CU:SPOT:KRW-TESTA:TYPE_A:1798307900000',
  strategy_type: 'TYPE_A',
  strategy_version: 'CU-TYPEA-v1.0-CU-P0-2026-12-27',
  symbol: 'KRW-TESTA', name: '테스트코인', direction: 'LONG',
  detected_at_kst: '2026-12-27T02:15:00+09:00', detected_at: '2026-12-26T17:15:00.000Z',
  reference_price: 75.1, score: 87,
  required_results: [{ id: 'A1', status: 'T' }, { id: 'A2', status: 'T' }],
  confirm_results: [{ id: 'A14', status: 'T' }],
  data_completeness: { status: 'COMPLETE' },
  invalidation_price: 73.27,
};

const position = {
  position_id: 'pos-1', market: 'SPOT', strategy_type: 'TYPE_A', symbol: 'KRW-TESTA', side: 'LONG',
  entry_price: 75.1, qty: 13.3, leverage: 1, margin: 1000000, stop_loss: 73.27, take_profit: 78.75,
  liquidation_price: null, unrealized_pnl: 120.5, unrealized_pct: 0.12, mfe_pct: 0.8, mae_pct: -0.3, funding_paid: 0,
};

const trade = {
  trade_id: 'trd-1', market: 'SPOT', strategy_type: 'TYPE_A', symbol: 'KRW-TESTA', side: 'LONG',
  entry_price: 75.1, exit_price: 78.75, exit_reason: 'TAKE_PROFIT', gross_pnl: 485.0,
  fee_entry: 1.1, fee_exit: 1.2, funding: 0, slippage_cost: 0.9, net_pnl: 480.8, holding_minutes: 95,
};

test('바닥헌터 /hunter 코인 영역: 9탭·모의계좌 분리·전략 A/B 비합산·데이터 UNKNOWN·텔레그램 비밀값 미노출(쓰기 요청 0건)', async ({ page }) => {
  const calls = { bottomHunterPosts: [] as string[], forbiddenMutations: [] as string[], cryptoGets: [] as string[] };
  await installAdmin(page, calls);

  await page.route('**/api/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const pathname = url.pathname;
    if (request.method() !== 'GET') return fulfill(route, { ok: false, error: 'E2E_READ_ONLY' }, 403);

    // 기존 /hunter 화면(ULTIMATE 2.0) 최소 응답
    if (pathname === '/api/bottom-hunter/overview') {
      return fulfill(route, {
        generatedAt: NOW, targetHitNote: '목표 도달률: NOT_AVAILABLE',
        telegram: { sendingEnabled: false, watchSendingEnabled: false },
        scheduler: { state: null, locked: false },
        lanes: {}, recentDeliveries: [],
      });
    }
    if (pathname === '/api/bottom-hunter/status') {
      return fulfill(route, {
        dataStatus: 'ALL_LANES_SCANNED', lastScanAtKst: '2026-12-27T02:00:00+09:00',
        lanes: {
          KR: { lane: 'KR', label: '한국 주식', state_counts: { EARLY: 1, CONFIRM: 0, WATCH: 0 } },
          US: { lane: 'US', label: '미국 주식', state_counts: { EARLY: 0, CONFIRM: 1, WATCH: 0 } },
          SPOT: { lane: 'SPOT', label: '업비트 현물', state_counts: { EARLY: 0, CONFIRM: 0, WATCH: 0 } },
          FUTURES: { lane: 'FUTURES', label: '비트겟 선물', state_counts: { EARLY: 0, CONFIRM: 0, WATCH: 0 } },
        },
        candidates: [], incompleteLanes: [],
      });
    }

    // 코인 전용 8개 GET
    if (pathname === '/api/bottom-hunter/crypto/overview') {
      return fulfill(route, {
        ok: true, executionAuthority: 'NONE', telegramEnabled: false, reportDueDate: '2026-12-26',
        markets: {
          SPOT: { signals: { total: 1, today: 1 } },
          FUTURES: { signals: { total: 0, today: 0 } },
        },
      });
    }
    if (pathname === '/api/bottom-hunter/crypto/signals') {
      const market = url.searchParams.get('market');
      return fulfill(route, { ok: true, executionAuthority: 'NONE', signals: market === 'SPOT' ? [signal] : [] });
    }
    if (pathname === '/api/bottom-hunter/crypto/paper') {
      return fulfill(route, {
        ok: true, paperOnly: true, executionAuthority: 'NONE',
        accounts: {
          SPOT: {
            configured: true, initial_capital: 1000000, capital_source: 'operator-explicit-setting',
            cash: 120000, equity: 100120.5, realized_pnl: 6000, unrealized_pnl: 120.5,
            fees_paid: 2.3, funding_paid: 0, slippage_cost: 0.9, open_positions: 1,
          },
          FUTURES: {
            configured: false, initial_capital: null, capital_source: null,
            cash: null, equity: null, realized_pnl: null, unrealized_pnl: null,
            fees_paid: null, funding_paid: null, slippage_cost: null, open_positions: 0,
          },
        },
        positions: [position],
      });
    }
    if (pathname === '/api/bottom-hunter/crypto/trades') {
      const market = url.searchParams.get('market');
      return fulfill(route, { ok: true, executionAuthority: 'NONE', trades: market === 'SPOT' ? [trade] : [] });
    }
    if (pathname === '/api/bottom-hunter/crypto/performance') {
      return fulfill(route, {
        ok: true, executionAuthority: 'NONE', period_splits_status: 'NOT_REGISTERED',
        note: 'TYPE A 와 TYPE B 성과는 합산하지 않습니다. 표본 부족 시 잠정치입니다.',
        by_market_strategy: {
          SPOT: {
            TYPE_A: {
              trades: 3, sample_status: 'INSUFFICIENT', statistics_verified: false, win_rate_pct: 66.67,
              payoff_ratio: 1.5, profit_factor: 3.0, profit_factor_note: null, net_pnl: 480.8,
              fees_total: 6.9, funding_total: 0, mdd_abs: 120.4, mdd_pct: 0.12, max_consecutive_losses: 1,
              avg_holding_minutes: 95,
            },
            TYPE_B: {
              trades: 0, sample_status: 'NO_TRADES', statistics_verified: false, win_rate_pct: null,
              payoff_ratio: null, profit_factor: null, profit_factor_note: 'NO_LOSSES', net_pnl: null,
              fees_total: null, funding_total: null, mdd_abs: null, mdd_pct: null, max_consecutive_losses: null,
              avg_holding_minutes: null,
            },
          },
        },
      });
    }
    if (pathname === '/api/bottom-hunter/crypto/completeness') {
      return fulfill(route, {
        ok: true, executionAuthority: 'NONE',
        liquidationData: 'UNKNOWN — Bitget 공개 REST 에 청산 데이터가 없어 0 으로 대체하지 않습니다.',
        universeMissing: { SPOT: 0, FUTURES: null },
        latestIncomplete: [],
        runs: [{ at: NOW, market: 'SPOT', dataIncomplete: 2, errors: [] }],
        note: 'UNKNOWN 은 통과로 간주하지 않습니다.',
      });
    }
    if (pathname === '/api/bottom-hunter/crypto/telegram') {
      return fulfill(route, {
        ok: true, executionAuthority: 'NONE', enabled: false,
        rooms: { SPOT: { configured: true, chatId: SECRET_CHAT_ID }, FUTURES: { configured: false } },
        deliveries: [{ at: NOW, market: 'SPOT', status: 'DRY_RUN', kind: 'SIGNAL', errorCode: null, dedupeKey: 'bottom-hunter-crypto:signal:CU:SPOT:KRW-TESTA:TYPE_A:1798307900000' }],
        reports: [{ report_id: 'SPOT:2026-12-26', at: NOW, status: 'DRY_RUN', errorCode: null }],
      });
    }
    if (pathname === '/api/bottom-hunter/crypto/universe') {
      return fulfill(route, {
        ok: true, executionAuthority: 'NONE',
        markets: {
          SPOT: { listedCount: 308, evaluatedCount: 308, passedCount: 10, excludedCount: 298, quarantinedCount: 0, missingDataCount: 0, reasonCounts: { LOW_24H_TURNOVER: 260 } },
          FUTURES: { listedCount: 927, evaluatedCount: 0, passedCount: 0, excludedCount: 0, quarantinedCount: 0, missingDataCount: 0, reasonCounts: {} },
        },
      });
    }
    return fulfill(route, { ok: true });
  });

  await page.goto('/hunter');

  // 코인 전용 영역 마운트
  const section = page.locator('section', { hasText: '코인 전용 — CRYPTO ULTIMATE' }).first();
  await expect(section).toBeVisible();
  await expect(page.getByText('모의매매 전용 · 실계좌/실주문 없음')).toBeVisible();
  await expect(page.getByText('코인 텔레그램 비활성(기본)')).toBeVisible();
  await expect(section.getByText(/최신 갱신: 2026/)).toBeVisible();

  // 9탭 라벨
  for (const label of ['바닥 반전', '눌림목 돌파', '현물 모의계좌', '선물 모의계좌', '보유 모의 포지션', '청산 내역', '전략별 성과', '데이터 완전성', '텔레그램 발송 이력']) {
    await expect(section.getByRole('button', { name: label })).toBeVisible();
  }

  // TYPE A 신호 탭(기본)
  await expect(section.getByText('CU:SPOT:KRW-TESTA:TYPE_A:1798307900000')).toBeVisible();
  await expect(section.getByText('KRW-TESTA').first()).toBeVisible();

  // TYPE B 는 독립 — TYPE A 신호가 섞이지 않는다
  await section.getByRole('button', { name: '눌림목 돌파' }).click();
  await expect(section.getByText(/TYPE B · 눌림목 돌파형 흐름이 없습니다|TYPE B · 눌림목 돌파형 신호 기록이 없습니다/)).toBeVisible();

  // 현물 모의계좌: 모의계좌 배지 + 초기 자본(운영자 설정)
  await section.getByRole('button', { name: '현물 모의계좌' }).click();
  await expect(section.getByText('모의계좌 · 실계좌 아님')).toBeVisible();
  await expect(section.getByText('operator-explicit-setting')).toBeVisible();

  // 선물 모의계좌: 미설정 상태를 0 으로 위장하지 않는다
  await section.getByRole('button', { name: '선물 모의계좌' }).click();
  await expect(section.getByText(/PAPER_CAPITAL_NOT_CONFIGURED/)).toBeVisible();

  // 보유 모의 포지션
  await section.getByRole('button', { name: '보유 모의 포지션' }).click();
  await expect(section.getByText('pos-1')).toBeVisible();
  await expect(section.getByText('현물(해당없음)')).toBeVisible();

  // 청산 내역
  await section.getByRole('button', { name: '청산 내역' }).click();
  await expect(section.getByText('trd-1')).toBeVisible();
  await expect(section.getByText('TAKE_PROFIT')).toBeVisible();

  // 전략별 성과: 합산 금지 + 구간 미등록 + 표본 부족 표시
  await section.getByRole('button', { name: '전략별 성과' }).click();
  await expect(section.getByText(/TYPE A\/B 는 합산하지 않습니다/)).toBeVisible();
  await expect(section.getByText(/구간 분리 상태: NOT_REGISTERED/)).toBeVisible();
  await expect(section.getByText(/INSUFFICIENT \(미검증\)/)).toBeVisible();

  // 데이터 완전성: 청산 데이터 UNKNOWN
  await section.getByRole('button', { name: '데이터 완전성' }).click();
  await expect(section.getByText('청산 데이터', { exact: true })).toBeVisible();
  await expect(section.getByText(/UNKNOWN — Bitget 공개 REST/)).toBeVisible();

  // 텔레그램 발송 이력: 방 설정 여부만 표시하고 chat_id 원문은 노출하지 않는다
  await section.getByRole('button', { name: '텔레그램 발송 이력' }).click();
  await expect(section.getByText(/자동 발송: 비활성\(기본\)/)).toBeVisible();
  await expect(section.getByText('SPOT:2026-12-26')).toBeVisible();
  expect(await page.content()).not.toContain(SECRET_CHAT_ID);

  // 요청 감사: 코인 화면에서 쓰기 요청 0건, 8개 GET 경로 모두 실제 호출
  expect(calls.bottomHunterPosts, calls.bottomHunterPosts.join('\n')).toEqual([]);
  expect(calls.forbiddenMutations, calls.forbiddenMutations.join('\n')).toEqual([]);
  const uniqueGets = new Set(calls.cryptoGets);
  for (const p of ['overview', 'signals', 'paper', 'trades', 'performance', 'completeness', 'telegram', 'universe']) {
    expect(uniqueGets.has(`/api/bottom-hunter/crypto/${p}`), `GET ${p}`).toBe(true);
  }
});
