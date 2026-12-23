import { chromium } from '@playwright/test';

const BASE = 'http://127.0.0.1:8080';
const issues = [];
const ok = [];
const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });

const consoleErrors = [];
const failedRequests = [];
page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text().slice(0, 160)); });
page.on('requestfailed', (req) => { failedRequests.push(`${req.method()} ${req.url().replace(BASE, '')} ${req.failure()?.errorText ?? ''}`); });
page.on('response', (res) => { if (res.status() >= 400) failedRequests.push(`HTTP ${res.status()} ${res.url().replace(BASE, '')}`); });

async function snap(label) {
  await page.waitForTimeout(2500);
  console.log(`\n=== ${label} === url=${page.url()}`);
  const testids = await page.$$eval('[data-testid]', (els) => els.map((e) => e.getAttribute('data-testid')));
  console.log('testid_count', testids.length);
  console.log('has', ['login-gate', 'floor-member-name', 'office-desk-market', 'tdash-metrics', 'agent-metric-grid', 'chart-timeframe-verdict']
    .filter((t) => testids.some((id) => id === t || id?.startsWith(t))).join(',') || 'none');
  console.log('console_errors', consoleErrors.length ? JSON.stringify(consoleErrors.slice(-4)) : 'none');
  console.log('failed', failedRequests.length ? JSON.stringify([...new Set(failedRequests)].slice(-6)) : 'none');
  consoleErrors.length = 0; failedRequests.length = 0;
}

await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
const idField = page.getByPlaceholder('한글·영문·숫자 2~20자');
await idField.waitFor({ state: 'visible', timeout: 60000 });
await idField.fill('lsj2189');
await page.getByPlaceholder('8자 이상').fill('tmdwo2189!');
await page.locator('button', { hasText: '로그인' }).last().click();
await page.waitForTimeout(6000);
console.log('login ->', page.url(), 'member:', await page.locator('[data-testid="floor-member-name"]').innerText().catch(() => 'none'));

await snap('연구실 /');
const desks = await page.$$eval('[data-testid^="office-desk-"]', (els) => els.length);
console.log('agents_rendered', desks);
if (desks !== 14) issues.push(`연구실 캐릭터 수 ${desks} (14 기대)`);

// 에이전트 상세: 몇 개 눌러서 값이 나오는지 확인
for (const id of ['market', 'disclosure', 'news', 'chartA', 'ml']) {
  const desk = page.locator(`[data-testid="office-desk-${id}"]`);
  if (await desk.count()) {
    await desk.click();
    await page.waitForTimeout(3000);
    await page.waitForTimeout(4000);
    const metrics = await page.$$eval('[data-testid^="agent-metric-"]', (els) => els.map((e) => e.innerText.replace(/\n/g, ':')));
    console.log(`agent ${id}:`, metrics.length, JSON.stringify(metrics.slice(0, 4)));
    if (metrics.length === 0) issues.push(`에이전트 ${id} 상세 지표 비어 있음`);
  } else { issues.push(`에이전트 ${id} 캐릭터 없음`); }
}

await page.goto(`${BASE}/lab`, { waitUntil: 'commit', timeout: 60000 });
await page.waitForTimeout(6000);
await snap('연구실 /lab');
const labDesks = await page.$$eval('[data-testid^="office-desk-"]', (els) => els.length).catch(() => 0);
console.log('lab_agents', labDesks);
if (labDesks !== 14) issues.push(`/lab 캐릭터 수 ${labDesks} (14 기대)`);

await page.goto(`${BASE}/office`, { waitUntil: 'commit', timeout: 60000 });
await snap('분석실 /office');

await page.goto(`${BASE}/trading`, { waitUntil: 'commit', timeout: 60000 });
await page.waitForTimeout(9000);
await snap('트레이딩 /trading');
const tdash = await page.locator('[data-testid="tdash-metrics"]').innerText().catch(() => 'none');
console.log('tdash_metrics', tdash.replace(/\n/g, ' | ').slice(0, 400));
const modeTable = await page.locator('[data-testid="tdash-mode-table"]').innerText().catch(() => 'none');
console.log('mode_table', modeTable.replace(/\n/g, ' | ').slice(0, 300));

// AI 차트: 타임프레임별 분석 패널 존재/변화 확인
const timeframeLabels = ['1분', '5분', '15분', '1시간', '4시간', '일봉'];
const TF_KEYS = ['1m', '5m', '15m', '1H', '4H', '1D'];
const tfSnapshots = [];
for (const key of TF_KEYS) {
  const tab = page.locator(`[data-testid="tf-tab-${key}"]`).first();
  if (!(await tab.count())) { issues.push(`타임프레임 탭 없음: ${key}`); continue; }
  await tab.click();
  await page.waitForTimeout(4000);
  const current = await page.locator('[data-testid="chart-current-timeframe"]').innerText().catch(() => 'none');
  const verdict = await page.locator('[data-testid="chart-verdict-value"]').innerText().catch(() => 'none');
  const panel = await page.locator('[data-testid="office-chart-analysis"]').innerText().catch(() => '');
  const rawValues = await page.locator('[data-testid="office-chart-analysis"] p').allInnerTexts().catch(() => []);
  const hasEmpty = /확인 불가|불러오지|조회 중/.test(panel);
  const fingerprint = rawValues.join('|').slice(0, 400);
  tfSnapshots.push({ key, fingerprint, current });
  console.log(`tf ${key}: current=${current.replace(/\n/g, ' ')} verdict=${verdict} empty=${hasEmpty} fp=${fingerprint.length}`);
  if (hasEmpty) issues.push(`타임프레임 ${key} 분석 값 없음`);
  if (!verdict || verdict === 'none') issues.push(`타임프레임 ${key} 종합판정 없음`);
}
const uniqueFp = new Set(tfSnapshots.map((s) => s.fingerprint));
console.log('timeframe_unique_snapshots', uniqueFp.size, 'of', tfSnapshots.length);
if (uniqueFp.size < 2) issues.push('타임프레임 탭을 바꿔도 분석 내용이 동일함');

// 환경설정 팝업
// 환경설정: 바닥 탭(환경설정) → 팝업. 상단 헤더는 플로어 라우트에서 숨겨진다.
const settingsTab = page.locator('button', { hasText: /^환경설정$/ }).first();
if (await settingsTab.count()) await settingsTab.click();
else await page.locator('[data-testid="header-settings-link"]').first().click().catch(() => {});
await page.waitForTimeout(3000);
const modalText = await page.locator('[role="dialog"]').first().innerText().catch(() => 'none');
console.log('\nsettings_modal:', modalText.replace(/\n/g, ' | ').slice(0, 300));
if (modalText === 'none') issues.push('환경설정 팝업이 열리지 않음');
await snap('환경설정 팝업');

await page.screenshot({ path: '/tmp/audit-final.png', fullPage: true });
console.log('\n=== ISSUES ===');
console.log(issues.length ? issues.map((i) => `- ${i}`).join('\n') : 'none');
await browser.close();
