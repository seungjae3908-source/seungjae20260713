#!/usr/bin/env node
/**
 * 4시장 지표 규칙 비교 백테스트 (트레이딩뷰 주요 지표 계열)
 *
 * 원칙:
 *  - 실데이터 공개 API 캔들만 사용한다(합성/추정 데이터 금지). 실패한 심볼은 제외하고 결과에 실패 수를 기록한다.
 *  - 신호는 확정봉 종가에서 계산하고, 진입은 다음 봉 시가(미래 참조 금지).
 *  - 같은 봉에서 TP/SL 동시 도달은 보수적으로 SL 우선.
 *  - 비용(왕복) 차감: FUTURES 12bp, SPOT 20bp, KR 33bp, US 7bp (costs.json 승인값 기준).
 *  - 시간순 전반 60%=train, 후반 40%=test 로 나눠 out-of-sample 성과를 함께 기록한다.
 *  - 지표 규칙은 롱/숏 각각 평가한다. KR/US/SPOT(매수 전용)은 롱만 채점한다.
 *
 * 실행: node ops/signal-research/indicator-study.mjs [--refresh]
 * 출력: data/indicator-study/result.json, docs/reports/indicator-study-2026-12-24.md
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = '/root/seungjae20260713';
const DATA_DIR = path.join(ROOT, 'data/indicator-study');
const CANDLE_DIR = path.join(DATA_DIR, 'candles');
const OUT_JSON = path.join(DATA_DIR, 'result.json');
const OUT_MD = path.join(ROOT, 'docs/reports/indicator-study-2026-12-24.md');
const REFRESH = process.argv.includes('--refresh');
fs.mkdirSync(CANDLE_DIR, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const UA = { 'User-Agent': 'Mozilla/5.0 (compatible; lsj-indicator-study/1.0)' };
async function fetchJson(url, { retries = 3, headers = {} } = {}) {
  let lastErr = null;
  for (let a = 0; a < retries; a += 1) {
    try {
      const r = await fetch(url, { headers, signal: AbortSignal.timeout(12000) });
      if (r.status === 429 || r.status >= 500) { await sleep(1200 * (a + 1)); lastErr = new Error(`HTTP_${r.status}`); continue; }
      if (!r.ok) throw new Error(`HTTP_${r.status}`);
      return await r.json();
    } catch (e) {
      lastErr = e;
      await sleep(600 * (a + 1));
    }
  }
  throw lastErr ?? new Error('FETCH_FAILED');
}

/* ── 캔들 수집 ─────────────────────────────────────────────── */
async function bitgetCandles(symbol, days = 45) {
  const need = days * 24;
  const out = [];
  let endTime = Date.now();
  while (out.length < need) {
    const j = await fetchJson(`https://api.bitget.com/api/v2/mix/market/history-candles?symbol=${symbol}&productType=USDT-FUTURES&granularity=1H&endTime=${endTime}&limit=200`);
    const rows = Array.isArray(j?.data) ? j.data : [];
    if (!rows.length) break;
    const mapped = rows.map((r) => ({ t: Number(r[0]), o: Number(r[1]), h: Number(r[2]), l: Number(r[3]), c: Number(r[4]), v: Number(r[5]) }))
      .filter((c) => c.t < endTime && [c.o, c.h, c.l, c.c].every((x) => Number.isFinite(x) && x > 0));
    if (!mapped.length) break;
    out.push(...mapped);
    const oldest = mapped.reduce((m, c) => Math.min(m, c.t), Infinity);
    if (!Number.isFinite(oldest) || oldest >= endTime) break;
    endTime = oldest - 1;
    await sleep(120);
  }
  return dedupeSort(out).slice(-need);
}

async function upbitCandles(market, days = 45) {
  const need = days * 24;
  const out = [];
  let to = new Date().toISOString();
  while (out.length < need) {
    const j = await fetchJson(`https://api.upbit.com/v1/candles/minutes/60?market=${market}&to=${encodeURIComponent(to)}&count=200`);
    if (!Array.isArray(j) || !j.length) break;
    const mapped = j.map((c) => ({
      t: Date.parse(`${c.candle_date_time_utc}Z`), o: Number(c.opening_price), h: Number(c.high_price),
      l: Number(c.low_price), c: Number(c.trade_price), v: Number(c.candle_acc_trade_volume),
    })).filter((c) => Number.isFinite(c.t) && [c.o, c.h, c.l, c.c].every((x) => Number.isFinite(x) && x > 0));
    if (!mapped.length) break;
    out.push(...mapped);
    const oldest = mapped.reduce((m, c) => Math.min(m, c.t), Infinity);
    if (!Number.isFinite(oldest)) break;
    const next = new Date(oldest - 60000).toISOString();
    if (next >= to) break;
    to = next;
    await sleep(220);
  }
  return dedupeSort(out).slice(-need);
}

