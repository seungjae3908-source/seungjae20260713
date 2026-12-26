#!/usr/bin/env node
/**
 * FUTURES SHORT 규칙의 국면 조건부 검증.
 *
 * 180일 지표 연구에서 SHORT 규칙들이 하락 폴드(F4, 벤치마크 -34%)에서만 양수였다.
 * BTC 추세 국면(하락/상승)을 조건으로 걸면 규칙이 국면과 무관하게 유효한지 확인한다.
 *
 * 입력: data/indicator-study/candles/futures_*_1H.json (실캔들 캐시, 180일)
 * 규칙: 신호 확정봉 종가 → 다음 봉 시가 진입, ATR×1.5 손절(1.5~5% 클램프), TP 1.5R, 24봉 지평,
 *       동시 도달 SL 우선, 왕복 12bp 차감, 청산까지 재진입 금지.
 * 국면: 진입 시각의 BTC 1H 캔들 기준
 *       - ret24h = BTC 24봉 수익률, ret7d = BTC 168봉 수익률, ema200 = BTC 200봉 EMA 대비 종가
 * 출력: data/indicator-study/regime-short.json + docs/reports/regime-short-2026-12-24.md
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = '/root/seungjae20260713';
const CANDLE_DIR = path.join(ROOT, 'data/indicator-study/candles');
const OUT_JSON = path.join(ROOT, 'data/indicator-study/regime-short.json');
const OUT_MD = path.join(ROOT, 'docs/reports/regime-short-2026-12-24.md');
const COST_BPS = 12;

const files = fs.readdirSync(CANDLE_DIR).filter((f) => f.startsWith('futures_') && f.endsWith('_1H.json'));
const series = {};
for (const f of files) {
  const d = JSON.parse(fs.readFileSync(path.join(CANDLE_DIR, f), 'utf8'));
  const sym = f.replace('futures_', '').replace('_1H.json', '');
  series[sym] = d.rows;
}
const btc = series.BTCUSDT;
if (!btc || btc.length < 500) { console.error('BTC 1H 캔들 부족'); process.exit(1); }

/* ── 지표 ── */
function ema(arr, n) { const out = new Array(arr.length).fill(null); const k = 2 / (n + 1); let prev = null; for (let i = 0; i < arr.length; i += 1) { if (prev === null) { if (i >= n - 1) { let s = 0; for (let j = i - n + 1; j <= i; j += 1) s += arr[j]; prev = s / n; out[i] = prev; } } else { prev = arr[i] * k + prev * (1 - k); out[i] = prev; } } return out; }
function sma(arr, n) { const out = new Array(arr.length).fill(null); let s = 0; for (let i = 0; i < arr.length; i += 1) { s += arr[i]; if (i >= n) s -= arr[i - n]; if (i >= n - 1) out[i] = s / n; } return out; }
function rsi(arr, n) { const out = new Array(arr.length).fill(null); let ag = 0, al = 0; for (let i = 1; i < arr.length; i += 1) { const ch = arr[i] - arr[i - 1]; const g = Math.max(ch, 0), l = Math.max(-ch, 0); if (i <= n) { ag += g; al += l; if (i === n) { ag /= n; al /= n; out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al); } } else { ag = (ag * (n - 1) + g) / n; al = (al * (n - 1) + l) / n; out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al); } } return out; }
function atr(bars, n = 14) { const out = new Array(bars.length).fill(null); let prev = null; for (let i = 0; i < bars.length; i += 1) { const pc = i > 0 ? bars[i - 1].c : bars[i].o; const tr = Math.max(bars[i].h - bars[i].l, Math.abs(bars[i].h - pc), Math.abs(bars[i].l - pc)); if (i < n) { if (i === n - 1) { let s = 0; for (let j = 0; j <= i; j += 1) { const p = j > 0 ? bars[j - 1].c : bars[j].o; s += Math.max(bars[j].h - bars[j].l, Math.abs(bars[j].h - p), Math.abs(bars[j].l - p)); } prev = s / n; out[i] = prev; } } else { prev = (prev * (n - 1) + tr) / n; out[i] = prev; } } return out; }
function donchian(bars, n = 20) { const hi = new Array(bars.length).fill(null), lo = new Array(bars.length).fill(null); for (let i = n; i < bars.length; i += 1) { let hh = -Infinity, ll = Infinity; for (let j = i - n; j < i; j += 1) { hh = Math.max(hh, bars[j].h); ll = Math.min(ll, bars[j].l); } hi[i] = hh; lo[i] = ll; } return { hi, lo }; }

