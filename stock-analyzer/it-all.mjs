import { chromium } from '@playwright/test';
import fs from 'node:fs';

const BASE = 'https://lsj119.com';
const results = { steps: [], errors: [] };
const browser = await chromium.launch({ executablePath: '/usr/bin/chromium-browser', args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
const page = await ctx.newPage();

let bucket = [];
const onConsole = m => { if (m.type() === 'error') bucket.push('console: ' + m.text().slice(0, 220)); };
const onPageError = e => bucket.push('pageerror: ' + String(e).slice(0, 300));
const onResponse = r => { const s = r.status(); if (s >= 400 && new URL(r.url()).pathname.startsWith('/api/')) bucket.push(`http ${s} ${r.request().method()} ${new URL(r.url()).pathname}`); };
page.on('console', onConsole); page.on('pageerror', onPageError); page.on('response', onResponse);

const step = async (name, fn) => {
  bucket = [];
  const t = Date.now();
  let ok = true, detail = '';
  try { detail = (await fn()) || ''; } catch (e) { ok = false; detail = 'EXCEPTION: ' + String(e).slice(0, 300); }
  results.steps.push({ name, ok, ms: Date.now() - t, detail: detail.slice(0, 500), errors: bucket.slice(0, 8) });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${Date.now() - t}ms :: ${detail.slice(0, 160)}${bucket.length ? ' ERR[' + bucket.length + ']' : ''}`);
};

const visible = async (sel) => page.locator(sel).first().isVisible().catch(() => false);
const text = async (sel) => (await page.locator(sel).first().innerText().catch(() => '')).replace(/\s+/g, ' ').trim();

await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForTimeout(3500);
await page.getByLabel('아이디').first().fill('test');
await page.getByLabel('비밀번호').first().fill('12341234');
await page.getByRole('button', { name: '로그인', exact: true }).first().click();
await page.waitForTimeout(6000);
console.log('LOGIN', (await page.locator('body').innerText()).includes('로그아웃'));

// ---------- 1. SETTINGS MODAL ----------
await step('설정 페이지 진입', async () => {
  await page.goto(BASE + '/settings', { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(4500);
  return (await page.locator('h1').first().innerText()).trim();
});
await step('설정 모달 열기', async () => {
  await page.locator('[data-testid="header-settings-link"]').first().click();
  await page.waitForTimeout(900);
  const open = await visible('[data-testid="settings-modal"]');
  const menuCount = await page.locator('[data-testid^="settings-menu-"]').count();
  await page.screenshot({ path: '/tmp/it-settings-modal.png' });
  return `open=${open} menu=${menuCount}`;
});
await step('설정>계정 섹션', async () => {
  await page.locator('[data-testid="settings-menu-account"]').click(); await page.waitForTimeout(700);
  const id = await text('[data-testid="settings-account-id"]');
  const hasPw = await visible('[data-testid="settings-account-new"]');
  await page.screenshot({ path: '/tmp/it-settings-account.png' });
  return `id=${id} pwField=${hasPw}`;
});
await step('설정>텔레그램 섹션', async () => {
  await page.locator('[data-testid="settings-modal-back"]').click(); await page.waitForTimeout(500);
  await page.locator('[data-testid="settings-menu-telegram"]').click(); await page.waitForTimeout(1500);
  const status = await text('[data-testid="settings-telegram-status"]');
  await page.screenshot({ path: '/tmp/it-settings-telegram.png' });
  return `status=${status}`;
});
await step('설정>자동매매(모달) 열기', async () => {
  await page.locator('[data-testid="settings-modal-back"]').click(); await page.waitForTimeout(500);
  await page.locator('[data-testid="settings-menu-auto-trading"]').click(); await page.waitForTimeout(1200);
  const open = await visible('[data-testid="auto-trade-modal"]');
  const body = (await text('[data-testid="auto-trade-modal"]')).slice(0, 240);
  await page.screenshot({ path: '/tmp/it-auto-trade-modal.png' });
  return `open=${open} :: ${body}`;
});
await step('자동매매 모달 닫기', async () => {
  if (await visible('[data-testid="auto-trade-close"]')) await page.locator('[data-testid="auto-trade-close"]').click();
  else await page.locator('[data-testid="auto-trade-overlay"]').click({ position: { x: 5, y: 5 } });
  await page.waitForTimeout(600);
  return `closed=${!(await visible('[data-testid="auto-trade-modal"]'))}`;
});
await step('설정>계좌연동(모달) 열기', async () => {
  if (!(await visible('[data-testid="settings-modal"]'))) await page.locator('[data-testid="header-settings-link"]').first().click();
  if (!(await visible('[data-testid="settings-modal-menu"]'))) await page.locator('[data-testid="settings-modal-back"]').click().catch(() => {});
  await page.waitForTimeout(400);
  await page.locator('[data-testid="settings-menu-accounts"]').click(); await page.waitForTimeout(1200);
  const open = await visible('[data-testid="account-link-modal"]');
  const tiles = await page.locator('[data-testid^="account-link-tile-"]').count();
  await page.screenshot({ path: '/tmp/it-account-link-modal.png' });
  return `open=${open} tiles=${tiles}`;
});
await step('계좌연동 모달 탭 전환', async () => {
  const tiles = page.locator('[data-testid^="account-link-tile-"]');
  const n = await tiles.count();
  for (let i = 0; i < n; i++) { await tiles.nth(i).click(); await page.waitForTimeout(500); }
  const msg = await text('[data-testid="account-link-message"]');
  await page.screenshot({ path: '/tmp/it-account-link-tabs.png' });
  return `tiles=${n} msg=${msg.slice(0, 120)}`;
});
await step('계좌연동 모달 닫기', async () => {
  await page.locator('[data-testid="account-link-close"]').click(); await page.waitForTimeout(500);
  return `closed=${!(await visible('[data-testid="account-link-modal"]'))}`;
});

// ---------- 2. AI CHART ----------
await step('AI차트 종목 지정 로드', async () => {
  await page.goto(BASE + '/ai-chart?assetType=stock&market=KR&symbol=005930', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(12000);
  const canvases = await page.locator('canvas').count();
  const body = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
  await page.screenshot({ path: '/tmp/it-chart-kr.png' });
  return `canvas=${canvases} text=${body.slice(0, 260)}`;
});
await step('차트 캔들 렌더 확인', async () => {
  const info = await page.evaluate(() => {
    const cs = [...document.querySelectorAll('canvas')];
    return cs.map(c => { try { const d = c.toDataURL('image/png'); return { w: c.width, h: c.height, dataLen: d.length }; } catch (e) { return { w: c.width, h: c.height, err: String(e).slice(0, 80) }; } });
  });
  return JSON.stringify(info).slice(0, 300);
});
for (const label of ['5분', '일봉', '1시간']) {
  await step(`차트 시간프레임 ${label}`, async () => {
    const btn = page.getByRole('button', { name: label, exact: true }).first();
    if (!(await btn.count())) return 'button not found';
    await btn.click(); await page.waitForTimeout(5000);
    const body = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
    return body.slice(0, 200);
  });
}
for (const label of ['MA', '볼린저', '거래량']) {
  await step(`차트 지표 ${label}`, async () => {
    const btn = page.getByRole('button', { name: label, exact: true }).first();
    if (!(await btn.count())) return 'button not found';
    await btn.click(); await page.waitForTimeout(2500);
    return 'clicked';
  });
}
await page.screenshot({ path: '/tmp/it-chart-after.png' });

// ---------- 3. AUTO TRADING ----------
await step('자동매매 페이지', async () => {
  await page.goto(BASE + '/auto-trading', { waitUntil: 'domcontentloaded' }); await page.waitForTimeout(7000);
  const body = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
  await page.screenshot({ path: '/tmp/it-auto-page.png' });
  return body.slice(0, 300);
});
for (const tab of ['모의매매', '자동매매']) {
  await step(`상위 모드 ${tab}`, async () => {
    const b = page.getByRole('button', { name: tab, exact: true }).first();
    if (!(await b.count())) return 'not found';
    await b.click(); await page.waitForTimeout(5000);
    const body = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
    return `mode ok :: ${body.slice(0, 180)}`;
  });
}
for (const market of ['국내주식', '미국주식', '코인현물', '코인선물']) {
  await step(`시장 탭 ${market}`, async () => {
    const b = page.getByRole('button', { name: market, exact: true }).first();
    if (!(await b.count())) return 'not found';
    await b.click(); await page.waitForTimeout(3500);
    const body = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
    return body.slice(0, 160);
  });
}
for (const sec of ['상세', '주문', '일지', '설정']) {
  await step(`자동매매 섹션 ${sec}`, async () => {
    const b = page.getByRole('button', { name: sec, exact: true }).first();
    if (!(await b.count())) return 'not found';
    await b.click(); await page.waitForTimeout(4000);
    const body = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
    await page.screenshot({ path: `/tmp/it-auto-sec-${sec}.png` });
    return body.slice(0, 240);
  });
}
await step('프리셋 반영 클릭', async () => {
  const apply = page.locator('[data-testid="richtrade-preset-apply"]').first();
  if (!(await apply.count())) return 'preset apply not found';
  const before = await page.locator('body').innerText();
  const liveBefore = /실거래[^]{0,20}정지/.test(before);
  await apply.click();
  await page.waitForTimeout(3000);
  const msg = await page.locator('p[role="status"]').first().innerText().catch(() => '(none)');
  const after = await page.locator('body').innerText();
  const liveAfter = /실거래[^]{0,20}정지/.test(after);
  await page.screenshot({ path: '/tmp/it-preset-applied.png' });
  return `msg=${msg.replace(/\s+/g, ' ').slice(0, 160)} liveStopBefore=${liveBefore} liveStopAfter=${liveAfter}`;
});

// ---------- 4. MOBILE ----------
await step('모바일 가로넘침 점검', async () => {
  const m = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const mp = await m.newPage();
  await mp.goto(BASE + '/', { waitUntil: 'domcontentloaded' }); await mp.waitForTimeout(3000);
  if (await mp.getByLabel('아이디').count()) {
    await mp.getByLabel('아이디').first().fill('test');
    await mp.getByLabel('비밀번호').first().fill('12341234');
    await mp.getByRole('button', { name: '로그인', exact: true }).first().click(); await mp.waitForTimeout(6000);
  }
  const out = [];
  for (const p of ['/', '/auto-trading', '/ai-chart?assetType=stock&market=KR&symbol=005930', '/settings']) {
    await mp.goto(BASE + p, { waitUntil: 'domcontentloaded' }); await mp.waitForTimeout(5000);
    const ov = await mp.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    out.push(`${p}:overflow=${ov}`);
    await mp.screenshot({ path: `/tmp/it-mobile${p.replace(/[/?=&]/g, '_')}.png` });
  }
  await m.close();
  return out.join(' | ');
});

fs.writeFileSync('/tmp/interaction.json', JSON.stringify(results, null, 2));
console.log('---SUMMARY---');
console.log('steps', results.steps.length, 'failed', results.steps.filter(s => !s.ok).length);
for (const s of results.steps.filter(s => !s.ok || s.errors.length)) console.log('!!', s.name, s.detail, JSON.stringify(s.errors));
await browser.close();
