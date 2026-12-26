#!/usr/bin/env node
/**
 * 키움 투자자별 매매동향(ka10045) 과거 이력 백필 수집기 (읽기 전용)
 *
 * 왜: collect-kiwoom-flows.mjs 는 최근 구간(기본 60일)만 받는다. ka10045 는 1회 호출당 약 100행 한도라
 *     10년 이력을 얻으려면 기간을 잘라 여러 번 호출해야 한다(2026-12-26 실측: 분기 창 1회 호출로 58~62행 반환).
 *
 * 원칙:
 *  - 읽기 전용 TR(ka10045)만 호출한다. 주문·계좌 TR 없음.
 *  - 기존 파일의 행은 건드리지 않는다. 없는 날짜(dt)만 추가한다(멱등).
 *  - 유량 제한(API_5)은 대기 후 재시도하고, 최종 실패는 그대로 기록한다(0으로 채우지 않음).
 *  - 진행 상태는 ops/flows/backfill-state.json 에 남긴다(재시작 시 이어서).
 *
 * 실행: node ops/flows/collect-kiwoom-flows-backfill.mjs [--years 10] [--pace-ms 350] [--max-calls 5000] [--symbols a,b,c]
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { appendFile } from 'node:fs/promises';
import path from 'node:path';

const BASE = (process.env.KIWOOM_BASE_URL || 'https://lsj119.duckdns.org/kiwoom').replace(/\/$/u, '');
const PK = (process.env.KIWOOM_PROXY_KEY || '').trim();
const AK = (process.env.KIWOOM_APP_KEY || '').trim();
const AS = (process.env.KIWOOM_APP_SECRET || '').trim();
const OUT_DIR = '/opt/stock-app/data/ml/flows';
const STATE_PATH = '/root/seungjae20260713/ops/flows/backfill-state.json';

function arg(name, fb) {
  const inline = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (inline) return inline.slice(name.length + 3);
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fb;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ymd = (d) => new Date(d.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10).replace(/-/g, '');
function toNumber(v) { const n = Number(String(v ?? '').replace(/[+,]/g, '')); return Number.isFinite(n) ? n : null; }

const YEARS = Number(arg('years', '10'));
const PACE_MS = Number(arg('pace-ms', '350'));
const MAX_CALLS = Number(arg('max-calls', '100000'));
const WINDOW_DAYS = Number(arg('window-days', '120'));
const SYMBOLS_ARG = arg('symbols', null);

if (!PK || !AK || !AS) { console.error('KIWOOM_* 환경변수 없음 — 중단'); process.exit(2); }

const UNIVERSE = JSON.parse(readFileSync('/root/seungjae20260713/data/all-market-research/universe.json', 'utf8')).lanes.KR.symbols.map((x) => x.symbol);
const SYMBOLS = SYMBOLS_ARG ? String(SYMBOLS_ARG).split(',').filter(Boolean) : UNIVERSE;

async function token() {
  const res = await fetch(`${BASE}/oauth2/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-proxy-key': PK },
    body: JSON.stringify({ grant_type: 'client_credentials', appkey: AK, secretkey: AS }),
    signal: AbortSignal.timeout(20_000),
  });
  const body = await res.json();
  if (!body?.token) throw new Error(`TOKEN_FAILED:${body?.return_msg ?? res.status}`);
  return body.token;
}

async function fetchWindow(tk, symbol, startYmd, endYmd) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const res = await fetch(`${BASE}/api/dostk/mrkcond`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-proxy-key': PK, authorization: `Bearer ${tk}`, 'api-id': 'ka10045' },
      body: JSON.stringify({ stk_cd: symbol, strt_dt: startYmd, end_dt: endYmd, amt_qty_tp: '1', trde_tp: '0', unit_tp: '1', orgn_prsm_unp_tp: '1', for_prsm_unp_tp: '1' }),
      signal: AbortSignal.timeout(20_000),
    });
    const body = await res.json();
    if (body?.return_code === 0) return body;
    const msg = String(body?.return_msg ?? '');
    if (/유량|개수를 초과|요청/.test(msg)) { await sleep(1200 * (attempt + 1)); continue; }
    throw new Error(`API_${body?.return_code}:${msg}`);
  }
  throw new Error('RATE_LIMIT_RETRIES_EXHAUSTED');
}

function existingDates(file) {
  const set = new Set();
  if (!existsSync(file)) return set;
  for (const l of readFileSync(file, 'utf8').split('\n')) {
    if (!l.trim()) continue;
    try { const j = JSON.parse(l); if (j.dt) set.add(String(j.dt)); } catch { /* skip */ }
  }
  return set;
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  const state = existsSync(STATE_PATH) ? JSON.parse(readFileSync(STATE_PATH, 'utf8')) : { symbols: {} };
  const tk = await token();
  const now = new Date();
  const floor = new Date(now.getTime() - YEARS * 365.25 * 86400000);
  let calls = 0, addedTotal = 0, doneSymbols = 0, failedSymbols = 0;
  const t0 = Date.now();

  console.log(JSON.stringify({ event: 'start', symbols: SYMBOLS.length, years: YEARS, windowDays: WINDOW_DAYS, paceMs: PACE_MS, maxCalls: MAX_CALLS, floor: ymd(floor) }));

  for (const symbol of SYMBOLS) {
    if (calls >= MAX_CALLS) break;
    const file = path.join(OUT_DIR, `${symbol}.jsonl`);
    const have = existingDates(file);
    const st = state.symbols[symbol] ?? {};
    // 이미 백필된 가장 오래된 날짜(없으면 파일의 최소 dt)
    let earliest = st.backfillFrom ? new Date(`${st.backfillFrom.slice(0, 4)}-${st.backfillFrom.slice(4, 6)}-${st.backfillFrom.slice(6, 8)}T00:00:00+09:00`) : null;
    if (!earliest && have.size) {
      const minDt = [...have].sort()[0];
      earliest = new Date(`${minDt.slice(0, 4)}-${minDt.slice(4, 6)}-${minDt.slice(6, 8)}T00:00:00+09:00`);
    }
    let cursorEnd = earliest ? new Date(earliest.getTime() - 86400000) : now;
    let symbolAdded = 0, symbolFailed = false;
    while (calls < MAX_CALLS && cursorEnd > floor) {
      const cursorStart = new Date(Math.max(floor.getTime(), cursorEnd.getTime() - WINDOW_DAYS * 86400000));
      let body;
      try { body = await fetchWindow(tk, symbol, ymd(cursorStart), ymd(cursorEnd)); }
      catch (e) { symbolFailed = true; console.log(JSON.stringify({ event: 'fail', symbol, err: String(e.message || e) })); break; }
      calls++;
      const rows = body.stk_orgn_trde_trnsn || [];
      const lines = [];
      for (const row of rows) {
        const dt = String(row.dt ?? '');
        if (!/^\d{8}$/.test(dt) || have.has(dt)) continue;
        const volume = toNumber(row.trde_qty);
        if (!(volume != null && volume > 0)) continue;
        have.add(dt);
        lines.push(JSON.stringify({
          dt, close: toNumber(row.close_pric), fluRt: toNumber(row.flu_rt), volume,
          instNetDaily: toNumber(row.orgn_daly_nettrde_qty), foreignNetDaily: toNumber(row.for_daly_nettrde_qty),
          instAcc: toNumber(row.orgn_dt_acc), foreignAcc: toNumber(row.for_dt_acc),
          foreignLimitExhaustRt: toNumber(row.limit_exh_rt),
          instAvgPrice: toNumber(body.orgn_prsm_avg_pric), foreignAvgPrice: toNumber(body.for_prsm_avg_pric),
          collectedAt: new Date().toISOString(), source: 'ka10045-backfill',
        }));
      }
      if (lines.length) {
        await appendFile(file, lines.join('\n') + '\n');
        symbolAdded += lines.length; addedTotal += lines.length;
      }
      cursorEnd = new Date(cursorStart.getTime() - 86400000);
      await sleep(PACE_MS);
    }
    // 파일 정렬 유지: 이어붙인 행은 과거 날짜이므로 파일 전체를 dt 오름차순으로 다시 정렬해 저장
    if (symbolAdded > 0) {
      const all = [];
      for (const l of readFileSync(file, 'utf8').split('\n')) { if (!l.trim()) continue; try { all.push(JSON.parse(l)); } catch { /* skip */ } }
      const uniq = new Map(all.map((r) => [String(r.dt), r]));
      const sorted = [...uniq.values()].sort((a, b) => (String(a.dt) < String(b.dt) ? -1 : 1));
      writeFileSync(file, sorted.map((r) => JSON.stringify(r)).join('\n') + '\n');
    }
    const minDt = have.size ? [...have].sort()[0] : null;
    state.symbols[symbol] = { backfillFrom: minDt, rows: have.size, updatedAt: new Date().toISOString() };
    if (symbolFailed) failedSymbols++; else doneSymbols++;
    if (calls % 200 === 0) {
      writeFileSync(STATE_PATH, JSON.stringify(state));
      console.log(JSON.stringify({ event: 'progress', calls, addedTotal, doneSymbols, failedSymbols, elapsedMin: Math.round((Date.now() - t0) / 60000) }));
    }
  }
  writeFileSync(STATE_PATH, JSON.stringify(state));
  console.log(JSON.stringify({ event: 'done', calls, addedTotal, doneSymbols, failedSymbols, elapsedMin: Math.round((Date.now() - t0) / 60000), maxCallsHit: calls >= MAX_CALLS }));
}

main().catch((e) => { console.error(JSON.stringify({ event: 'fatal', err: String(e?.message || e) })); process.exit(1); });
