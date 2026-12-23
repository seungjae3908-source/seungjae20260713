#!/usr/bin/env node
/**
 * 키움 투자자별 매매동향(ka10045) 수집기 — 국내 종목의 기관·외국인 순매매를 일별로 저장한다.
 *
 * 왜: ML 피처가 가격/거래량만 봐서 '누가 사고 있는지'를 모른다. 수급은 공개 데이터로 확인 가능하다.
 *
 * 경계:
 *  - 읽기 전용 TR(ka10045)만 호출한다. 주문·계좌 TR 은 쓰지 않는다.
 *  - 값을 해석해 새 숫자를 만들지 않는다. 응답 필드를 그대로 저장하고, 단위가 확인되지 않은 필드는 raw 로 둔다.
 *  - 같은 날짜 행은 다시 쓰지 않는다(멱등). 실패한 종목은 그대로 실패로 남긴다(조용히 0으로 채우지 않는다).
 *
 * 실행: node ops/flows/collect-kiwoom-flows.mjs [--symbols 005930,000660] [--out /opt/stock-app/data/ml/flows]
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const DEFAULT_SYMBOLS = '005930,000660,035420,005380,051910,207940,005490,012330,006400,068270,035720,105560,000270,012450,034020,373220,015760,055550,086790,017670,030200,003550,011200,010130,009150,011070,003670,096770,000100,259960,003490,011170,000810,032640,018880,241560,000120,004020,001040,028260,010140,042660,064350,047050,271560,090430,161390,079550,047810,103140,009830,001570,000080,004990,069960,139480,023530,282330,007070,097950';

function arg(name, fallback) {
  const inline = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (inline) return inline.slice(name.length + 3);
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

function ymd(date) {
  const kst = new Date(date.getTime() + 9 * 3600 * 1000);
  return kst.toISOString().slice(0, 10).replace(/-/g, '');
}

const BASE = (process.env.KIWOOM_BASE_URL || 'https://lsj119.duckdns.org/kiwoom').replace(/\/$/u, '');
const PROXY_KEY = (process.env.KIWOOM_PROXY_KEY || '').trim();
const APP_KEY = (process.env.KIWOOM_APP_KEY || '').trim();
const APP_SECRET = (process.env.KIWOOM_APP_SECRET || '').trim();
const OUT_DIR = arg('out', '/opt/stock-app/data/ml/flows');
// --symbols 미지정 시 기본 대형주 + 현재 감시목록(kr_watchlist, 직전 스캔 후보)을 합집합으로 수집한다.
// (감시목록이 바뀌어도 수급 파일이 없어 신호에서 수급을 못 보는 일을 줄인다)
function readWatchlistCodes(file) {
  try {
    const j = JSON.parse(readFileSync(file, 'utf8'));
    const list = Array.isArray(j) ? j : (j.items || j.candidates || j.symbols || []);
    return (Array.isArray(list) ? list : [])
      .map((x) => String(typeof x === 'string' ? x : (x?.code || x?.symbol || '')))
      .filter((c) => /^\d{6}$/.test(c));
  } catch {
    return [];
  }
}
const SYMBOLS_ARG = arg('symbols', null);
const SYMBOLS = SYMBOLS_ARG
  ? String(SYMBOLS_ARG).split(',').map((s) => s.trim()).filter(Boolean)
  : [...new Set([
      ...DEFAULT_SYMBOLS.split(','),
      ...readWatchlistCodes('/root/kr_watchlist.json'),
      ...readWatchlistCodes('/root/kr_stock_scan_latest.json'),
    ])];
const DAYS = Number(arg('days', '60'));
// 최근 N일은 다시 받아 덮어쓴다. 장 시작 전에 수집된 '오늘 행'은 일별 순매매가 0으로 비어 있어
// 한 번 저장되면 영원히 0으로 남기 때문이다(2026-12-18 실측: 거래량·순매매 0, 누적값만 존재).
const REFRESH_DAYS = Number(arg('refresh-days', '15'));

if (!PROXY_KEY || !APP_KEY || !APP_SECRET) {
  console.error('KIWOOM_* 환경변수 없음 — 수집 중단(빈 값으로 대체하지 않는다).');
  process.exit(2);
}

async function token() {
  const res = await fetch(`${BASE}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-proxy-key': PROXY_KEY },
    body: JSON.stringify({ grant_type: 'client_credentials', appkey: APP_KEY, secretkey: APP_SECRET }),
    signal: AbortSignal.timeout(20_000),
  });
  const body = await res.json();
  if (!body?.token) throw new Error(`TOKEN_FAILED:${body?.return_msg ?? res.status}`);
  return body.token;
}

async function fetchFlows(tk, symbol) {
  const end = new Date();
  const start = new Date(end.getTime() - DAYS * 86_400_000);
  const res = await fetch(`${BASE}/api/dostk/mrkcond`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-proxy-key': PROXY_KEY,
      authorization: `Bearer ${tk}`,
      'api-id': 'ka10045',
    },
    body: JSON.stringify({
      stk_cd: symbol,
      strt_dt: ymd(start),
      end_dt: ymd(end),
      amt_qty_tp: '1',
      trde_tp: '0',
      unit_tp: '1',
      orgn_prsm_unp_tp: '1',
      for_prsm_unp_tp: '1',
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const body = await res.json();
  if (body?.return_code !== 0) throw new Error(`API_${body?.return_code}:${body?.return_msg}`);
  return body;
}

function toNumber(v) {
  const n = Number(String(v ?? '').replace(/[+,]/g, ''));
  return Number.isFinite(n) ? n : null;
}

async function main() {
  const tk = await token();
  await mkdir(OUT_DIR, { recursive: true });
  const summary = [];
  for (const symbol of SYMBOLS) {
    const file = path.join(OUT_DIR, `${symbol}.jsonl`);
    const existing = new Map();
    try {
      for (const line of (await readFile(file, 'utf8')).split('\n')) {
        if (!line.trim()) continue;
        try { const row = JSON.parse(line); existing.set(row.dt, row); } catch { /* 깨진 줄 skip */ }
      }
    } catch { /* 첫 수집 */ }
    try {
      const body = await fetchFlows(tk, symbol);
      const rows = Array.isArray(body.stk_orgn_trde_trnsn) ? body.stk_orgn_trde_trnsn : [];
      let added = 0;
      let refreshed = 0;
      const todayKst = ymd(new Date());
      const refreshFrom = ymd(new Date(Date.now() - REFRESH_DAYS * 86_400_000));
      for (const row of rows) {
        const dt = String(row.dt ?? '');
        if (!/^\d{8}$/.test(dt)) continue;
        // 당일 행은 장 마감 전이면 미완성(거래량·순매매 0)일 수 있으므로 저장하지 않는다.
        if (dt >= todayKst) continue;
        const volume = toNumber(row.trde_qty);
        const complete = volume != null && volume > 0;
        const had = existing.has(dt);
        if (had && !(complete && dt >= refreshFrom)) continue;
        if (had && complete) refreshed += 1;
        existing.set(dt, {
          dt,
          close: toNumber(row.close_pric),
          fluRt: toNumber(row.flu_rt),
          volume: toNumber(row.trde_qty),
          // 단위는 응답 주석이 없어 확인 전이다. 원값 그대로 저장하고 해석하지 않는다.
          instNetDaily: toNumber(row.orgn_daly_nettrde_qty),
          foreignNetDaily: toNumber(row.for_daly_nettrde_qty),
          instAcc: toNumber(row.orgn_dt_acc),
          foreignAcc: toNumber(row.for_dt_acc),
          foreignLimitExhaustRt: toNumber(row.limit_exh_rt),
          instAvgPrice: toNumber(body.orgn_prsm_avg_pric),
          foreignAvgPrice: toNumber(body.for_prsm_avg_pric),
          collectedAt: new Date().toISOString(),
        });
        if (!had) added += 1;
      }
      const ordered = [...existing.values()].sort((a, b) => (a.dt < b.dt ? -1 : 1));
      await writeFile(file, ordered.map((r) => JSON.stringify(r)).join('\n') + (ordered.length ? '\n' : ''), 'utf8');
      summary.push({ symbol, fetched: rows.length, added, refreshed, total: ordered.length });
    } catch (error) {
      summary.push({ symbol, error: error instanceof Error ? error.message : 'UNKNOWN' });
    }
    // 거래소 API 과호출 방지(60종목 순차 호출).
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  const failed = summary.filter((s) => s.error).length;
  console.log(JSON.stringify({ at: new Date().toISOString(), out: OUT_DIR, symbols: summary.length, failed, summary }, null, 2));
  if (failed === summary.length) process.exitCode = 2;
}

void main();
