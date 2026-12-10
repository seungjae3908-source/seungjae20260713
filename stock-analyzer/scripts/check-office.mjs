import { chromium } from '@playwright/test';

const BASE = 'http://127.0.0.1:8080';
const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox'] });
const page = await browser.newPage({ viewport: { width: 1600, height: 1100 } });

await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded' });
const idField = page.getByPlaceholder('한글·영문·숫자 2~20자');
await idField.waitFor({ state: 'visible', timeout: 60000 });
await idField.fill('lsj2189');
await page.getByPlaceholder('8자 이상').fill('tmdwo2189!');
await page.locator('button', { hasText: '로그인' }).last().click();
await page.waitForTimeout(6000);

// 1) 연구실 에이전트 상세 지표
console.log('=== 연구실 에이전트 지표 ===');
for (const id of ['market', 'kr', 'disclosure', 'news', 'chartA', 'ml']) {
  const desk = page.locator(`[data-testid="office-desk-${id}"]`);
  if (!(await desk.count())) { console.log(`agent ${id}: 캐릭터 없음`); continue; }
  await desk.click();
  await page.waitForTimeout(2500);
  const status = await page.locator('[data-testid="agent-board-status"]').innerText().catch(() => 'none');
  const metrics = await page.$$eval('[data-testid^="agent-metric-"]', (els) => els
    .filter((e) => e.getAttribute('data-testid') !== 'agent-metric-grid')
    .map((e) => e.innerText.replace(/\n/g, ':')));
  const details = await page.locator('[data-testid="agent-board-detail"] li').allInnerTexts().catch(() => []);
  console.log(`agent ${id}: metrics=${metrics.length} status="${status.replace(/\n/g, ' ').slice(0, 60)}" details=${details.length}`);
  if (metrics.length) console.log('   ', JSON.stringify(metrics));
}

// 2) 분석실 AI 차트 종합판정 + 타임프레임 전환
console.log('\n=== 분석실 AI 차트 ===');
await page.goto(`${BASE}/office`, { waitUntil: 'commit', timeout: 90000 });
await page.waitForTimeout(18000);
const panelExists = await page.locator('[data-testid="office-chart-analysis"]').count();
console.log('analysis_panel', panelExists);
const verdict = await page.locator('[data-testid="chart-verdict-value"]').innerText().catch(() => 'none');
const note = await page.locator('[data-testid="chart-verdict-note"]').innerText().catch(() => 'none');
console.log('verdict', verdict, '|', note);

const fingerprints = [];
for (const key of ['1m', '5m', '15m', '1H', '4H', '1D']) {
  const tab = page.locator(`[data-testid="tf-tab-${key}"]`).first();
  if (!(await tab.count())) { console.log(`tf ${key}: 탭 없음`); continue; }
  await tab.click();
  await page.waitForTimeout(6000);
  const current = await page.locator('[data-testid="chart-current-timeframe"]').innerText().catch(() => 'none');
  const v = await page.locator('[data-testid="chart-verdict-value"]').innerText().catch(() => 'none');
  const tiles = await page.locator('[data-testid="office-chart-analysis"] p').allInnerTexts().catch(() => []);
  const fp = tiles.join('|').slice(0, 300);
  fingerprints.push(fp);
  console.log(`tf ${key}: current="${current.replace(/\n/g, ' ')}" verdict=${v} tiles=${tiles.length} fp=${fp.length}`);
  const cell = await page.locator(`[data-testid="mtf-cell-${key}"]`).innerText().catch(() => 'none');
  console.log('   cell:', cell.replace(/\n/g, ' ').slice(0, 80));
}
console.log('unique_snapshots', new Set(fingerprints).size, '/', fingerprints.length);

await page.screenshot({ path: '/tmp/office-ai-chart.png', fullPage: true });

// 3) 환경설정 팝업
console.log('\n=== 환경설정 ===');
const settingsTab = page.locator('button', { hasText: /^환경설정$/ }).first();
if (await settingsTab.count()) { await settingsTab.click(); } else { console.log('환경설정 탭 없음'); }
await page.waitForTimeout(3000);
const dialog = await page.locator('[role="dialog"]').first().innerText().catch(() => 'none');
console.log('modal:', dialog.replace(/\n/g, ' | ').slice(0, 200));

await browser.close();
