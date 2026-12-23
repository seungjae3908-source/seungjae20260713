// 4시장(국내주식/미국주식/코인현물/코인선물) 신호검색기 자동 점검.
// - 공개 시세 읽기만 한다(주문·계좌 변경 없음).
// - 로그인 세션으로 각 시장 스캔 API를 차례로 호출해 결과를 파일로 남긴다.
// - HTTP 오류/공급자 불안정/완료 종목 부족이면 텔레그램 운영 알림을 보낸다.
//   (거래 신호 아님 · '[운영 알림 · 거래 신호 아님]' 접두어)
import { chromium } from '@playwright/test';
import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync } from 'node:fs';
import path from 'node:path';

const REPO_ROOT = '/root/seungjae20260713';
const REPORT_DIR = path.join(REPO_ROOT, 'ops/market-4-check/reports');
const API_BASE = 'https://lsj119.com';
const ENV_PATH = '/etc/ml-retrain.env';

function readEnv(file) {
  if (!existsSync(file)) return {};
  const out = {};
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (m) out[m[1]] = m[2].trim().replace(/^['"]|['"]$/g, '');
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function loginToken() {
  const env = readEnv(ENV_PATH);
  const id = env.ML_LOGIN_ID;
  const pw = env.ML_LOGIN_PW;
  if (!id || !pw) throw new Error('ML_LOGIN_ID/PW missing');
  const browser = await chromium.launch({
    executablePath: '/usr/bin/chromium-browser',
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  try {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: 'block' });
    const page = await ctx.newPage();
    await page.goto(`${API_BASE}/account`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForFunction(() => document.body.innerText.includes('비밀번호'), null, { timeout: 30000 });
    await page.waitForTimeout(1000);
    await page.locator('input').nth(0).fill(id);
    await page.locator('input').nth(1).fill(pw);
    await page.locator('button[type="submit"]').first().click();
    await page.waitForTimeout(5000);
    const token = await page.evaluate(() => {
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i);
        if (k && k.includes('auth-token')) {
          try {
            const v = JSON.parse(localStorage.getItem(k));
            return v.access_token || v?.currentSession?.access_token || null;
          } catch { /* ignore */ }
        }
      }
      return null;
    });
    if (!token) throw new Error('AUTH_TOKEN_NOT_FOUND');
    return token;
  } finally {
    await browser.close();
  }
}

async function sendOpsAlert(text) {
  const apiEnv = readEnv('/opt/stock-app/api-server/.env');
  const token = apiEnv.TELEGRAM_BOT_TOKEN || readEnv(path.join(REPO_ROOT, '.env')).TELEGRAM_BOT_TOKEN;
  const chatId = apiEnv.ML_LEDGER_CHAT_ID || apiEnv.TELEGRAM_RESEARCH_CHAT_ID || '-1004422126380';
  if (!token) return { sent: false, reason: 'NO_TOKEN' };
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: `[운영 알림 · 거래 신호 아님]\n${text}`, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(15000),
    });
    return { sent: res.ok };
  } catch (error) {
    return { sent: false, reason: String(error).slice(0, 80) };
  }
}

// 화면 전략 Profile 과 같은 조건으로 4시장 × 2전략을 점검한다(스윙 4H, 단타 5m).
const CHECKS = [
  { market: 'KR', label: '국내주식 스윙 4H', url: '/api/market/scan?market=KR&strategy=swing&timeframe=4H&batchSize=10&cursor=0', minCompleted: 9 },
  { market: 'KR', label: '국내주식 단타 5m', url: '/api/market/scan?market=KR&strategy=scalping&timeframe=5m&batchSize=10&cursor=0', minCompleted: 9 },
  { market: 'US', label: '미국주식 스윙 4H', url: '/api/market/scan?market=US&strategy=swing&timeframe=4H&batchSize=10&cursor=0', minCompleted: 9 },
  { market: 'US', label: '미국주식 단타 5m', url: '/api/market/scan?market=US&strategy=scalping&timeframe=5m&batchSize=10&cursor=0', minCompleted: 9 },
  { market: 'SPOT', label: '코인현물 스윙 4H', url: '/api/scanner/crypto/spot?strategy=swing&timeframe=4H&condition=trend&batchSize=25', minCompleted: 20 },
  { market: 'SPOT', label: '코인현물 단타 5m', url: '/api/scanner/crypto/spot?strategy=scalping&timeframe=5m&condition=williams&batchSize=25', minCompleted: 20 },
  { market: 'FUTURES', label: '코인선물 스윙 4H', url: '/api/scanner/crypto/futures?strategy=swing&timeframe=4H&condition=trend&batchSize=30', minCompleted: 24 },
  { market: 'FUTURES', label: '코인선물 단타 5m', url: '/api/scanner/crypto/futures?strategy=scalping&timeframe=5m&condition=williams&batchSize=20', minCompleted: 16 },
];

