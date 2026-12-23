import fs from 'node:fs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DAY = 24 * 3600e3;
const H4 = 4 * 3600e3;

/* ── 지표 ── */
function ema(arr, n) {
  const k = 2 / (n + 1); let prev = arr[0]; const out = [];
  for (let i = 0; i < arr.length; i += 1) { prev = i === 0 ? arr[0] : arr[i] * k + prev * (1 - k); out.push(prev); }
  return out;
}
function atrPct(bars, i, n = 14) {
  if (i < n) return null;
  let s = 0;
  for (let j = i - n + 1; j <= i; j += 1) {
    const prevC = bars[j - 1].c;
    const tr = Math.max(bars[j].h - bars[j].l, Math.abs(bars[j].h - prevC), Math.abs(bars[j].l - prevC));
    s += tr;
  }
  return (s / n) / bars[i].c * 100;
}
function median(a) { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; }

/* 닫힌 봉만 사용: 봉 종료시각(bar.t + dur) <= signalTime */
function regimeAt(dailyBars, fourHBars, t, durDay = DAY, dur4 = H4) {
  const d = dailyBars.filter((b) => b.t + durDay <= t);
  if (d.length < 60) return null;
  const closes = d.map((b) => b.c);
  const e20 = ema(closes, 20), e50 = ema(closes, 50);
  const i = d.length - 1;
  const atrNow = atrPct(d, i, 14);
  const atrHist = [];
  for (let j = Math.max(14, i - 80); j <= i; j += 1) { const v = atrPct(d, j, 14); if (v != null) atrHist.push(v); }
  const med = median(atrHist);
  const r = {
    dClose: closes[i], e20: e20[i], e50: e50[i],
    trendUp: closes[i] > e50[i],
    emaStack: e20[i] > e50[i],
    ret20: closes[i] / closes[i - 20] - 1,
    atrPct: atrNow,
    volHigh: atrNow != null && med != null ? atrNow > med : null,
  };
  if (fourHBars && fourHBars.length) {
    const h = fourHBars.filter((b) => b.t + dur4 <= t);
    if (h.length >= 50) {
      const hc = h.map((b) => b.c);
      const he50 = ema(hc, 50); const hi = h.length - 1;
      r.h4TrendUp = hc[hi] > he50[hi];
      r.h4Ret6 = hc[hi] / hc[Math.max(0, hi - 6)] - 1;
    } else r.h4TrendUp = null;
  }
  return r;
}

/* ── 데이터 로더 ── */
async function getJson(url, tries = 4) {
  for (let a = 0; a < tries; a += 1) {
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; lsj-quant/1.0)' } }).catch(() => null);
    if (!r) { await sleep(600 * (a + 1)); continue; }
    if (r.status === 429 || r.status === 503) { await sleep(1400 * (a + 1)); continue; }
    const j = await r.json().catch(() => null);
    if (j) return j;
    await sleep(400);
  }
  return null;
}
async function bitgetBars(symbol, granularity, endTime, limit = 200) {
  const url = `https://api.bitget.com/api/v2/mix/market/history-candles?symbol=${symbol}&productType=USDT-FUTURES&granularity=${granularity}&endTime=${Math.floor(endTime)}&limit=${limit}`;
  const j = await getJson(url);
  const arr = (j?.data || []).map((c) => ({ t: +c[0], h: +c[2], l: +c[3], c: +c[4] })).sort((x, y) => x.t - y.t);
  return arr;
}
async function upbitBars(market, signalMs, minutes = 15, count = 200) {
  const to = new Date(Math.min(signalMs + DAY, Date.now())).toISOString().slice(0, 19);
  for (let a = 0; a < 5; a += 1) {
    const r = await fetch(`https://api.upbit.com/v1/candles/minutes/${minutes}?market=${market}&to=${to}&count=${count}`, { headers: { accept: 'application/json' } }).catch(() => null);
    if (!r) { await sleep(500 * (a + 1)); continue; }
    if (r.status === 429) { await sleep(1500 * (a + 1)); continue; }
    const j = await r.json().catch(() => null);
    if (!Array.isArray(j)) { await sleep(400); continue; }
    return j.map((c) => ({ t: Date.parse(c.candle_date_time_utc + 'Z'), h: c.high_price, l: c.low_price, c: c.trade_price })).sort((x, y) => x.t - y.t);
  }
  return [];
}
async function yahooDaily(sym) {
  const j = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1d&range=1y`);
  const res = j?.chart?.result?.[0]; if (!res) return [];
  const ts = res.timestamp || []; const q = res.indicators.quote[0] || {};
  return ts.map((t, i) => ({ t: t * 1000, h: q.high?.[i], l: q.low?.[i], c: q.close?.[i] }))
    .filter((b) => [b.h, b.l, b.c].every(Number.isFinite));
}
async function yahoo60(sym) {
  const j = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=60m&range=3mo`);
  const res = j?.chart?.result?.[0]; if (!res) return [];
  const ts = res.timestamp || []; const q = res.indicators.quote[0] || {};
  return ts.map((t, i) => ({ t: t * 1000, h: q.high?.[i], l: q.low?.[i], c: q.close?.[i] }))
    .filter((b) => [b.h, b.l, b.c].every(Number.isFinite));
}

