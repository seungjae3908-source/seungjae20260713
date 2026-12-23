import { expect, test } from '@playwright/test';

/**
 * 3번 항목(FE→BE 연결) 실측 — 공개/게이트 라우트에서 실제로 나가는 API 요청과 응답 코드를 기록한다.
 *
 * 읽기 전용 원칙:
 *  - GET/HEAD/OPTIONS 외 요청은 브라우저에서 즉시 차단하고 위반으로 기록한다(전송 0).
 *  - 무인증 상태이므로 401/403 은 정상(게이트), 5xx 는 실제 결함으로 판정한다.
 *  - 200 이 나와도 그 자체를 기능 PASS 로 계산하지 않는다(데이터 렌더 검증은 인증 세션 필요).
 */

const ROUTES = [
  { id: 'ai-research-center', path: '/research-center' },
  { id: 'auto-trading', path: '/auto-trading' },
  { id: 'auto-paper-trading', path: '/paper-trading' },
  { id: 'auto-backtester', path: '/backtests' },
  { id: 'ai-chart', path: '/ai-chart' },
  { id: 'ai-analysis', path: '/ai-chat' },
  { id: 'trade-journal', path: '/journal' },
  { id: 'member-management', path: '/admin' },
  { id: 'signal-scanner', path: '/scanner' },
  { id: 'telegram', path: '/telegram-order' },
  { id: 'exchange-connection', path: '/account' },
] as const;

for (const route of ROUTES) {
  test(`[${route.id}] ${route.path} API 호출 실측 — 5xx 0 · 쓰기 0 · 상태코드 분포`, async ({ page, context }, testInfo) => {
    const calls: string[] = [];
    const blockedWrites: string[] = [];
    const pageErrors: string[] = [];

    await context.route('**/*', async (r) => {
      const method = r.request().method().toUpperCase();
      if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return r.continue();
      blockedWrites.push(`${method} ${new URL(r.request().url()).pathname}`);
      return r.abort('blockedbyclient');
    });

    page.on('pageerror', (error) => pageErrors.push(String(error.message).slice(0, 160)));
    page.on('response', (response) => {
      const url = new URL(response.url());
      if (!url.pathname.startsWith('/api/')) return;
      calls.push(`${response.request().method()} ${url.pathname} → ${response.status()}`);
    });

    await page.goto(route.path, { waitUntil: 'domcontentloaded' });
    await expect
      .poll(async () => ((await page.textContent('body')) ?? '').replace(/\s+/gu, ' ').trim().length, { timeout: 60_000 })
      .toBeGreaterThan(10);
    // 주의: 이 파일의 1번째 테스트는 Vite 라우트 청크 첫 변환이 겹쳐 25초에 근접한다(실측 24.9s).
    // 25초 고정은 콜드 스타트에서 플레이크가 되므로 poll timeout 은 60초로 둔다.
    // API 왕복이 끝날 시간을 준다(무한 대기 방지: 최대 6초).
    await page.waitForTimeout(4_000);

    const serverErrors = calls.filter((c) => /→ 5\d\d$/u.test(c));
    const summary = {
      route: route.path,
      feature: route.id,
      apiCalls: calls.length,
      statusCounts: calls.reduce<Record<string, number>>((acc, c) => {
        const status = c.split('→ ')[1] ?? 'unknown';
        acc[status] = (acc[status] ?? 0) + 1;
        return acc;
      }, {}),
      serverErrors,
      blockedWrites,
      pageErrors,
      sample: calls.slice(0, 12),
    };
    await testInfo.attach('api-observability.json', { body: JSON.stringify(summary, null, 2), contentType: 'application/json' });
    // 콘솔에도 남겨 라운드 보고서에 그대로 인용할 수 있게 한다.
    console.log(`API_OBS ${JSON.stringify(summary)}`);

    expect(blockedWrites, `${route.path} 진입만으로 쓰기 요청이 나가면 안 된다`).toEqual([]);
    expect(serverErrors, `${route.path} 에서 5xx 응답이 나오면 실제 결함이다`).toEqual([]);
    expect(pageErrors, `${route.path} 에서 pageerror 가 없어야 한다`).toEqual([]);
  });
}
