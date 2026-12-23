import { defineConfig } from '@playwright/test';
import { existsSync } from 'node:fs';

/**
 * 프로덕션 유사 게이트 설정.
 *
 * `playwright.readonly-gate.config.ts` 는 VITE_PHASE*_E2E 플래그가 켜진 래퍼 서버를 쓰기 때문에
 * 일부 라우트가 "공개 테스트 변형"으로 렌더링된다. 이 설정은 플래그 없이 Vite 를 직접 띄워
 * 실제 CapabilityGate 동작(권한 게이트)을 검증한다. 읽기 전용 원칙은 동일하다.
 */
// 테스트 코드가 '프로덕션 유사 모드'임을 알 수 있게 표시한다(로그인 폼 검증은 mock 인증 모드 전용).
process.env.READONLY_GATE_PLAIN = '1';
const port = Number(process.env.READONLY_GATE_PLAIN_PORT ?? 4174);
const systemChromium = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE
  ?? (existsSync('/usr/bin/chromium-browser') ? '/usr/bin/chromium-browser' : undefined);

export default defineConfig({
  testDir: './e2e/readonly-gate',
  testMatch: /(feature-route-gate|api-observability|market-observability|public-pages-observability|install-page-interaction)\.spec\.ts/u,
  timeout: 90_000,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: `http://127.0.0.1:${port}`,
    browserName: 'chromium',
    headless: true,
    launchOptions: { args: ['--no-sandbox', '--disable-remote-fonts'], ...(systemChromium ? { executablePath: systemChromium } : {}) },
  },
  webServer: {
    command: `npx vite --port ${port} --strictPort --host 127.0.0.1`,
    url: `http://127.0.0.1:${port}`,
    reuseExistingServer: true,
    timeout: 120_000,
  },
});
