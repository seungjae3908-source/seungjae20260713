import { chromium } from '@playwright/test';

const IDS = ['tset', 'test'];
const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await ctx.newPage();

const netIssues = [];
const consoleErrs = [];
page.on('response', async (r) => {
  const u = r.url();
  if (r.status() >= 400) netIssues.push(`${r.status()} ${u.replace(/https:\/\/[^/]+/, '')}`);
});
page.on('console', (m) => { if (m.type() === 'error') consoleErrs.push(m.text().slice(0, 200)); });
page.on('pageerror', (e) => consoleErrs.push('PAGEERROR ' + String(e).slice(0, 200)));

const out = (label, val) => console.log(`### ${label} :: ${typeof val === 'string' ? val : JSON.stringify(val)}`);

let loggedIn = false;
for (const id of IDS) {
  try {
    await page.goto('https://lsj119.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(2500);
    const pw = page.locator('input[type="password"]').first();
    if (await pw.count() === 0) { out('로그인화면', '비밀번호칸 없음'); break; }
    const idInput = page.locator('input[type="email"], input[name="email"], input[type="text"]').first();
    await idInput.fill(id);
    await pw.fill('12341234');
    await page.locator('button[type="submit"], button:has-text("로그인")').first().click();
    await page.waitForTimeout(6000);
    const body = await page.locator('body').innerText();
    if (!/비밀번호/.test(body.slice(0, 400)) || /리서치|트레이딩|차트/.test(body)) {
      out('로그인시도', id + ' => 본문앞 ' + body.replace(/\s+/g, ' ').slice(0, 160));
    }
    const hasPw = await page.locator('input[type="password"]').count();
    if (hasPw === 0) { loggedIn = true; out('로그인성공ID', id); break; }
  } catch (e) { out('로그인오류', id + ' ' + (e instanceof Error ? e.message : String(e))); }
}
out('로그인여부', loggedIn ? '성공' : '실패');
await page.screenshot({ path: '/tmp/lab-1-home.png', fullPage: false });

if (loggedIn) {
  // 1) 상단 메뉴 상태
  const menu = await page.locator('header, nav').first().innerText().catch(() => '');
  out('상단메뉴', menu.replace(/\s+/g, ' ').slice(0, 200));

  // 2) 리서치(연구실) 차트 화면으로 이동 시도
  const candidates = ['리서치', '연구실', '차트', '전체차트'];
  for (const c of candidates) {
    const btn = page.locator(`button:has-text("${c}"), a:has-text("${c}")`).first();
    if (await btn.count() > 0) {
      await btn.click({ timeout: 5000 }).catch(() => {});
      await page.waitForTimeout(5000);
      const t = await page.locator('body').innerText();
      out('화면_클릭_' + c, t.replace(/\s+/g, ' ').slice(0, 700));
      await page.screenshot({ path: `/tmp/lab-after-${c}.png`, fullPage: false });
      break;
    }
  }

  // 3) 데이터 관련 API 상태 점검
  const apis = [
    '/api/trade-automation/status',
    '/api/market-overview',
    '/api/ai-chart/status',
  ];
  for (const a of apis) {
    const res = await page.request.get('https://lsj119.com' + a).catch(() => null);
    if (res) out('API ' + a, res.status() + ' ' + (await res.text().catch(() => '')).slice(0, 160).replace(/\s+/g, ' '));
  }
}

out('콘솔오류수', consoleErrs.length);
out('콘솔오류샘플', consoleErrs.slice(0, 8));
out('HTTP오류수', netIssues.length);
out('HTTP오류샘플', [...new Set(netIssues)].slice(0, 12));
await browser.close();
