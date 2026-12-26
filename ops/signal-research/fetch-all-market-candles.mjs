#!/usr/bin/env node
// 전 종목 캔들 수집기 (연구 전용 · 공개 API만 · 합성/보간 없음)
//  - KR/US: Yahoo Finance public chart (KR은 .KS → .KQ 순으로 시도)
//  - SPOT: Upbit KRW 마켓 (1D/240m/60m)
//  - FUTURES: Bitget USDT-FUTURES (60m/4H)
// 사용: node fetch-all-market-candles.mjs --lane=KR --tf=1D,60m [--limit=5] [--force]
// 재개(resume): 이미 받은 파일(행 300+)은 건너뛴다. 진행 로그는 OUT/manifest-<lane>.jsonl
import { readFileSync, writeFileSync, mkdirSync, existsSync, appendFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = '/root/seungjae20260713';
const UNIVERSE = path.join(ROOT, 'data/all-market-research/universe.json');
const OUT_DIR = '/opt/stock-app/data/ml/indicator-research/candles-all';

const args = process.argv.slice(2);
const arg = (name, def) => { const a = args.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : def; };
const LANES = (arg('lane', 'KR,US,SPOT,FUTURES')).split(',');
const LIMIT = Number(arg('limit', 0));
const FORCE = args.includes('--force');
const CONCURRENCY = Number(arg('concurrency', 4));
const TF_FILTER = (arg('tf', '') || '').split(',').filter(Boolean);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const finite = Number.isFinite;

const PLAN = {
  KR: { tfs: { '1D': { source: 'yahoo', interval: '1d', range: '10y', minRows: 300 }, '60m': { source: 'yahoo', interval: '60m', range: '730d', minRows: 300 } }, delayMs: 220 },
  US: { tfs: { '1D': { source: 'yahoo', interval: '1d', range: '10y', minRows: 300 }, '60m': { source: 'yahoo', interval: '60m', range: '730d', minRows: 300 } }, delayMs: 220 },
  SPOT: { tfs: { '1D': { source: 'upbit', minutes: 0, bars: 2600, minRows: 300 }, '4H': { source: 'upbit', minutes: 240, bars: 4400, minRows: 300 }, '60m': { source: 'upbit', minutes: 60, bars: 17600, minRows: 300 } }, delayMs: 140 },
  FUTURES: { tfs: { '4H': { source: 'bitget', granularity: '4H', bars: 4400, minRows: 300 }, '60m': { source: 'bitget', granularity: '1H', bars: 17600, minRows: 300 } }, delayMs: 110 },
};

async function getJson(url, tries = 5) {
  let lastErr;
  for (let attempt = 0; attempt < tries; attempt += 1) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 indicator-research' } });
      if (res.status === 429 || res.status === 418) { await sleep(1500 * (attempt + 1)); lastErr = new Error(`HTTP ${res.status}`); continue; }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (error) {
      lastErr = error;
      if (/HTTP 404/u.test(String(error?.message))) break; // 없는 심볼은 즉시 중단(접미사 탐색)
      await sleep(400 * (attempt + 1));
    }
  }
  throw lastErr;
}

/* ── Yahoo ───────────────────────────────────────────── */
async function yahoo(symbol, interval, range) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${interval}&range=${range}&includePrePost=false`;
  const json = await getJson(url);
  const r = json?.chart?.result?.[0];
  const ts = r?.timestamp; const q = r?.indicators?.quote?.[0];
  if (!Array.isArray(ts) || !q) return [];
  const rows = [];
  for (let i = 0; i < ts.length; i += 1) {
    const o = Number(q.open?.[i]); const h = Number(q.high?.[i]); const l = Number(q.low?.[i]); const c = Number(q.close?.[i]); const v = Number(q.volume?.[i]);
    if (![o, h, l, c].every((x) => finite(x) && x > 0)) continue;
    rows.push({ time: ts[i] * 1000, open: o, high: h, low: l, close: c, volume: finite(v) && v > 0 ? v : 0 });
  }
  if (rows.length > 2) rows.pop(); // 진행 중 봉 제거
  return rows;
}

const krSuffixCache = new Map();
const krBoard = new Map((JSON.parse(readFileSync(UNIVERSE, 'utf8')).lanes?.KR?.symbols ?? []).map((s) => [s.symbol, s.board ?? '']));
async function yahooForLane(lane, symbol, interval, range) {
  if (lane === 'US') return yahoo(symbol, interval, range);
  const cached = krSuffixCache.get(symbol);
  if (cached) return yahoo(`${symbol}${cached}`, interval, range);
  const board = krBoard.get(symbol) ?? '';
  const primary = /코스닥|KOSDAQ/iu.test(board) ? '.KQ' : '.KS';
  const secondary = primary === '.KS' ? '.KQ' : '.KS';
  let rows = await yahoo(`${symbol}${primary}`, interval, range);
  if (rows.length >= 300) { krSuffixCache.set(symbol, primary); return rows; }
  rows = await yahoo(`${symbol}${secondary}`, interval, range);
  if (rows.length >= 300) { krSuffixCache.set(symbol, secondary); return rows; }
  return [];
}

/* ── Upbit ──────────────────────────────────────────── */
async function upbit(market, minutes, bars) {
  const all = [];
  let to = null;
  while (all.length < bars) {
    const q = `market=${encodeURIComponent(market)}&count=200${to ? `&to=${encodeURIComponent(to)}` : ''}`;
    const url = minutes === 0
      ? `https://api.upbit.com/v1/candles/days?${q}`
      : minutes === 240 ? `https://api.upbit.com/v1/candles/minutes/240?${q}` : `https://api.upbit.com/v1/candles/minutes/${minutes}?${q}`;
    const data = await getJson(url);
    if (!Array.isArray(data) || data.length === 0) break;
    for (const c of data) all.push({ time: Number(c.timestamp), open: Number(c.opening_price), high: Number(c.high_price), low: Number(c.low_price), close: Number(c.trade_price), volume: Number(c.candle_acc_trade_volume), quoteVolume: Number(c.candle_acc_trade_price) });
    const oldest = new Date(data[data.length - 1].candle_date_time_utc + 'Z').getTime();
    if (data.length < 2 || (to && oldest >= new Date(to).getTime())) break;
    to = data[data.length - 1].candle_date_time_utc;
    await sleep(120);
  }
  const byTime = new Map();
  for (const r of all) byTime.set(r.time, r);
  return [...byTime.values()].sort((a, b) => a.time - b.time).slice(-bars).filter((r) => finite(r.open) && r.open > 0);
}