async function probeOnce(check, token) {
  const startedAt = Date.now();
  try {
    const res = await fetch(`${API_BASE}${check.url}`, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(25000),
    });
    const json = await res.json().catch(() => ({}));
    const ex = json.execution || {};
    const completed = ex.completedCount ?? null;
    const unstable = typeof json.message === 'string' && json.message.includes('불안정');
    const ok = res.ok && !json.error && !unstable && (completed == null ? false : completed >= check.minCompleted);
    return {
      market: check.market,
      label: check.label,
      httpStatus: res.status,
      ok,
      cards: Array.isArray(json.cards) ? json.cards.length : null,
      completed,
      requested: ex.requestedCount ?? null,
      dataSuccess: ex.dataSuccessCount ?? null,
      providerError: ex.providerErrorCount ?? null,
      timeoutCount: ex.timeoutCount ?? null,
      elapsedMs: ex.elapsedMs ?? null,
      unstable,
      error: json.error ?? null,
      message: typeof json.message === 'string' ? json.message.slice(0, 90) : null,
      elapsedWallMs: Date.now() - startedAt,
    };
  } catch (error) {
    return { market: check.market, label: check.label, ok: false, error: String(error).slice(0, 120) };
  }
}

async function main() {
  mkdirSync(REPORT_DIR, { recursive: true });
  const token = await loginToken();
  const results = [];
  for (const check of CHECKS) {
    let row = await probeOnce(check, token);
    // HTTP 200 부분 타임아웃(공급자 순간 지연)은 5초 뒤 한 번만 다시 확인한다.
    // 재시도도 실패하면 실제 장애로 간주해 그대로 실패 처리한다.
    if (!row.ok && (row.httpStatus === 502 || (!row.error && row.httpStatus === 200 && ((row.timeoutCount ?? 0) > 0 || (row.providerError ?? 0) > 0 || row.unstable)))) {
      const first = { completed: row.completed, timeoutCount: row.timeoutCount, elapsedMs: row.elapsedMs };
      await sleep(5000);
      const retry = await probeOnce(check, token);
      row = { ...retry, retried: true, firstAttempt: first };
    }
    results.push(row);
    await sleep(13000);
  }
  const summary = {
    at: new Date().toISOString(),
    ok: results.every((r) => r.ok),
    results,
  };
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16);
  writeFileSync(path.join(REPORT_DIR, `${stamp}.json`), `${JSON.stringify(summary, null, 1)}\n`);
  writeFileSync(path.join(REPORT_DIR, 'latest.json'), `${JSON.stringify(summary, null, 1)}\n`);
  appendFileSync(path.join(REPORT_DIR, 'history.jsonl'), `${JSON.stringify({ at: summary.at, ok: summary.ok, fails: results.filter((r) => !r.ok).map((r) => r.label) })}\n`);
  if (!summary.ok) {
    const fails = results.filter((r) => !r.ok).map((r) => `${r.label}: ${r.error || (r.unstable ? '공급자 불안정' : '완료 ' + r.completed)}`);
    const sent = await sendOpsAlert(`4시장 신호검색기 자동 점검 실패\n${fails.join('\n')}`);
    console.log(JSON.stringify({ ...summary, alert: sent }));
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify({ at: summary.at, ok: true, results: results.map((r) => `${r.label} cards=${r.cards} completed=${r.completed} ${r.elapsedMs}ms`) }));
  }
}

main().catch(async (error) => {
  console.log(JSON.stringify({ ok: false, fatal: String(error).slice(0, 200) }));
  await sendOpsAlert(`4시장 자동 점검 실행 오류: ${String(error).slice(0, 160)}`);
  process.exitCode = 1;
});