// BTC 국면 필터: 진입 시각 tMs 기준
const btcClose = btc.map((b) => b.c);
const btcEma200 = ema(btcClose, 200);
const btcT = btc.map((b) => b.t);
function btcRegimeAt(tMs) {
  // tMs 이하 마지막 BTC 봉 인덱스(미래 참조 금지)
  let lo = 0, hi = btcT.length - 1, idx = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (btcT[mid] <= tMs) { idx = mid; lo = mid + 1; } else hi = mid - 1; }
  if (idx < 200) return null;
  const ret24h = btcClose[idx] / btcClose[idx - 24] - 1;
  const ret7d = btcClose[idx] / btcClose[idx - 168] - 1;
  const aboveEma = btcEma200[idx] != null ? btcClose[idx] >= btcEma200[idx] : null;
  return { ret24h, ret7d, aboveEma };
}

function build(bars) {
  const c = bars.map((b) => b.c), v = bars.map((b) => b.v ?? 0);
  const e20 = ema(c, 20), e60 = ema(c, 60), r14 = rsi(c, 14), dn = donchian(bars, 20);
  const volMa = sma(v, 20);
  const lo14 = (i) => { let m = Infinity; for (let j = i - 13; j <= i; j += 1) if (j >= 0) m = Math.min(m, bars[j].l); return m; };
  return {
    DONCHIAN_TREND: (i) => (dn.hi[i] != null && e20[i] != null && e60[i] != null && c[i] < dn.lo[i] && e20[i] < e60[i] ? -1 : 0),
    DONCHIAN_BREAK: (i) => (dn.hi[i] != null && c[i] < dn.lo[i] ? -1 : 0),
    EMA_CROSS: (i) => (e20[i] != null && e60[i] != null && e20[i - 1] != null && e60[i - 1] != null && e20[i] < e60[i] && e20[i - 1] >= e60[i - 1] ? -1 : 0),
    RSI14_OVERBOUGHT: (i) => (r14[i] != null && r14[i] > 70 ? -1 : 0),
    VOL_SPIKE_DOWN: (i) => (volMa[i] != null && volMa[i] > 0 && v[i] > 1.5 * volMa[i] && e20[i] != null && c[i] < e20[i] ? -1 : 0),
    BREAK_14D_LOW: (i) => (i >= 14 && c[i] < lo14(i - 1) ? -1 : 0),
  };
}

function simulate(bars, fn, atrArr) {
  const trades = [];
  let busyUntil = -1;
  for (let i = 60; i < bars.length - 1; i += 1) {
    if (i < busyUntil) continue;
    let sig = 0; try { sig = fn(i); } catch { sig = 0; }
    if (sig !== -1) continue;
    const entry = bars[i + 1].o;
    if (!(entry > 0)) continue;
    if (atrArr[i] == null || !(atrArr[i] > 0)) continue;
    const stopPct = Math.max(1.5, Math.min(5.0, (atrArr[i] / bars[i].c) * 1.5 * 100));
    const risk = entry * stopPct / 100;
    const tp = entry - 1.5 * risk, sl = entry + risk;
    let exitPx = null, exitIdx = null, outcome = 'OPEN';
    const end = Math.min(bars.length - 1, i + 1 + 24);
    for (let j = i + 1; j <= end; j += 1) {
      const b = bars[j];
      if (b.h >= sl) { outcome = 'LOSS'; exitPx = sl; exitIdx = j; break; }
      if (b.l <= tp) { outcome = 'WIN'; exitPx = tp; exitIdx = j; break; }
    }
    if (outcome === 'OPEN') { exitIdx = end; exitPx = bars[end].c; outcome = 'TIMEOUT'; }
    const grossPct = (1 - exitPx / entry) * 100;
    const netPct = grossPct - COST_BPS / 100;
    const regime = btcRegimeAt(bars[i + 1].t);
    trades.push({ t: bars[i + 1].t, netPct, outcome, regime });
    busyUntil = exitIdx;
  }
  return trades;
}

function summarize(list) {
  if (!list.length) return { n: 0, winrate: null, avgNet: null, pf: null };
  let win = 0, sum = 0, ws = 0, ls = 0;
  for (const t of list) { sum += t.netPct; if (t.outcome === 'WIN') win += 1; if (t.netPct > 0) ws += t.netPct; else ls += t.netPct; }
  return { n: list.length, winrate: +((win / list.length) * 100).toFixed(1), avgNet: +(sum / list.length).toFixed(3), pf: ls < 0 ? +(ws / Math.abs(ls)).toFixed(2) : null };
}

