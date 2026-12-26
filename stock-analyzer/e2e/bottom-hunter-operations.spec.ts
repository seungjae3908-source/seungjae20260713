import { expect, test, type Page, type Route } from '@playwright/test';

const USER = '99999999-9999-4999-8999-999999999999';
const AUTH_KEY = 'sb-127-auth-token';
const NOW = '2026-12-27T02:30:00.000+09:00';

function fulfill(route: Route, body: unknown, status = 200) {
  return route.fulfill({ status, contentType: 'application/json; charset=utf-8', body: JSON.stringify(body) });
}

function horizon(horizonName: string, days: number, success: number, failure: number | null, evaluated: number, pending = 0) {
  const failureCount = failure ?? 0;
  const denom = success + failureCount;
  return {
    horizon: horizonName,
    horizon_days: days,
    total: evaluated + pending,
    evaluated,
    success,
    failure: failureCount,
    not_judgable: 0,
    not_due: 0,
    in_progress: pending,
    data_missing: 0,
    delisted: 0,
    hit_rate: failure === null ? null : denom > 0 ? success / denom : null,
    hit_rate_denominator: denom,
    invalidation_rate: 0.1,
    avg_mfe: 0.04,
    avg_mae: -0.02,
    avg_evaluation_hours: 12,
  };
}

function perf(success: number, failure: number | null, evaluated: number, pending = 0) {
  return {
    signals: evaluated + pending,
    horizons: [
      horizon('1D', 1, success, failure, evaluated, pending),
      horizon('3D', 3, success, failure, 0, pending),
      horizon('7D', 7, success, failure, 0, pending),
      horizon('14D', 14, success, failure, 0, pending),
      horizon('30D', 30, success, failure, 0, pending),
    ],
  };
}

function laneOverview(lane: 'KR' | 'US' | 'SPOT' | 'FUTURES', overrides: Record<string, unknown> = {}) {
  const roomConfigured = lane !== 'KR';
  return {
    timezone: lane === 'KR' ? 'Asia/Seoul' : lane === 'US' ? 'America/New_York' : 'UTC',
    date: '2026-12-27',
    room: {
      configured: roomConfigured,
      isolationOk: roomConfigured,
      missingEnvKey: roomConfigured ? null : 'TELEGRAM_KR_STOCK_CHAT_ID',
      botTokenPresent: true,
      room: `${lane}_ROOM`,
    },
    session: { state: lane === 'US' ? 'SESSION' : 'ALWAYS_OPEN', exchangeCalendar: lane === 'US' ? 'NYSE' : null, dayStatus: null, timezone: 'UTC', inSession: true },
    todaySignals: { EARLY: 2, CONFIRM: 1, WATCH: 0, total: 3 },
    totalSignals: 12,
    unknownSymbols: 5,
    unknownGroupRate: 0.2,
    lastScanAtKst: '2026-12-27T02:00:00+09:00',
    lastScanAt: Date.parse(NOW),
    dataStatus: 'OK',
    evalCounts: { evaluated: 4, pending: 8, dataMissing: 1, total: 20 },
    performance: {
      d7: perf(3, 2, 5),
      d30: perf(9, 3, 12),
      all: perf(9, 3, 12),
      early: perf(4, 2, 6),
      confirm: perf(5, 1, 6),
    },
    conversions: {
      early_total: 7, early_converted_to_confirm: 3, conversion_rate: 3 / 7,
      confirm_total: 5, confirm_invalidated: 1, confirm_invalidation_rate: 0.2, confirm_expired: 0,
    },
    todayDeliveries: { DELIVERED: 2, FAILED: 1, DRY_RUN: 3 },
    lastReportSentAtKst: '2026-12-26T17:00:00+09:00',
    lastReportId: `${lane}:2026-12-25`,
    ...overrides,
  };
}

