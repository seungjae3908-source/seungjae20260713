import { existsSync } from 'node:fs';
import { defineConfig } from '@playwright/test';

/**
 * 읽기 전용 E2E 게이트 전용 설정.
 *
 * - 목적: 10대 영역 화면 렌더링·읽기 전용 API 응답을 "인증 세션 확보 시" 검증하는 게이트.
 * - 인증 세션이 없으면 인증 필요 시나리오는 test.skip 으로 BLOCKED 처리한다(PASS 로 계산하지 않는다).
 * - 조회 외 동작(주문/취소/자금이동/출금/설정 변경)은 이 게이트에서 절대 실행하지 않는다.
 *
 * 브라우저: 이 환경에는 Playwright 번들 브라우저가 없고 시스템 chromium 만 있다.
 *   PLAYWRIGHT_CHROMIUM_EXECUTABLE 로 경로를 주면 그 바이너리를 사용한다(기본 /usr/bin/chromium-browser).
 *   어느 쪽도 없으면 게이트는 BLOCKED 로 실패한다(조용한 PASS 금지).
 */
const port = Number(process.env.RESEARCH_E2E_PORT ?? 4173);
if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid isolated E2E port');

const systemChromium = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
  ?? (existsSync('/usr/bin/chromium-browser') ? '/usr/bin/chromium-browser' : undefined);

export default defineConfig({
  testDir: './e2e/readonly-gate',
  outputDir: './test-results/readonly-gate',
  timeout: 90_000,
  expect: { timeout: 20_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list'], ['json', { outputFile: './test-results/readonly-gate/report.json' }]],
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    browserName: 'chromium',
    headless: true,
    // 서비스 워커가 요청을 가로채면 page/context route(읽기 전용 관측·프로필 픽스처)를
    // 우회해 세션 확인이 간헐적으로 8초 타임아웃(fail-closed)된다. 게이트는 SW 없이 측정한다.
    serviceWorkers: 'block',
    launchOptions: {
      args: ['--no-sandbox', '--disable-remote-fonts'],
      ...(systemChromium ? { executablePath: systemChromium } : {}),
    },
    actionTimeout: 20_000,
    navigationTimeout: 30_000,
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'node ./e2e/support/start-vite-e2e-server.mjs vite.config.ts',
    url: `http://127.0.0.1:${port}`,
    reuseExistingServer: true,
    timeout: 120_000,
  },
});
