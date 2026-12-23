import path from 'node:path';
import { defineConfig } from '@playwright/test';

const stagingMode = process.env.PHASE10_STAGING_E2E === 'true';
const localPort = Number(process.env.RESEARCH_E2E_PORT ?? 4173);
if (!Number.isSafeInteger(localPort) || localPort < 1024 || localPort > 65535) throw new Error('Invalid isolated E2E port');
const baseURL = stagingMode
  ? process.env.STAGING_BASE_URL
  : `http://127.0.0.1:${localPort}`;
const artifactDir = path.resolve(process.env.STAGING_ARTIFACT_DIR ?? '../staging-artifacts');

if (stagingMode && !baseURL) {
  throw new Error('STAGING_BASE_URL is required for full staging browser verification');
}

export default defineConfig({
  testDir: './e2e',
  testIgnore: /production-readonly-smoke\.spec\.ts/,
  globalSetup: stagingMode
    ? './e2e/support/staging-bootstrap-global-setup.ts'
    : './e2e/support/warmup-e2e-app.ts',
  outputDir: stagingMode ? path.join(artifactDir, 'playwright-test-results') : './test-results',
  timeout: stagingMode ? 120_000 : 60_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: process.env.CI ? 1 : undefined,
  retries: 0,
  reporter: stagingMode ? [
    ['list'],
    ['json', { outputFile: path.join(artifactDir, 'playwright-report.json') }],
    ['html', { outputFolder: path.join(artifactDir, 'playwright-html-report'), open: 'never' }],
  ] : [
    ['list'],
    ['html', { outputFolder: 'playwright-report', open: 'never' }],
  ],
  use: {
    baseURL,
    browserName: 'chromium',
    // 기본은 웹폰트 차단(결정적 렌더링). 한글 폰트 증거 스크린샷이 필요할 때만
    // E2E_ALLOW_WEBFONTS=1 로 켠다. (차단 시 한글이 두부(□)로 보인다)
    launchOptions: stagingMode ? undefined
      : { args: process.env.E2E_ALLOW_WEBFONTS === '1' ? [] : ['--disable-remote-fonts'] },
    hasTouch: true,
    actionTimeout: 20_000,
    navigationTimeout: 30_000,
    screenshot: 'only-on-failure',
    trace: stagingMode ? 'off' : 'retain-on-failure',
    video: 'retain-on-failure',
    ignoreHTTPSErrors: false,
  },
  webServer: stagingMode ? undefined : {
    command: 'node ./e2e/support/start-vite-e2e-server.mjs vite.config.ts',
    url: `http://127.0.0.1:${localPort}`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