function overviewPayload() {
  return {
    ok: true,
    generatedAt: Date.parse(NOW),
    executionAuthority: 'NONE',
    telegram: { sendingEnabled: false, watchSendingEnabled: false },
    scheduler: {
      state: {
        last_tick_at_kst: '2026-12-27T02:20:00+09:00',
        last_cycle: { run_id: 'bh-run-1', mode: 'full', status: 'OK', finished_at: Date.parse(NOW), signals_created: 2, deliveries_attempted: 3, reports_sent: 0, errors: [] },
        dry_run: true,
      },
      lock: null,
      locked: false,
      runs: [
        {
          run_id: 'bh-run-1', mode: 'full', status: 'OK', started_at: Date.parse(NOW), finished_at: Date.parse(NOW),
          lanes: ['US'], scanned_lanes: ['US'], signals_created: 2, deliveries_attempted: 3, reports_sent: 0, errors: [], dry_run: true,
          started_at_kst: '2026-12-27T02:20:00+09:00',
        },
        {
          run_id: 'bh-run-0', mode: 'report', status: 'SKIPPED_LOCKED', started_at: Date.parse(NOW), finished_at: Date.parse(NOW),
          lanes: ['KR'], scanned_lanes: [], signals_created: 0, deliveries_attempted: 0, reports_sent: 0, errors: [], dry_run: true,
          started_at_kst: '2026-12-27T02:10:00+09:00',
        },
      ],
    },
    targetConfigStatus: 'NOT_REGISTERED_AWAITING_APPROVAL',
    targetHitNote: '목표 수익률 설정 미승인(사용자 승인 설정 필요) — target_hit 계산 안 함',
    lanes: {
      KR: laneOverview('KR'),
      US: laneOverview('US'),
      SPOT: laneOverview('SPOT'),
      FUTURES: laneOverview('FUTURES'),
    },
    recentDeliveries: [
      {
        delivery_id: 'd1', dedupe_key: 'bottom-hunter:signal:US:AAA:1:EARLY', kind: 'SIGNAL', market: 'US', room: 'US_STOCK_ROOM',
        signal_id: 'US:AAA:1:EARLY', status: 'DELIVERED', message_id: 99001, error_code: null, attempts: 1,
        attempted_at: Date.parse(NOW), attempted_at_kst: '2026-12-27T02:21:00+09:00', dry_run: false,
      },
      {
        delivery_id: 'd2', dedupe_key: 'bottom-hunter:signal:US:BBB:2:CONFIRM', kind: 'SIGNAL', market: 'US', room: 'US_STOCK_ROOM',
        signal_id: 'US:BBB:2:CONFIRM', status: 'FAILED', message_id: null, error_code: 'TELEGRAM_API_ERROR', attempts: 2,
        attempted_at: Date.parse(NOW), attempted_at_kst: '2026-12-27T02:22:00+09:00', dry_run: false,
      },
    ],
  };
}

async function installAdmin(page: Page, calls: { bottomHunterPosts: string[]; forbiddenMutations: string[] }) {
  await page.addInitScript(({ authKey, user, now }) => {
    const encode = (value: Record<string, unknown>) => btoa(JSON.stringify(value))
      .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
    const expiresAt = 4_102_444_800;
    localStorage.setItem(authKey, JSON.stringify({
      access_token: `${encode({ alg: 'none', typ: 'JWT' })}.${encode({ sub: user, role: 'authenticated', exp: expiresAt })}.e2e`,
      refresh_token: 'bottom-hunter-refresh',
      expires_in: 3600,
      expires_at: expiresAt,
      token_type: 'bearer',
      user: {
        id: user,
        aud: 'authenticated',
        role: 'authenticated',
        email: 'bottom-hunter@accounts.invalid',
        app_metadata: { provider: 'email', providers: ['email'] },
        user_metadata: { display_name: '바닥헌터 관리자' },
        identities: [],
        created_at: now,
      },
    }));
  }, { authKey: AUTH_KEY, user: USER, now: NOW });

  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() !== 'GET' && path.startsWith('/api/bottom-hunter')) calls.bottomHunterPosts.push(`${request.method()} ${path}`);
    if (/\/(?:order|orders|cancel|transfer|withdraw|deposit)(?:\/|$)/i.test(path) && request.method() !== 'GET') {
      calls.forbiddenMutations.push(`${request.method()} ${path}`);
    }
  });

  await page.route('**/__e2e-supabase/**', async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.endsWith('/rest/v1/profiles')) {
      return fulfill(route, {
        id: USER, login_name: 'bottom-hunter-admin', display_name: '바닥헌터 관리자', role: 'admin',
        status: 'approved', membership_level: 'admin', is_active: true,
        permissions_updated_at: NOW, updated_at: NOW,
      });
    }
    if (pathname.endsWith('/auth/v1/user')) {
      return fulfill(route, {
        id: USER, aud: 'authenticated', role: 'authenticated', email: 'bottom-hunter@accounts.invalid',
        app_metadata: { provider: 'email', providers: ['email'] }, user_metadata: { display_name: '바닥헌터 관리자' },
        identities: [], created_at: NOW,
      });
    }
    return fulfill(route, { ok: true });
  });
}