const RULES = ['DONCHIAN_TREND', 'DONCHIAN_BREAK', 'EMA_CROSS', 'RSI14_OVERBOUGHT', 'VOL_SPIKE_DOWN', 'BREAK_14D_LOW'];
const CONDITIONS = {
  ALL: () => true,
  BTC_BELOW_EMA200: (g) => g && g.aboveEma === false,
  BTC_7D_NEG: (g) => g && g.ret7d < 0,
  BTC_24H_NEG: (g) => g && g.ret24h < 0,
  BTC_7D_NEG_BELOW_EMA200: (g) => g && g.ret7d < 0 && g.aboveEma === false,
  BTC_7D_POS: (g) => g && g.ret7d >= 0,
};

const tradesByRule = {};
for (const sym of Object.keys(series)) {
  const bars = series[sym];
  if (!bars) continue;
  const at = atr(bars, 14);
  const R = build(bars);
  for (const [name, fn] of Object.entries(R)) {
    (tradesByRule[name] ??= []).push(...simulate(bars, fn, at));
  }
}

const out = { generatedAt: new Date().toISOString(), symbols: Object.keys(series).length, costBps: COST_BPS, rules: {} };
let minT = Infinity, maxT = -Infinity;
for (const ts of Object.values(tradesByRule)) for (const t of ts) { minT = Math.min(minT, t.t); maxT = Math.max(maxT, t.t); }
const foldOf = (t) => Math.min(3, Math.max(0, Math.floor(((t - minT) / Math.max(1, maxT - minT)) * 4)));

for (const rule of RULES) {
  const all = (tradesByRule[rule] ?? []).sort((a, b) => a.t - b.t);
  out.rules[rule] = {};
  for (const [cname, cf] of Object.entries(CONDITIONS)) {
    const filtered = all.filter((t) => { try { return cf(t.regime); } catch { return false; } });
    const folds = [0, 1, 2, 3].map((k) => summarize(filtered.filter((t) => foldOf(t.t) === k)));
    const pos = folds.filter((f) => f.n >= 5 && f.avgNet > 0).length;
    const evalFolds = folds.filter((f) => f.n >= 5).length;
    out.rules[rule][cname] = { ...summarize(filtered), folds: folds.map((f, k) => ({ k, ...f })), positiveFolds: evalFolds ? `${pos}/${evalFolds}` : '-' };
  }
}

fs.writeFileSync(OUT_JSON, JSON.stringify(out, null, 1));

const lines = [];
lines.push('# FUTURES SHORT 규칙 국면 조건부 검증 (2026-12-24)', '');
lines.push(`- 데이터: Bitget USDT선물 1H ${out.symbols}심볼(180일 캐시). 손절 ATR×1.5(1.5~5%), TP 1.5R, 24봉 지평, SL 우선, 왕복 ${COST_BPS}bp 차감.`);
lines.push('- 국면: 진입 시각 BTC 1H 기준 EMA200 상회 여부 / 24h·7d 수익률. 미래 참조 없음.');
lines.push('- 폴드: 전체 기간 4등분. 양수폴드 = 표본≥5 폴드 중 net>0 개수.', '');
lines.push('| 규칙 | 조건 | n | 승률% | avgNet% | PF | 양수폴드 | F1 | F2 | F3 | F4 |');
lines.push('|---|---|---|---|---|---|---|---|---|---|---|');
for (const rule of RULES) {
  for (const [cname, s] of Object.entries(out.rules[rule])) {
    if (!s.n) continue;
    const f = (k) => (s.folds[k].n ? `${s.folds[k].avgNet}%(${s.folds[k].n})` : '-');
    lines.push(`| ${rule} | ${cname} | ${s.n} | ${s.winrate} | ${s.avgNet} | ${s.pf ?? '-'} | ${s.positiveFolds} | ${f(0)} | ${f(1)} | ${f(2)} | ${f(3)} |`);
  }
}
fs.writeFileSync(OUT_MD, `${lines.join('\n')}\n`);
console.log(`${out.symbols} symbols, trades ${Object.values(tradesByRule).reduce((a, b) => a + b.length, 0)}`);
for (const rule of RULES) {
  for (const [cname, s] of Object.entries(out.rules[rule])) {
    if (s.n >= 30 && s.avgNet > 0) console.log(`${rule} + ${cname}: n=${s.n} wr=${s.winrate} net=${s.avgNet} pf=${s.pf} pos=${s.positiveFolds}`);
  }
}