/* ── 시뮬레이션 ── */
const TARGETS = [0.5, 0.75, 1.0, 1.25, 1.5, 2.0];
function simulate({ side, entry, stop, entryMs, bars, horizonMs = DAY, costBps }) {
  const risk = Math.abs(entry - stop);
  const dir = side === 'SHORT' ? -1 : 1;
  const fwd = bars.filter((b) => b.t >= entryMs && b.t <= entryMs + horizonMs);
  if (fwd.length < 2 || !(risk > 0)) return null;
  const riskPct = risk / entry * 100;
  const costPct = costBps / 100;
  // MFE/MAE (R 단위)
  let mfe = 0, mae = 0, mfeT = null, mfe4 = 0, mfe2 = 0;
  for (const b of fwd) {
    const fav = dir === 1 ? (b.h - entry) / risk : (entry - b.l) / risk;
    const adv = dir === 1 ? (entry - b.l) / risk : (b.h - entry) / risk;
    if (fav > mfe) { mfe = fav; mfeT = (b.t + 900e3 - entryMs) / 60000; }
    if (adv > mae) mae = adv;
    const aged = b.t - entryMs;
    if (aged < 4 * 3600e3 && fav > mfe4) mfe4 = fav;
    if (aged < 2 * 3600e3 && fav > mfe2) mfe2 = fav;
  }
  const sweep = {};
  for (const m of TARGETS) {
    const tp = dir === 1 ? entry + risk * m : entry - risk * m;
    let out = 'TIMEOUT', retPct = null;
    for (const b of fwd) {
      const hitStop = dir === 1 ? b.l <= stop : b.h >= stop;
      const hitTp = dir === 1 ? b.h >= tp : b.l <= tp;
      if (hitStop) { out = 'LOSS'; retPct = -riskPct; break; }   // 동시 도달은 보수적으로 손절 우선
      if (hitTp) { out = 'WIN'; retPct = m * riskPct; break; }
    }
    if (out === 'TIMEOUT') { const lastC = fwd[fwd.length - 1].c; retPct = dir === 1 ? (lastC - entry) / entry * 100 : (entry - lastC) / entry * 100; }
    sweep[m] = { out, retPct: +retPct.toFixed(3), netPct: +(retPct - costPct).toFixed(3) };
  }
  // 시간손절 시나리오(4시간 후 종가 청산)
  const b4 = fwd.filter((b) => b.t <= entryMs + 4 * 3600e3);
  let timeExit4 = null;
  if (b4.length) { const c = b4[b4.length - 1].c; timeExit4 = +(dir === 1 ? (c - entry) / entry * 100 : (entry - c) / entry * 100).toFixed(3); }
  return { riskPct: +riskPct.toFixed(2), mfe: +mfe.toFixed(2), mae: +mae.toFixed(2), mfeT, mfe2: +mfe2.toFixed(2), mfe4: +mfe4.toFixed(2), sweep, timeExit4 };
}

/* ── 메인 ── */
const tasks = [];
// 레짐 기준 데이터 (닫힌 봉만 사용)
console.log('[regime] fetching...');
const btc1d = await bitgetBars('BTCUSDT', '1D', Date.now());
const btc4h = await bitgetBars('BTCUSDT', '4H', Date.now());
const spy1d = await yahooDaily('SPY');
const spy60 = await yahoo60('SPY');
const ks1d = await yahooDaily('^KS11');
const ks60 = await yahoo60('^KS11');
console.log('regime bars', { btc1d: btc1d.length, btc4h: btc4h.length, spy1d: spy1d.length, spy60: spy60.length, ks1d: ks1d.length, ks60: ks60.length });
fs.writeFileSync('/tmp/quant-regime-bars.json', JSON.stringify({ btc1d, btc4h, spy1d, spy60, ks1d, ks60 }));