/* ── Bitget ─────────────────────────────────────────── */
async function bitget(symbol, granularity, bars) {
  const all = [];
  let endTime = Date.now();
  while (all.length < bars) {
    const url = `https://api.bitget.com/api/v2/mix/market/history-candles?symbol=${encodeURIComponent(symbol)}&productType=USDT-FUTURES&granularity=${granularity}&limit=200&endTime=${endTime}`;
    const json = await getJson(url);
    const data = json?.data;
    if (!Array.isArray(data) || data.length === 0) break;
    for (const r of data) all.push({ time: Number(r[0]), open: Number(r[1]), high: Number(r[2]), low: Number(r[3]), close: Number(r[4]), volume: Number(r[5]), quoteVolume: Number(r[6]) });
    const oldest = Number(data[0][0]);
    if (data.length < 2 || oldest >= endTime) break;
    endTime = oldest - 1;
    await sleep(90);
  }
  const byTime = new Map();
  for (const r of all) byTime.set(r.time, r);
  return [...byTime.values()].sort((a, b) => a.time - b.time).slice(-bars).filter((r) => finite(r.open) && r.open > 0);
}

/* ── 메인 루프 ──────────────────────────────────────── */
const universe = JSON.parse(readFileSync(UNIVERSE, 'utf8'));

async function runLane(lane) {
  const plan = PLAN[lane];
  if (!plan) throw new Error(`UNKNOWN_LANE:${lane}`);
  const dir = path.join(OUT_DIR, lane);
  mkdirSync(dir, { recursive: true });
  const manifestPath = path.join(OUT_DIR, `manifest-${lane}.jsonl`);
  let symbols = universe.lanes[lane].symbols.map((s) => s.symbol);
  if (LIMIT > 0) symbols = symbols.slice(0, LIMIT);
  for (const [tf, spec] of Object.entries(plan.tfs)) {
    if (TF_FILTER.length && !TF_FILTER.includes(tf)) continue;
    const todo = symbols.filter((s) => FORCE || !existsSync(path.join(dir, `${s}_${tf}.json`)));
    console.log(`[fetch] ${lane} ${tf} symbols=${symbols.length} todo=${todo.length}`);
    let cursor = 0; let ok = 0; let fail = 0;
    const worker = async () => {
      for (;;) {
        const idx = cursor; cursor += 1;
        if (idx >= todo.length) return;
        const symbol = todo[idx];
        const file = path.join(dir, `${symbol}_${tf}.json`);
        let rows = [];
        let error = null;
        try {
          if (spec.source === 'yahoo') rows = await yahooForLane(lane, symbol, spec.interval, spec.range);
          else if (spec.source === 'upbit') rows = await upbit(symbol, spec.minutes, spec.bars);
          else rows = await bitget(symbol, spec.granularity, spec.bars);
        } catch (e) { error = String(e?.message || e); }
        await sleep(plan.delayMs);
        if (rows.length >= spec.minRows) {
          const out = JSON.stringify({ lane, symbol, timeframe: tf, source: spec.source, rows });
          writeFileSync(file, out);
          ok += 1;
        } else if (rows.length > 0 && rows.length < spec.minRows) {
          writeFileSync(file, JSON.stringify({ lane, symbol, timeframe: tf, source: spec.source, rows, short: true }));
          ok += 1;
        } else {
          fail += 1;
        }
        appendFileSync(manifestPath, `${JSON.stringify({ ts: new Date().toISOString(), lane, tf, symbol, bars: rows.length, error })}\n`);
        if ((ok + fail) % 50 === 0) console.log(`[fetch] ${lane} ${tf} progress ok=${ok} fail=${fail} / ${todo.length}`);
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
    console.log(`[fetch] ${lane} ${tf} DONE ok=${ok} fail=${fail}`);
  }
}

for (const lane of LANES) {
  try { await runLane(lane); } catch (e) { console.error(`[fetch] ${lane} FAILED`, e); }
}
console.log('[fetch] ALL DONE');
