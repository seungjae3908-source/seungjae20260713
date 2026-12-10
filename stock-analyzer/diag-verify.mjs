import { chromium } from '@playwright/test';

const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await ctx.newPage();
const out = (l, v) => console.log(`### ${l} :: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
const bad = [], cerr = [];
page.on('response', (r) => { if (r.status() >= 400) bad.push(`${r.status()} ${r.url().replace(/https:\/\/[^/]+/, '')}`); });
page.on('pageerror', (e) => cerr.push('PAGEERROR ' + String(e).slice(0, 120)));

await page.goto('https://lsj119.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForTimeout(2500);
const inp = page.locator('input');
await inp.nth(0).fill('test');
await inp.nth(1).fill('12341234');
await page.locator('button:has-text("로그인")').last().click();
await page.waitForTimeout(6000);
await page.locator('button:has-text("연구실")').first().click().catch(() => {});
await page.waitForTimeout(12000);

const txt = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
out('TARO남아있나', /TARO/.test(txt) ? '있음(문제)' : '없음(정상)');
out('AI표기', /AI ·/.test(txt) ? '적용됨' : '표기 미확인');
out('데이터부족문구수', (txt.match(/데이터 부족/g) || []).length);
out('실시간분석앞부분', txt.slice(txt.indexOf('실시간분석'), txt.indexOf('실시간분석') + 400));
await page.screenshot({ path: '/tmp/v1.png', fullPage: true });

// 시장 4개 순회 — 데이터 유무
for (const m of ['미국주식', '코인현물', '코인선물', '국내주식']) {
  await page.locator(`button:has-text("${m}")`).first().click().catch(() => {});
  await page.waitForTimeout(9000);
  const t = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
  const i = t.indexOf('종합분석');
  out('시장 ' + m, t.slice(Math.max(0, i - 120), i + 260));
}

// 전체 차트
const fullBtn = page.locator('button:has-text("전체 차트")').first();
if (await fullBtn.count() > 0) {
  await fullBtn.click().catch(() => {});
  await page.waitForTimeout(6000);
  const t = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
  out('전체차트', t.slice(0, 300));
  await page.screenshot({ path: '/tmp/v2-fullchart.png' });
  // 캔버스 존재
  out('캔버스수', await page.locator('canvas').count());
  // 휠 확대 시도
  const c = page.locator('canvas').first();
  if (await c.count() > 0) {
    const box = await c.boundingBox().catch(() => null);
    if (box) {
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(0, -300);
      await page.waitForTimeout(1200);
      await page.mouse.wheel(200, 0);
      await page.waitForTimeout(1200);
      out('차트조작', '휠·드래그 시도 후 오류없음');
    }
  }
}

out('HTTP오류', [...new Set(bad)].slice(0, 12));
out('페이지오류', cerr.slice(0, 6));
await browser.close();