/* FUTURES: 현재 v2 A + 게이트 통과 후보 */
const fut = JSON.parse(fs.readFileSync('/tmp/fut-hist-eval2.json', 'utf8')).filter((r) => r.pass);
console.log('[FUTURES] signals', fut.length);
const futOut = [];
for (let i = 0; i < fut.length; i += 1) {
  const r = fut[i]; const t0 = Date.parse(r.c.scannedAt);
  const side = r.side;
  const bars = await bitgetBars(r.c.symbol, '15m', t0 + DAY);
  const sim = simulate({ side, entry: r.c.entryRef, stop: r.c.stopRef, entryMs: t0, bars, costBps: 12 });
  if (sim) futOut.push({ lane: 'FUTURES', side, symbol: r.c.symbol, t: t0, scannedAt: r.c.scannedAt, stopPct: r.c.stopDistPct, tags: r.c.tags, regime: regimeAt(btc1d, btc4h, t0), ...sim });
  await sleep(55);
  if (i % 40 === 0) { console.log('fut', i, '/', fut.length); fs.writeFileSync('/tmp/quant-mfe-crypto.json', JSON.stringify({ fut: futOut, spot: [] })); }
}
fs.writeFileSync('/tmp/quant-mfe-crypto.json', JSON.stringify({ fut: futOut, spot: [] }));

/* SPOT: A등급 */
const spot = JSON.parse(fs.readFileSync('/tmp/spot-hist-15m.json', 'utf8'));
console.log('[SPOT] signals', spot.length);
const spotOut = [];
for (let i = 0; i < spot.length; i += 1) {
  const r = spot[i]; const t0 = Date.parse(r.c.scannedAt);
  const bars = await upbitBars(r.c.symbol, t0, 15, 200);
  const sim = simulate({ side: 'LONG', entry: r.c.entryRef, stop: r.c.stopRef, entryMs: t0, bars, costBps: 20 });
  if (sim) spotOut.push({ lane: 'SPOT', side: 'LONG', symbol: r.c.symbol, t: t0, scannedAt: r.c.scannedAt, stopPct: r.c.stopDistPct, score: r.c.score, tags: r.c.tags, regime: regimeAt(btc1d, btc4h, t0), ...sim });
  await sleep(90);
  if (i % 40 === 0) { console.log('spot', i, '/', spot.length); fs.writeFileSync('/tmp/quant-mfe-crypto.json', JSON.stringify({ fut: futOut, spot: spotOut })); }
}
fs.writeFileSync('/tmp/quant-mfe-crypto.json', JSON.stringify({ fut: futOut, spot: spotOut }));

/* KR / US: 캐시된 60m 봉 사용 */
const cache = JSON.parse(fs.readFileSync('/tmp/hist-candles.json', 'utf8'));
const stockRows = JSON.parse(fs.readFileSync('/tmp/kr-us-history-eval.json', 'utf8'));
function vetoKr(c) {
  const tags = c.tags || [];
  for (const t of tags) {
    const m = String(t).match(/^RSI_UP_([0-9.]+)/i);
    if (m && Number(m[1]) >= 50) return 'RSI_UP_HIGH';
  }
  if (tags.some((t) => /^LOWER_WICK/i.test(String(t)))) return 'LOWER_WICK';
  if (!tags.some((t) => /^(?:BULL_CANDLE|BOUNCE_CANDLE)/i.test(String(t)))) return 'NO_BULL_CANDLE';
  return null;
}
const krOut = [], usOut = [];
for (const r of stockRows) {
  const c = r.c; const lane = c.lane; const t0 = Date.parse(c.scannedAt);
  const bars = lane === 'US' ? (cache[c.symbol.replace('.', '-')] || []) : (cache[`${c.symbol}.KS`]?.length ? cache[`${c.symbol}.KS`] : cache[`${c.symbol}.KQ`] || []);
  if (!bars.length) continue;
  const sim = simulate({ side: c.side || 'LONG', entry: c.entryRef, stop: c.stopRef, entryMs: t0, bars, costBps: lane === 'KR' ? 33 : 6 });
  if (!sim) continue;
  const reg = lane === 'KR' ? regimeAt(ks1d, ks60, t0, DAY, 3600e3) : regimeAt(spy1d, spy60, t0, DAY, 3600e3);
  const row = { lane, side: c.side || 'LONG', symbol: c.symbol, t: t0, scannedAt: c.scannedAt, grade: c.grade, score: c.score, stopPct: c.stopDistPct, tags: c.tags, krVeto: lane === 'KR' ? vetoKr(c) : null, regime: reg, ...sim };
  if (lane === 'KR') krOut.push(row); else usOut.push(row);
}
fs.writeFileSync('/tmp/quant-mfe-stock.json', JSON.stringify({ kr: krOut, us: usOut }));
console.log('DONE', { fut: futOut.length, spot: spotOut.length, kr: krOut.length, us: usOut.length });