async function yahooCandles(symbol, interval, range) {
  const j = await fetchJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${interval}&range=${range}`, { headers: UA });
  const res = j?.chart?.result?.[0];
  const ts = res?.timestamp || [];
  const q = res?.indicators?.quote?.[0] || {};
  return ts.map((t, i) => ({ t: t * 1000, o: q.open?.[i], h: q.high?.[i], l: q.low?.[i], c: q.close?.[i], v: q.volume?.[i] }))
    .filter((c) => Number.isFinite(c.t) && [c.o, c.h, c.l, c.c].every((x) => Number.isFinite(x) && x > 0))
    .sort((a, b) => a.t - b.t);
}
function dedupeSort(rows) {
  const m = new Map();
  for (const r of rows) m.set(r.t, r);
  return [...m.values()].sort((a, b) => a.t - b.t);
}

async function loadCandles(key, fetcher, { days = 0 } = {}) {
  const file = path.join(CANDLE_DIR, `${key}.json`);
  if (!REFRESH && fs.existsSync(file)) {
    try {
      const d = JSON.parse(fs.readFileSync(file, 'utf8'));
      // 요청 기간(days)이 캐시와 다르면 다시 받는다(짧은 캐시로 긴 기간을 대체하지 않는다).
      const rangeOk = !days || (d.rows.length >= days * 18 && (d.days ?? 0) >= days);
      if (Array.isArray(d.rows) && d.rows.length >= 100 && rangeOk && Date.now() - d.savedAt < 12 * 3600e3) return d.rows;
    } catch { /* refetch */ }
  }
  try {
    const rows = await fetcher();
    if (rows.length < 100) return null;
    fs.writeFileSync(file, JSON.stringify({ savedAt: Date.now(), key, days, rows }));
    return rows;
  } catch (e) {
    console.error(`[FETCH_FAIL] ${key}: ${e.message}`);
    return null;
  }
}

/* ── 지표 ─────────────────────────────────────────────────── */
function sma(arr, n) { const out = new Array(arr.length).fill(null); let s = 0; for (let i = 0; i < arr.length; i += 1) { s += arr[i]; if (i >= n) s -= arr[i - n]; if (i >= n - 1) out[i] = s / n; } return out; }
function ema(arr, n) { const out = new Array(arr.length).fill(null); const k = 2 / (n + 1); let prev = null; for (let i = 0; i < arr.length; i += 1) { if (prev === null) { if (i >= n - 1) { let s = 0; for (let j = i - n + 1; j <= i; j += 1) s += arr[j]; prev = s / n; out[i] = prev; } } else { prev = arr[i] * k + prev * (1 - k); out[i] = prev; } } return out; }
function rsi(arr, n) {
  const out = new Array(arr.length).fill(null); let ag = 0, al = 0;
  for (let i = 1; i < arr.length; i += 1) {
    const ch = arr[i] - arr[i - 1]; const g = Math.max(ch, 0), l = Math.max(-ch, 0);
    if (i <= n) { ag += g; al += l; if (i === n) { ag /= n; al /= n; out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al); } }
    else { ag = (ag * (n - 1) + g) / n; al = (al * (n - 1) + l) / n; out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al); }
  }
  return out;
}
function atr(bars, n = 14) {
  const out = new Array(bars.length).fill(null); let prev = null;
  for (let i = 0; i < bars.length; i += 1) {
    const pc = i > 0 ? bars[i - 1].c : bars[i].o;
    const tr = Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - pc), Math.abs(bars[i].l - pc));
    if (i < n) { if (i === n - 1) { let s = 0; for (let j = 0; j <= i; j += 1) { const p = j > 0 ? bars[j - 1].c : bars[j].o; s += Math.max(bars[j].h - bars[j].l, Math.abs(bars[j].h - p), Math.abs(bars[j].l - p)); } prev = s / n; out[i] = prev; } }
    else { prev = (prev * (n - 1) + tr) / n; out[i] = prev; }
  }
  return out;
}
function adx(bars, n = 14) {
  const len = bars.length; const out = new Array(len).fill(null); const pdi = new Array(len).fill(null); const mdi = new Array(len).fill(null);
  let trS = 0, dmPS = 0, dmMS = 0, adxV = null;
  const trArr = [], dmP = [], dmM = [];
  for (let i = 0; i < len; i += 1) {
    const pc = i > 0 ? bars[i - 1].c : bars[i].o; const up = i > 0 ? bars[i].h - bars[i - 1].h : 0; const dn = i > 0 ? bars[i - 1].l - bars[i].l : 0;
    const tr = Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - pc), Math.abs(bars[i].l - pc));
    trArr.push(tr); dmP.push(up > dn && up > 0 ? up : 0); dmM.push(dn > up && dn > 0 ? dn : 0);
    if (i === n) {
      trS = trArr.slice(1, n + 1).reduce((a, b) => a + b, 0); dmPS = dmP.slice(1, n + 1).reduce((a, b) => a + b, 0); dmMS = dmM.slice(1, n + 1).reduce((a, b) => a + b, 0);
    } else if (i > n) { trS = trS - trS / n + tr; dmPS = dmPS - dmPS / n + dmP[i]; dmMS = dmMS - dmMS / n + dmM[i]; }
    if (i >= n && trS > 0) {
      const p = 100 * dmPS / trS, m = 100 * dmMS / trS; pdi[i] = p; mdi[i] = m;
      const dx = (p + m) > 0 ? 100 * Math.abs(p - m) / (p + m) : 0;
      adxV = adxV === null ? dx : (adxV * (n - 1) + dx) / n;
      if (i >= 2 * n) out[i] = adxV;
    }
  }
  return { adx: out, pdi, mdi };
}
function macd(arr) {
  const e12 = ema(arr, 12), e26 = ema(arr, 26);
  const line = arr.map((_, i) => (e12[i] != null && e26[i] != null ? e12[i] - e26[i] : null));
  // 시그널은 MACD 라인이 존재하는 구간부터 9-EMA로 계산한다(0 패딩 금지).
  const first = line.findIndex((v) => v != null);
  const sig = new Array(arr.length).fill(null);
  if (first >= 0) {
    const seg = line.slice(first);
    const k = 2 / 10; let prev = null;
    for (let i = 0; i < seg.length; i += 1) {
      if (i < 8) { if (i === 7) { prev = seg.slice(0, 9).reduce((a, b) => a + b, 0) / 9; sig[first + i] = prev; } }
      else { prev = seg[i] * k + prev * (1 - k); sig[first + i] = prev; }
    }
  }
  return { line, sig, hist: line.map((v, i) => (v != null && sig[i] != null ? v - sig[i] : null)) };
}
function bollinger(arr, n = 20, mult = 2) {
  const mid = sma(arr, n); const upper = new Array(arr.length).fill(null); const lower = new Array(arr.length).fill(null);
  for (let i = n - 1; i < arr.length; i += 1) {
    let s = 0; for (let j = i - n + 1; j <= i; j += 1) s += (arr[j] - mid[i]) ** 2;
    const sd = Math.sqrt(s / n); upper[i] = mid[i] + mult * sd; lower[i] = mid[i] - mult * sd;
  }
  return { mid, upper, lower };
}
function stochastic(bars, n = 14, k = 3, d = 3) {
  const kRaw = new Array(bars.length).fill(null);
  for (let i = n - 1; i < bars.length; i += 1) {
    let hh = -Infinity, ll = Infinity; for (let j = i - n + 1; j <= i; j += 1) { hh = Math.max(hh, bars[j].h); ll = Math.min(ll, bars[j].l); }
    kRaw[i] = hh === ll ? 50 : ((bars[i].c - ll) / (hh - ll)) * 100;
  }
  const kS = sma(kRaw.map((v) => v ?? 50), k).map((v, i) => (kRaw[i] != null ? v : null));
  const dS = sma(kS.map((v) => v ?? 50), d).map((v, i) => (kS[i] != null ? v : null));
  return { k: kS, d: dS };
}
function donchian(bars, n = 20) {
  const hi = new Array(bars.length).fill(null), lo = new Array(bars.length).fill(null);
  for (let i = n; i < bars.length; i += 1) {
    let hh = -Infinity, ll = Infinity; for (let j = i - n; j < i; j += 1) { hh = Math.max(hh, bars[j].h); ll = Math.min(ll, bars[j].l); }
    hi[i] = hh; lo[i] = ll;
  }
  return { hi, lo };
}
function supertrend(bars, period = 10, mult = 3) {
  // 표준 Supertrend(10, 3): 최종 상/하단 밴드를 갱신하고 종가가 밴드를 이탈할 때 방향을 전환한다.
  const at = atr(bars, period);
  const len = bars.length;
  const dir = new Array(len).fill(null);
  const line = new Array(len).fill(null);
  let finalUpper = null, finalLower = null, curDir = null, prevSt = null;
  for (let i = 1; i < len; i += 1) {
    if (at[i] == null) continue;
    const hl2 = (bars[i].h + bars[i].l) / 2;
    const basicUpper = hl2 + mult * at[i];
    const basicLower = hl2 - mult * at[i];
    if (finalUpper === null || finalLower === null) {
      finalUpper = basicUpper; finalLower = basicLower;
    } else {
      finalUpper = (basicUpper < finalUpper || bars[i - 1].c > finalUpper) ? basicUpper : finalUpper;
      finalLower = (basicLower > finalLower || bars[i - 1].c < finalLower) ? basicLower : finalLower;
    }
    if (prevSt === null) {
      curDir = bars[i].c >= finalLower ? 1 : -1;
      prevSt = curDir === 1 ? finalLower : finalUpper;
    } else if (prevSt === finalUpper) {
      curDir = bars[i].c > finalUpper ? 1 : -1;
      prevSt = curDir === 1 ? finalLower : finalUpper;
    } else {
      curDir = bars[i].c >= finalLower ? 1 : -1;
      prevSt = curDir === 1 ? finalLower : finalUpper;
    }
    // 전환 시 finalUpper/Lower 리셋 없이 표준 규칙 유지
    dir[i] = curDir; line[i] = prevSt;
  }
  return { dir, line };
}
function cci(bars, n = 20) {
  const tp = bars.map((b) => (b.h + b.l + b.c) / 3); const ma = sma(tp, n); const out = new Array(bars.length).fill(null);
  for (let i = n - 1; i < bars.length; i += 1) {
    let md = 0; for (let j = i - n + 1; j <= i; j += 1) md += Math.abs(tp[j] - ma[i]); md /= n;
    out[i] = md === 0 ? 0 : (tp[i] - ma[i]) / (0.015 * md);
  }
  return out;
}
function williamsR(bars, n = 14) {
  const out = new Array(bars.length).fill(null);
  for (let i = n - 1; i < bars.length; i += 1) {
    let hh = -Infinity, ll = Infinity; for (let j = i - n + 1; j <= i; j += 1) { hh = Math.max(hh, bars[j].h); ll = Math.min(ll, bars[j].l); }
    out[i] = hh === ll ? -50 : ((hh - bars[i].c) / (hh - ll)) * -100;
  }
  return out;
}
function keltner(bars, n = 20, mult = 2) {
  const mid = ema(bars.map((b) => b.c), n); const at = atr(bars, 10);
  return { mid, upper: mid.map((m, i) => (m != null && at[i] != null ? m + mult * at[i] : null)), lower: mid.map((m, i) => (m != null && at[i] != null ? m - mult * at[i] : null)) };
}

/* ── 규칙 ────────────────────────────────────────────────── */
// 각 규칙은 (ctx, i) => 1(long) | -1(short) | 0(없음)  — i는 확정봉 인덱스(진입은 i+1 시가)
function buildRules(bars) {
  const c = bars.map((b) => b.c), v = bars.map((b) => b.v ?? 0);
  const r14 = rsi(c, 14), r2 = rsi(c, 2), e20 = ema(c, 20), e60 = ema(c, 60), at = atr(bars, 14);
  const ad = adx(bars, 14), mc = macd(c), bb = bollinger(c, 20, 2), st = stochastic(bars, 14, 3, 3), dn = donchian(bars, 20);
  const sup = supertrend(bars, 10, 3), cc = cci(bars, 20), wr = williamsR(bars, 14), kc = keltner(bars, 20, 2);
  const volMa = sma(v, 20);
  const rules = {
    RSI14_REV: (i) => (r14[i] != null && r14[i] < 30 ? 1 : r14[i] != null && r14[i] > 70 ? -1 : 0),
    RSI2_REV: (i) => (r2[i] != null && r2[i] < 10 ? 1 : r2[i] != null && r2[i] > 90 ? -1 : 0),
    BB_TOUCH: (i) => (bb.lower[i] != null && c[i] < bb.lower[i] ? 1 : bb.upper[i] != null && c[i] > bb.upper[i] ? -1 : 0),
    MACD_CROSS: (i) => (mc.hist[i] != null && mc.hist[i - 1] != null ? (mc.hist[i] > 0 && mc.hist[i - 1] <= 0 ? 1 : mc.hist[i] < 0 && mc.hist[i - 1] >= 0 ? -1 : 0) : 0),
    EMA_TREND_PULLBACK: (i) => (e20[i] != null && e60[i] != null && r14[i] != null ? (e20[i] > e60[i] && r14[i] < 40 ? 1 : e20[i] < e60[i] && r14[i] > 60 ? -1 : 0) : 0),
    SUPERTREND_FLIP: (i) => (sup.dir[i] != null && sup.dir[i - 1] != null && sup.dir[i] !== sup.dir[i - 1] ? sup.dir[i] : 0),
    DONCHIAN_BREAK: (i) => (dn.hi[i] != null ? (c[i] > dn.hi[i] ? 1 : c[i] < dn.lo[i] ? -1 : 0) : 0),
    ADX_TREND: (i) => (ad.adx[i] != null && ad.adx[i] > 25 ? (ad.pdi[i] > ad.mdi[i] ? 1 : -1) : 0),
    STOCH_CROSS: (i) => (st.k[i] != null && st.d[i] != null && st.k[i - 1] != null ? (st.k[i] < 25 && st.k[i] > st.d[i] && st.k[i - 1] <= st.d[i - 1] ? 1 : st.k[i] > 75 && st.k[i] < st.d[i] && st.k[i - 1] >= st.d[i - 1] ? -1 : 0) : 0),
    CCI_REV: (i) => (cc[i] != null && cc[i] < -100 ? 1 : cc[i] != null && cc[i] > 100 ? -1 : 0),
    WILLR_REV: (i) => (wr[i] != null && wr[i] < -80 ? 1 : wr[i] != null && wr[i] > -20 ? -1 : 0),
    KELTNER_TOUCH: (i) => (kc.lower[i] != null && c[i] < kc.lower[i] ? 1 : kc.upper[i] != null && c[i] > kc.upper[i] ? -1 : 0),
    VOL_SPIKE_TREND: (i) => (volMa[i] != null && volMa[i] > 0 && v[i] > 1.5 * volMa[i] && e20[i] != null ? (c[i] > e20[i] ? 1 : -1) : 0),
    DROP_VOLCOOL: (i) => (i >= 3 && volMa[i] != null && volMa[i] > 0 && c[i] / c[i - 3] - 1 <= -0.05 && v[i] < 0.8 * volMa[i] ? 1 : 0),
    EMA_CROSS: (i) => (e20[i] != null && e60[i] != null && e20[i - 1] != null && e60[i - 1] != null ? (e20[i] > e60[i] && e20[i - 1] <= e60[i - 1] ? 1 : e20[i] < e60[i] && e20[i - 1] >= e60[i - 1] ? -1 : 0) : 0),
    TREND_CONT: (i) => (e20[i] != null && e60[i] != null && r14[i] != null
      ? (e20[i] > e60[i] && c[i] > e20[i] && r14[i] > 50 ? 1 : e20[i] < e60[i] && c[i] < e20[i] && r14[i] < 50 ? -1 : 0) : 0),
    DONCHIAN_TREND: (i) => (dn.hi[i] != null && e20[i] != null && e60[i] != null
      ? (c[i] > dn.hi[i] && e20[i] > e60[i] ? 1 : c[i] < dn.lo[i] && e20[i] < e60[i] ? -1 : 0) : 0),
  };
  return { rules, atr14: at };
}

/* ── 백테스트 ─────────────────────────────────────────────── */
// lane 설정: costBps 왕복, stopMode('atr'|fixed %), atrMult, minStopPct, maxStopPct, tpR, horizonBars
const LANE_CFG = {
  FUTURES: { costBps: 12, stopMode: 'atr', atrMult: 1.5, minStopPct: 1.5, maxStopPct: 5.0, tpR: 1.5, horizon: 24, allowShort: true },
  SPOT:    { costBps: 20, stopMode: 'atr', atrMult: 1.5, minStopPct: 1.5, maxStopPct: 5.0, tpR: 1.5, horizon: 24, allowShort: false },
  US:      { costBps: 7,  stopMode: 'atr', atrMult: 1.5, minStopPct: 3.0, maxStopPct: 5.0, tpR: 1.8, horizon: 24, allowShort: false },
  KR:      { costBps: 33, stopMode: 'fixed', fixedStopPct: 6.0, tpR: 1.5, horizon: 5, allowShort: false },
};

function simulate(bars, rules, atr14, lane, side) {
  const cfg = LANE_CFG[lane];
  const { rules: R } = rules;
  const out = {};
  for (const [name, fn] of Object.entries(R)) {
    const trades = [];
    let busyUntil = -1;
    for (let i = 60; i < bars.length - 1; i += 1) {
      if (i < busyUntil) continue;
      let sig = 0;
      try { sig = fn(i); } catch { sig = 0; }
      if (sig !== (side === 'LONG' ? 1 : -1)) continue;
      const entry = bars[i + 1].o;
      if (!(entry > 0)) continue;
      let stopPct;
      if (cfg.stopMode === 'fixed') stopPct = cfg.fixedStopPct;
      else {
        if (atr14[i] == null || !(atr14[i] > 0)) continue;
        stopPct = Math.max(cfg.minStopPct, Math.min(cfg.maxStopPct, (atr14[i] / bars[i].c) * cfg.atrMult * 100));
      }
      const risk = entry * stopPct / 100;
      const tp = side === 'LONG' ? entry + cfg.tpR * risk : entry - cfg.tpR * risk;
      const sl = side === 'LONG' ? entry - risk : entry + risk;
      let outcome = 'OPEN', exitPx = null, exitIdx = null;
      const end = Math.min(bars.length - 1, i + 1 + cfg.horizon);
      for (let j = i + 1; j <= end; j += 1) {
        const b = bars[j];
        const hitSl = side === 'LONG' ? b.l <= sl : b.h >= sl;
        const hitTp = side === 'LONG' ? b.h >= tp : b.l <= tp;
        if (hitSl) { outcome = 'LOSS'; exitPx = sl; exitIdx = j; break; }
        if (hitTp) { outcome = 'WIN'; exitPx = tp; exitIdx = j; break; }
      }
      if (outcome === 'OPEN') { exitIdx = end; exitPx = bars[end].c; outcome = 'TIMEOUT'; }
      const grossPct = side === 'LONG' ? (exitPx / entry - 1) * 100 : (1 - exitPx / entry) * 100;
      const netPct = grossPct - cfg.costBps / 100;
      trades.push({ i, t: bars[i + 1].t, side, entry, sl, tp, outcome, grossPct, netPct });
      busyUntil = exitIdx;
    }
    out[name] = trades;
  }
  return out;
}

function summarize(trades) {
  if (!trades.length) return { n: 0, win: 0, loss: 0, timeout: 0, winrate: null, avgNet: null, profitFactor: null, sumNet: 0 };
  let win = 0, loss = 0, timeout = 0, sumNet = 0, winsSum = 0, lossSum = 0;
  let equity = 0, peak = 0, maxDd = 0;
  for (const t of trades) {
    sumNet += t.netPct;
    if (t.netPct > 0) winsSum += t.netPct; else lossSum += t.netPct;
    if (t.outcome === 'WIN') win += 1; else if (t.outcome === 'LOSS') loss += 1; else timeout += 1;
    equity += t.netPct; peak = Math.max(peak, equity); maxDd = Math.max(maxDd, peak - equity);
  }
  const denom = win + loss;
  const pf = lossSum < 0 ? +(winsSum / Math.abs(lossSum)).toFixed(2) : null;
  return { n: trades.length, win, loss, timeout, winrate: denom ? +((win / denom) * 100).toFixed(1) : null, avgNet: +(sumNet / trades.length).toFixed(3), profitFactor: pf, sumNet: +sumNet.toFixed(2), maxDrawdownPct: +maxDd.toFixed(2) };
}


/* ── 메인 ────────────────────────────────────────────────── */
async function main() {
  // 심볼 목록
  const futuresSymbols = ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XRPUSDT', 'DOGEUSDT', 'ZECUSDT', 'ANTUSDT', 'ADAUSDT', 'LINKUSDT', 'AVAXUSDT', 'LTCUSDT', 'UNIUSDT', 'AAVEUSDT', 'WLDUSDT', 'SUIUSDT', 'APTUSDT', 'ARBUSDT', 'OPUSDT', 'BCHUSDT', 'TRXUSDT'];
  const spotMarkets = ['KRW-BTC', 'KRW-ETH', 'KRW-XRP', 'KRW-SOL', 'KRW-DOGE', 'KRW-ADA', 'KRW-AVAX', 'KRW-LINK', 'KRW-DOT', 'KRW-SUI', 'KRW-UNI', 'KRW-AAVE', 'KRW-ATOM', 'KRW-APT', 'KRW-ALGO', 'KRW-NEAR'];
  let usSymbols = ['NVDA', 'MU', 'AAPL', 'MSFT', 'TSLA', 'AMZN', 'GOOGL', 'META', 'AMD', 'NFLX', 'COIN', 'PLTR'];
  try {
    const w = JSON.parse(fs.readFileSync('/root/us_watchlist.json', 'utf8'));
    const fromFile = (w.watch || []).map((x) => x.symbol).filter(Boolean).slice(0, 22);
    if (fromFile.length >= 8) usSymbols = fromFile;
  } catch { /* 기본 목록 사용 */ }
  let krCodes = ['005930', '000660', '035420', '035720', '051910', '006400', '068270', '012450', '373220', '005380', '000270', '105560'];
  try {
    const w = JSON.parse(fs.readFileSync('/root/kr_watchlist.json', 'utf8'));
    const list = (w.watch || w.items || w.symbols || []).map((x) => x.code || x.symbol || x).filter((x) => /^\d{6}$/.test(String(x)));
    if (list.length >= 8) krCodes = list.slice(0, 30);
  } catch { /* 기본 목록 사용 */ }

  const datasets = { FUTURES: [], SPOT: [], US: [], KR: [] };
  const coverage = { FUTURES: { requested: futuresSymbols.length, loaded: 0 }, SPOT: { requested: spotMarkets.length, loaded: 0 }, US: { requested: usSymbols.length, loaded: 0 }, KR: { requested: krCodes.length, loaded: 0 } };

  for (const sym of futuresSymbols) {
    const rows = await loadCandles(`futures_${sym}_1H`, () => bitgetCandles(sym, 180), { days: 180 });
    if (rows) { datasets.FUTURES.push({ symbol: sym, rows }); coverage.FUTURES.loaded += 1; }
  }
  for (const mkt of spotMarkets) {
    const rows = await loadCandles(`spot_${mkt}_60m`, () => upbitCandles(mkt, 180), { days: 180 });
    if (rows) { datasets.SPOT.push({ symbol: mkt, rows }); coverage.SPOT.loaded += 1; }
  }
  for (const sym of usSymbols) {
    const rows = await loadCandles(`us_${sym}_60m`, () => yahooCandles(sym, '60m', '60d'));
    if (rows) { datasets.US.push({ symbol: sym, rows }); coverage.US.loaded += 1; }
  }
  for (const code of krCodes) {
    let rows = await loadCandles(`kr_${code}_1d`, async () => {
      const a = await yahooCandles(`${code}.KS`, '1d', '2y').catch(() => []);
      if (a.length >= 100) return a;
      const b = await yahooCandles(`${code}.KQ`, '1d', '2y').catch(() => []);
      return b;
    });
    if (rows) { datasets.KR.push({ symbol: code, rows }); coverage.KR.loaded += 1; }
  }
  console.log('[COVERAGE]', JSON.stringify(coverage));

  const result = { generatedAt: new Date().toISOString(), coverage, lanes: {} };
  for (const lane of ['FUTURES', 'SPOT', 'US', 'KR']) {
    const cfg = LANE_CFG[lane];
    const sides = cfg.allowShort ? ['LONG', 'SHORT'] : ['LONG'];
    const perSide = {};
    for (const side of sides) {
      const ruleTrades = {};
      let barCount = 0;
      for (const { rows } of datasets[lane]) {
        barCount += rows.length;
        const built = buildRules(rows);
        const sim = simulate(rows, built, built.atr14, lane, side);
        for (const [name, trades] of Object.entries(sim)) {
          (ruleTrades[name] ??= []).push(...trades);
        }
      }
      // 구간(폴드) 분할: 국면 편중(예: 90일 하락장)을 드러내기 위해 전체 기간을 4등분한다.
      let laneMinT = Infinity, laneMaxT = -Infinity;
      for (const { rows } of datasets[lane]) {
        if (rows.length) { laneMinT = Math.min(laneMinT, rows[0].t); laneMaxT = Math.max(laneMaxT, rows[rows.length - 1].t); }
      }
      const foldOf = (t) => Math.min(3, Math.max(0, Math.floor(((t - laneMinT) / Math.max(1, laneMaxT - laneMinT)) * 4)));
      const foldBenchmarkPct = [0, 1, 2, 3].map((k) => {
        let sum = 0, n = 0;
        for (const { rows } of datasets[lane]) {
          const seg = rows.filter((r) => foldOf(r.t) === k);
          if (seg.length >= 2 && seg[0].c > 0) { sum += (seg[seg.length - 1].c / seg[0].c - 1) * 100; n += 1; }
        }
        return n ? +(sum / n).toFixed(2) : null;
      });
      const rowsOut = [];
      for (const [name, trades] of Object.entries(ruleTrades)) {
        trades.sort((a, b) => a.t - b.t);
        const split = trades.length ? trades[Math.floor(trades.length * 0.6)].t : 0;
        const train = trades.filter((t) => t.t < split);
        const test = trades.filter((t) => t.t >= split);
        const folds = [0, 1, 2, 3].map((k) => summarize(trades.filter((t) => foldOf(t.t) === k)));
        const positiveFolds = folds.filter((f) => f.n >= 5 && (f.avgNet ?? -1) > 0).length;
        const evaluatedFolds = folds.filter((f) => f.n >= 5).length;
        rowsOut.push({
          rule: name,
          all: summarize(trades),
          train: summarize(train),
          test: summarize(test),
          folds: folds.map((f, k) => ({ k, n: f.n, winrate: f.winrate, avgNet: f.avgNet })),
          positiveFolds: evaluatedFolds ? `${positiveFolds}/${evaluatedFolds}` : '-',
        });
      }
      rowsOut.sort((a, b) => (b.test?.avgNet ?? -999) - (a.test?.avgNet ?? -999));
      perSide[side] = { bars: barCount, symbols: datasets[lane].length, foldBenchmarkPct, rules: rowsOut };
    }
    result.lanes[lane] = perSide;
  }

  fs.mkdirSync(path.dirname(OUT_JSON), { recursive: true });
  fs.writeFileSync(OUT_JSON, JSON.stringify(result, null, 1));

  /* ── 마크다운 비교표 ── */
  const lines = [];
  lines.push('# 4시장 트레이딩뷰 지표 규칙 비교 백테스트 (2026-12-24)', '');
  lines.push('## 방법');
  lines.push('- 데이터: 공개 API 실캔들. FUTURES Bitget USDT선물 1H(180일), SPOT Upbit KRW 60m(180일), US Yahoo 60m(60일), KR Yahoo 일봉(2년).');
  lines.push('- 체결: 신호 확정봉 종가 → 다음 봉 시가 진입. TP=1.5R(KR/FUTURES/SPOT), US=1.8R. 같은 봉 동시 도달은 SL 우선(보수적).');
  lines.push('- 손절: FUTURES/SPOT/US = ATR(14)×1.5를 [하한,상한]%로 클램프(FUTURES·SPOT 1.5~5%, US 3~5%), KR = 고정 6%.');
  lines.push('- 비용: 왕복 FUTURES 12bp, SPOT 20bp, KR 33bp, US 7bp 차감(net). 시간순 전60%=train, 후40%=test(OOS).');
  lines.push('- 구간(폴드): 전체 기간을 시간순 4등분. F1~F4는 각 구간 평균 net%(거래 수), 양수폴드는 표본≥5인 폴드 중 net>0 개수. 구간 벤치마크는 해당 레인 심볼 동일가중 수익률.');
  lines.push(`- 커버리지: FUTURES ${coverage.FUTURES.loaded}/${coverage.FUTURES.requested}, SPOT ${coverage.SPOT.loaded}/${coverage.SPOT.requested}, US ${coverage.US.loaded}/${coverage.US.requested}, KR ${coverage.KR.loaded}/${coverage.KR.requested}.`);
  lines.push('- 주의: 거래별 포지션 중복 없음(청산까지 재진입 금지). 표본 수가 작은 규칙은 결론으로 채택하지 않는다. 구간 벤치마크가 큰 음수인 구간(하락장)에서는 숏 규칙이 구조적으로 유리하므로 구간별 양수 여부를 반드시 함께 본다.', '');
  for (const lane of ['FUTURES', 'SPOT', 'US', 'KR']) {
    for (const [side, obj] of Object.entries(result.lanes[lane])) {
      lines.push(`## ${lane} ${side} (심볼 ${obj.symbols}, 봉 ${obj.bars})`, '');
      lines.push(`구간 벤치마크(동일가중) 수익률%: F1 ${obj.foldBenchmarkPct?.[0] ?? '-'} / F2 ${obj.foldBenchmarkPct?.[1] ?? '-'} / F3 ${obj.foldBenchmarkPct?.[2] ?? '-'} / F4 ${obj.foldBenchmarkPct?.[3] ?? '-'}`, '');
      lines.push('| 규칙 | 전체 n | 전체 승률 | 전체 net% | OOS n | OOS 승률 | OOS net% | OOS PF | F1 | F2 | F3 | F4 | 양수폴드 |');
      lines.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|');
      for (const r of obj.rules) {
        const f = (k) => (r.folds?.[k]?.n ? `${r.folds[k].avgNet}%(${r.folds[k].n})` : '-');
        lines.push(`| ${r.rule} | ${r.all.n} | ${r.all.winrate ?? '-'} | ${r.all.avgNet ?? '-'} | ${r.test.n} | ${r.test.winrate ?? '-'} | ${r.test.avgNet ?? '-'} | ${r.test.profitFactor ?? '-'} | ${f(0)} | ${f(1)} | ${f(2)} | ${f(3)} | ${r.positiveFolds ?? '-'} |`);
      }
      lines.push('');
    }
  }
  fs.mkdirSync(path.dirname(OUT_MD), { recursive: true });
  fs.writeFileSync(OUT_MD, `${lines.join('\n')}\n`);

  // 콘솔 요약(상위 5개씩)
  for (const lane of ['FUTURES', 'SPOT', 'US', 'KR']) {
    for (const [side, obj] of Object.entries(result.lanes[lane])) {
      const top = obj.rules.filter((r) => r.test.n >= 10).slice(0, 4).map((r) => `${r.rule}[all ${r.all.n}/${r.all.winrate}%/${r.all.avgNet}; oos ${r.test.n}/${r.test.winrate}%/${r.test.avgNet}]`);
      console.log(`[${lane} ${side}]`, top.join(' | ') || 'no rules with n>=10');
    }
  }
}
await main();