test('바닥헌터 /hunter: 운영 현황·방 연결 상태·발송 이력·적중률·평가 대기·스케줄러·보고서 미리보기(발송 요청 없음)', async ({ page }) => {
  const calls = { bottomHunterPosts: [] as string[], forbiddenMutations: [] as string[] };
  await installAdmin(page, calls);

  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    const pathname = url.pathname;
    if (pathname === '/api/bottom-hunter/overview') return fulfill(route, overviewPayload());
    if (pathname === '/api/bottom-hunter/status') {
      const laneSummary = (lane: string) => ({
        lane, label: lane, timeframe: lane === 'KR' || lane === 'US' ? '1D' : '4H',
        scanned_at: Date.parse(NOW), scanned_at_iso: NOW, scanned_at_kst: '2026-12-27T02:00:00+09:00',
        data_status: 'OK', data_status_detail: null, universe_count: 100, evaluated_count: 99, missing_data_count: 1,
        state_counts: { WATCH: 1, EARLY: 2, CONFIRM: 1, INVALIDATED: 0, EXPIRED: 0, NONE: 95 },
        unknown: { group_unknown_rate: 0.2, symbols_with_unknown_group: 5 },
        gate_fail_counts: { data: 0, liquidity: 1, price: 0, volCap: 0 },
        gate_unknown_counts: { data: 0, liquidity: 0, price: 0, volCap: 0 },
        top_reject_reasons: [],
        freshness: { latest_bar_iso: NOW, stale_count: 0, fresh_count: 99, unknown_count: 0 },
        scan_failures: [], duration_ms: 123, params_version: 'P0-REG-2026-12-27',
      });
      return fulfill(route, {
        ok: true, dataStatus: 'ALL_LANES_SCANNED', incompleteLanes: [],
        lastScanAtKst: '2026-12-27T02:00:00+09:00',
        lanes: { KR: laneSummary('KR'), US: laneSummary('US'), SPOT: laneSummary('SPOT'), FUTURES: laneSummary('FUTURES') },
      });
    }
    if (pathname === '/api/bottom-hunter/candidates') {
      const lane = url.searchParams.get('lane') ?? 'KR';
      return fulfill(route, {
        ok: true, executionAuthority: 'NONE',
        lanes: {
          [lane]: {
            status: 'OK',
            summary: {
              lane, label: lane, timeframe: '1D', scanned_at: Date.parse(NOW), scanned_at_kst: '2026-12-27T02:00:00+09:00',
              data_status: 'OK', data_status_detail: null, universe_count: 100, evaluated_count: 99, missing_data_count: 1,
              state_counts: { WATCH: 1, EARLY: 2, CONFIRM: 1, INVALIDATED: 0, EXPIRED: 0, NONE: 95 },
              unknown: { group_unknown_rate: 0.2, symbols_with_unknown_group: 5 },
              gate_fail_counts: { data: 0, liquidity: 1, price: 0, volCap: 0 },
              gate_unknown_counts: { data: 0, liquidity: 0, price: 0, volCap: 0 },
              top_reject_reasons: [],
              freshness: { latest_bar_iso: NOW, oldest_bar_iso: NOW, stale_count: 0, fresh_count: 99, unknown_count: 0 },
              scan_failures: [], duration_ms: 123, params_version: 'P0-REG-2026-12-27',
            },
            counts: { EARLY: 2, CONFIRM: 1, WATCH: 1 },
            candidates: [],
          },
        },
      });
    }
    if (pathname === '/api/bottom-hunter/population') {
      return fulfill(route, {
        ok: true, status: 'OK', total: 0, populationTotal: 100, evaluationStatusCounts: { EVALUATED: 99, DATA_MISSING: 1 }, rows: [],
      });
    }
    if (pathname === '/api/bottom-hunter/history') return fulfill(route, { ok: true, total: 0, transitions: [] });
    if (pathname === '/api/bottom-hunter/reports/preview') {
      const lane = url.searchParams.get('lane') ?? 'KR';
      return fulfill(route, {
        ok: true, lane, reportDate: '2026-12-26', reportId: `${lane}:2026-12-26`, timezone: 'UTC',
        text: 'Bottom Hunter 일일 보고서 · 미리보기 테스트\n[A] 당일 검색 결과\n(발송하지 않음)',
      });
    }
    return fulfill(route, { ok: true, items: [], rows: [], results: [] });
  });

  await page.setViewportSize({ width: 1280, height: 1200 });
  await page.goto('/hunter');

  await expect(page.getByText('Bottom Hunter 조건검색기').first()).toBeVisible();
  // Telegram · 스케줄러 상태
  await expect(page.getByText('Telegram · 스케줄러 상태')).toBeVisible();
  await expect(page.getByText('자동 발송 비활성(기본·승인 전)')).toBeVisible();
  await expect(page.getByText('US 방 연결됨').first()).toBeVisible();
  await expect(page.getByText('KR 방 미설정/격리실패(TELEGRAM_KR_STOCK_CHAT_ID)').first()).toBeVisible();
  await expect(page.getByText('스케줄러 마지막 틱 2026-12-27 02:20')).toBeVisible();
  await expect(page.getByText('마지막 사이클 full/OK')).toBeVisible();

  // 기본 KR 탭: 미설정 방 표시 + 운영 현황
  await expect(page.getByText('KR 한국 주식 운영 현황 · Telegram · 성과 · 스케줄러')).toBeVisible();
  await expect(page.getByText('Telegram 방 미설정/격리실패 (TELEGRAM_KR_STOCK_CHAT_ID)')).toBeVisible();

  // US 탭으로 전환
  await page.getByRole('button', { name: /US 미국 주식/ }).click();
  await expect(page.getByText('US 미국 주식 운영 현황 · Telegram · 성과 · 스케줄러')).toBeVisible();
  await expect(page.getByText('Telegram 전용 방 연결됨')).toBeVisible();
  await expect(page.getByText('당일 신호 3 (EARLY 2 · CONFIRM 1 · WATCH 0)')).toBeVisible();
  await expect(page.getByText('누적 신호 12')).toBeVisible();
  await expect(page.getByText(/오늘 발송 성공 2 · 실패 1 · 드라이런 3/)).toBeVisible();
  await expect(page.getByText(/평가 완료 4 · 평가 대기 8 · 결측\/상폐 1/)).toBeVisible();
  await expect(page.getByText(/UNKNOWN 포함 심볼 5 · 판정불가 그룹 비율 20\.0%/)).toBeVisible();
  await expect(page.getByText(/마지막 정상 보고서 2026-12-26 17:00/)).toBeVisible();
  await expect(page.getByText(/적중률\(방향·1D\) 최근 7일: 60\.0% \(성공 3\/5건 · 표본 적음·통계 미검증\)/)).toBeVisible();
  await expect(page.getByText(/적중률\(방향·1D\) 최근 30일: 75\.0% \(성공 9\/12건 · 표본 적음·통계 미검증\)/)).toBeVisible();
  await expect(page.getByText(/EARLY 성과\(전체\)/)).toBeVisible();
  await expect(page.getByText(/EARLY→CONFIRM 전환율 42\.9% \(3\/7\)/)).toBeVisible();
  await expect(page.getByText(/목표 도달률: NOT_AVAILABLE/)).toBeVisible();

  // 최근 발송 이력 + 스케줄러 실행 이력
  await expect(page.getByText('최근 신호 발송 이력 (모든 시장 · 최대 20건)')).toBeVisible();
  await expect(page.getByText('US:AAA:1:EARLY').first()).toBeVisible();
  await expect(page.getByText('발송 성공').first()).toBeVisible();
  await expect(page.getByText('TELEGRAM_API_ERROR')).toBeVisible();
  await expect(page.getByText('스케줄러 최근 실행 이력')).toBeVisible();
  await expect(page.getByText('SKIPPED_LOCKED')).toBeVisible();

  // 보고서 미리보기(발송 안 함)
  await page.getByRole('button', { name: '일일 보고서 미리보기(발송 안 함)' }).click();
  await expect(page.getByText('일일 보고서 미리보기 — 발송하지 않았습니다(dry-run).')).toBeVisible();
  await expect(page.getByText(/Bottom Hunter 일일 보고서 · 미리보기 테스트/)).toBeVisible();

  // 이 화면은 발송/주문 요청을 만들지 않는다
  expect(calls.bottomHunterPosts, calls.bottomHunterPosts.join('\n')).toEqual([]);
  expect(calls.forbiddenMutations, calls.forbiddenMutations.join('\n')).toEqual([]);
});
