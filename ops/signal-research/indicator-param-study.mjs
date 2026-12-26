#!/usr/bin/env node
/**
 * 지표 기간·설정 스윕 + 설정 조합 탐색 (2026-12-26)
 *
 * 질문: "거래량 RSI·MACD 등 기간/설정을 바꿔가며 해봤나?" → 표준 고정값 1회전에 이어
 *       기간·설정을 여러 값으로 바꾼 민감도 스윕(단일 조건)과 설정 조합(2~3중)을 검증한다.
 *
 * - 데이터: /opt/stock-app/data/ml/indicator-research 실캔들.
 * - 비용: 승인 비용표(costs.json) sha256 승인확인 후 왕복 bp 차감.
 * - 실행 가능 방향만: FUTURES 4H/60m LONG·SHORT, SPOT/US/KR 4H·60m·1D LONG (롱 전용 시장 숏 제외).
 * - 선택은 전반 60%(train)에서만, 후반 40%(OOS)는 검증 전용. 같은 기간 기준선 초과·H1/H2·LODO·종목/일자 분산·Bonferroni.
 * - 출력: data/indicator-combo-study/param-result.json, docs/reports/indicator-param-study-2026-12-26.md
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = '/root/seungjae20260713';
const CANDLE_DIR = '/opt/stock-app/data/ml/indicator-research/candles';
const STOCKS_DIR = '/opt/stock-app/data/ml/indicator-research/candles-stocks';
const COST_PATH = path.join(ROOT, 'market-prediction-lab/docs/research-loop/costs.json');
const APPROVAL_PATH = path.join(ROOT, 'market-prediction-lab/docs/research-loop/cost-table-approvals.jsonl');
const OUT_JSON = path.join(ROOT, 'data/indicator-combo-study/param-result.json');
const OUT_MD = path.join(ROOT, 'docs/reports/indicator-param-study-2026-12-26.md');
const START_BAR = 210;
const TRAIN_FRAC = 0.6;
const HORIZON = { '4H': 6, '60m': 6, '1D': 5 };
const LANES = [
  { lane: 'FUTURES', tf: '4H', costKey: 'crypto-futures-1h', sides: ['LONG', 'SHORT'] },
  { lane: 'FUTURES', tf: '60m', costKey: 'crypto-futures-1h', sides: ['LONG', 'SHORT'] },
  { lane: 'SPOT', tf: '4H', costKey: 'spot-upbit-4h', sides: ['LONG'] },
  { lane: 'SPOT', tf: '60m', costKey: 'spot-upbit-4h', sides: ['LONG'] },
  { lane: 'US', tf: '1D', costKey: 'us-stock-1d', sides: ['LONG'] },
  { lane: 'US', tf: '60m', costKey: 'us-stock-1h', sides: ['LONG'] },
  { lane: 'KR', tf: '1D', costKey: 'kr-stock-1d', sides: ['LONG'] },
  { lane: 'KR', tf: '60m', costKey: 'kr-stock-1h', sides: ['LONG'] },
];
const MIN_TRAIN_N = 120;
const MIN_OOS_N = 60;
const TOP_PER_FAMILY = 2;
const POOL_CAP = 64;
const TOP_PAIRS = 120;
const MAX_CAND = 250;

const finite = Number.isFinite;
const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : NaN);
const f3 = (v, d = 3) => (finite(v) ? Number(v).toFixed(d) : '-');
function normalCdf(z) {
  const t = 1 / (1 + 0.2316419 * Math.abs(z)); const d = 0.3989422804014327 * Math.exp(-z * z / 2);
  const p = d * t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return z >= 0 ? 1 - p : p;
}
const pTwoSided = (t) => (finite(t) ? 2 * (1 - normalCdf(Math.abs(t))) : 1);

/* ── O(n) 롤링 유틸 ───────────────────────────────────── */
function sma(a, n) {
  const out = new Float64Array(a.length).fill(NaN); let s = 0, nan = 0;
  for (let i = 0; i < a.length; i += 1) {
    if (!finite(a[i])) nan += 1; else s += a[i];
    if (i >= n) { if (!finite(a[i - n])) nan -= 1; else s -= a[i - n]; }
    if (i >= n - 1 && nan === 0) out[i] = s / n;
  }
  return out;
}
function ema(a, n) {
  const out = new Float64Array(a.length).fill(NaN); const k = 2 / (n + 1); let prev = NaN, sum = 0, cnt = 0;
  for (let i = 0; i < a.length; i += 1) {
    const v = a[i];
    if (!finite(v)) continue;
    cnt += 1; sum += v;
    if (!finite(prev)) { if (cnt === n) { prev = sum / n; out[i] = prev; } }
    else { prev = v * k + prev * (1 - k); out[i] = prev; }
  }
  return out;
}
function rma(a, n) {
  const out = new Float64Array(a.length).fill(NaN); let prev = NaN, sum = 0, cnt = 0;
  for (let i = 0; i < a.length; i += 1) {
    const v = a[i]; if (!finite(v)) continue;
    cnt += 1; sum += v;
    if (!finite(prev)) { if (cnt === n) { prev = sum / n; out[i] = prev; } }
    else { prev = (prev * (n - 1) + v) / n; out[i] = prev; }
  }
  return out;
}
function rsiSeries(a, n) {
  const out = new Float64Array(a.length).fill(NaN); if (a.length <= n) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= n; i += 1) { const d = a[i] - a[i - 1]; if (d > 0) g += d; else l -= d; }
  let ag = g / n, al = l / n; out[n] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  for (let i = n + 1; i < a.length; i += 1) {
    const d = a[i] - a[i - 1]; ag = (ag * (n - 1) + Math.max(d, 0)) / n; al = (al * (n - 1) + Math.max(-d, 0)) / n;
    out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  }
  return out;
}
function rollingExtreme(a, n, isMax, offset = 0) {
  const out = new Float64Array(a.length).fill(NaN); const dq = [];
  const nanPrefix = new Int32Array(a.length + 1);
  for (let i = 0; i < a.length; i += 1) nanPrefix[i + 1] = nanPrefix[i] + (finite(a[i]) ? 0 : 1);
  for (let i = 0; i < a.length; i += 1) {
    const end = i - offset; const start = end - n + 1;
    if (end < 0) continue;
    // deque에 end 추가
    while (dq.length && (isMax ? a[dq[dq.length - 1]] <= a[end] : a[dq[dq.length - 1]] >= a[end])) dq.pop();
    dq.push(end);
    while (dq.length && dq[0] < start) dq.shift();
    if (start >= 0 && nanPrefix[end + 1] - nanPrefix[start] === 0) out[i] = a[dq[0]];
  }
  return out;
}
const rollingMax = (a, n, off = 0) => rollingExtreme(a, n, true, off);
const rollingMin = (a, n, off = 0) => rollingExtreme(a, n, false, off);
function rollingStd(a, n) {
  const out = new Float64Array(a.length).fill(NaN); let s = 0, ss = 0, nan = 0;
  for (let i = 0; i < a.length; i += 1) {
    const v = a[i]; if (!finite(v)) nan += 1; else { s += v; ss += v * v; }
    if (i >= n) { const o = a[i - n]; if (!finite(o)) nan -= 1; else { s -= o; ss -= o * o; } }
    if (i >= n - 1 && nan === 0) { const m = s / n; out[i] = Math.sqrt(Math.max(0, (ss - n * m * m) / (n - 1))); }
  }
  return out;
}
function linReg(y, n) {
  const slope = new Float64Array(y.length).fill(NaN), r2 = new Float64Array(y.length).fill(NaN), endVal = new Float64Array(y.length).fill(NaN);
  for (let i = n - 1; i < y.length; i += 1) {
    let ok = true; for (let j = i - n + 1; j <= i; j += 1) if (!finite(y[j])) { ok = false; break; }
    if (!ok) continue;
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (let k = 0; k < n; k += 1) { const v = y[i - n + 1 + k]; sx += k; sy += v; sxx += k * k; sxy += k * v; }
    const den = n * sxx - sx * sx; if (!den) continue;
    const b = (n * sxy - sx * sy) / den; const a0 = (sy - b * sx) / n;
    slope[i] = b; endVal[i] = a0 + b * (n - 1);
    const my = sy / n; let tot = 0, res = 0;
    for (let k = 0; k < n; k += 1) { const v = y[i - n + 1 + k]; const pred = a0 + b * k; tot += (v - my) ** 2; res += (v - pred) ** 2; }
    r2[i] = tot > 0 ? 1 - res / tot : NaN;
  }
  return { slope, r2, endVal };
}

/* ── 파라미터 지표 계산 ───────────────────────────────── */
export function computeParamFeatures(rows) {
  const n = rows.length;
  const open = rows.map((r) => r.open), high = rows.map((r) => r.high), low = rows.map((r) => r.low);
  const close = rows.map((r) => r.close), volume = rows.map((r) => (finite(r.volume) ? r.volume : 0));
  const hlc3 = close.map((_, i) => (high[i] + low[i] + close[i]) / 3);
  const hl2 = close.map((_, i) => (high[i] + low[i]) / 2);
  const tr = close.map((_, i) => (i === 0 ? high[i] - low[i] : Math.max(high[i] - low[i], Math.abs(high[i] - close[i - 1]), Math.abs(low[i] - close[i - 1]))));
  const f = { open, high, low, close, volume, hlc3, hl2, tr };

  // 기본 이동평균
  for (const p of [9, 12, 20, 21, 26, 50, 100, 200]) f[`ema${p}`] = ema(close, p);
  for (const p of [20, 50, 100, 200]) f[`sma${p}`] = sma(close, p);

  // RSI (기간 스윕)
  for (const p of [5, 9, 14, 21, 30]) { f[`rsi${p}`] = rsiSeries(close, p); f[`volRsi${p}`] = rsiSeries(volume, p); }
  f.rsi2 = rsiSeries(close, 2);

  // MACD 설정 스윕
  f.macdCfg = {};
  for (const [fast, slow, sig] of [[8, 17, 9], [12, 26, 9], [19, 39, 9], [5, 35, 5]]) {
    const k = `${fast}_${slow}_${sig}`;
    const slowE = ema(close, slow);
    const line = ema(close, fast).map((v, i) => v - slowE[i]);
    const signal = ema(line, sig);
    f.macdCfg[k] = { line, signal, hist: line.map((v, i) => v - signal[i]) };
  }
  // Stochastic 설정 스윕
  f.stochCfg = {};
  for (const [p, ks, ds] of [[5, 3, 3], [14, 3, 3], [21, 5, 5]]) {
    const hh = rollingMax(high, p), ll = rollingMin(low, p);
    const raw = close.map((v, i) => (finite(hh[i]) && finite(ll[i]) && hh[i] > ll[i] ? (100 * (v - ll[i])) / (hh[i] - ll[i]) : NaN));
    const K = sma(raw, ks), D = sma(K, ds);
    const crossUp = K.map((v, i) => (i > 0 && finite(v) && finite(D[i]) && K[i - 1] <= D[i - 1] && v > D[i] ? 1 : 0));
    const crossDown = K.map((v, i) => (i > 0 && finite(v) && finite(D[i]) && K[i - 1] >= D[i - 1] && v < D[i] ? 1 : 0));
    f.stochCfg[`${p}_${ks}_${ds}`] = { K, D, crossUp, crossDown };
  }
  // MFI 스윕
  for (const p of [7, 14, 21, 30]) {
    const out = new Float64Array(n).fill(NaN);
    let pos = 0, neg = 0;
    for (let i = 1; i < n; i += 1) {
      const mf = hlc3[i] * volume[i];
      if (hlc3[i] > hlc3[i - 1]) pos += mf; else neg += mf;
      if (i > p) { const j = i - p; const mfOld = hlc3[j] * volume[j]; if (hlc3[j] > hlc3[j - 1]) pos -= mfOld; else neg -= mfOld; }
      if (i >= p && pos + neg > 0) out[i] = 100 * pos / (pos + neg);
    }
    f[`mfi${p}`] = out;
  }
  // CMF 스윕
  for (const p of [10, 20, 50]) {
    const mfv = close.map((v, i) => { const r = high[i] - low[i]; return r > 0 ? (((close[i] - low[i]) - (high[i] - close[i])) / r) * volume[i] : 0; });
    const out = new Float64Array(n).fill(NaN); let ms = 0, vs = 0;
    for (let i = 0; i < n; i += 1) {
      ms += mfv[i]; vs += volume[i];
      if (i >= p) { ms -= mfv[i - p]; vs -= volume[i - p]; }
      if (i >= p - 1 && vs > 0) out[i] = ms / vs;
    }
    f[`cmf${p}`] = out;
  }
  // OBV / PVT / Force / EOM / 거래량 비율 스윕
  const obv = new Float64Array(n), pvt = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    const up = i === 0 ? 1 : close[i] > close[i - 1] ? 1 : close[i] < close[i - 1] ? -1 : 0;
    obv[i] = (i ? obv[i - 1] : 0) + up * volume[i];
    pvt[i] = (i ? pvt[i - 1] : 0) + (close[i - 1] > 0 ? ((close[i] - close[i - 1]) / close[i - 1]) * volume[i] : 0);
  }
  for (const p of [10, 20, 50]) f[`volMa${p}`] = rollingExtreme(volume, p, true, 1); // 자리표시자(아래 sma로 덮음)
  for (const p of [10, 20, 50]) f[`volMa${p}`] = sma(volume, p);
  for (const p of [5, 10, 20]) {
    const out = new Float64Array(n).fill(NaN);
    for (let i = p; i < n; i += 1) { const base = f.volMa20[i] > 0 ? f.volMa20[i] : 1; out[i] = (obv[i] - obv[i - p]) / (base * p); }
    f[`obvSlope${p}`] = out;
  }
  for (const p of [10, 20]) {
    const out = new Float64Array(n).fill(NaN);
    for (let i = p; i < n; i += 1) { const base = f.volMa20[i - p] > 0 ? f.volMa20[i - p] : 0; if (base > 0) out[i] = (pvt[i] - pvt[i - p]) / (base * p); }
    f[`pvtSlope${p}`] = out;
  }
  for (const p of [7, 13, 21]) {
    const raw = close.map((v, i) => (i > 0 && close[i - 1] > 0 && finite(f.volMa20[i]) && f.volMa20[i] > 0 ? ((v - close[i - 1]) / close[i - 1]) * (volume[i] / f.volMa20[i]) * 100 : NaN));
    f[`force${p}`] = ema(raw, p);
  }
  for (const p of [7, 14, 21]) {
    const raw = close.map((v, i) => (i === 0 || !(close[i] > 0) || !(volume[i] > 0) || !finite(hl2[i - 1]) || !finite(f.volMa20[i]) || !(f.volMa20[i] > 0) ? NaN : ((hl2[i] - hl2[i - 1]) / close[i]) / (volume[i] / f.volMa20[i]) * 100));
    f[`eom${p}`] = sma(raw, p);
  }
  for (const p of [10, 20, 50]) {
    const out = new Float64Array(n).fill(NaN);
    for (let i = p; i < n; i += 1) if (f.volMa20[i - 1] > 0) out[i] = volume[i] / f.volMa20[i - 1];
    f[`volRatio${p}`] = out;
  }
  f.volZ20 = new Float64Array(n).fill(NaN);
  {
    const m = sma(volume, 20), sd = rollingStd(volume, 20);
    for (let i = 20; i < n; i += 1) if (sd[i] > 0) f.volZ20[i] = (volume[i] - m[i]) / sd[i];
  }
  f.volRoc5 = volume.map((v, i) => (i >= 5 && volume[i - 5] > 0 ? (v / volume[i - 5] - 1) * 100 : NaN));
  // ROC 스윕
  for (const p of [5, 10, 20, 60]) f[`roc${p}`] = close.map((v, i) => (i >= p && close[i - p] > 0 ? (v / close[i - p] - 1) * 100 : NaN));
  // CCI 스윕
  for (const p of [14, 20, 40]) {
    const tp = hlc3, m = sma(tp, p); const out = new Float64Array(n).fill(NaN);
    for (let i = p - 1; i < n; i += 1) {
      if (!finite(m[i])) continue; let md = 0; for (let j = i - p + 1; j <= i; j += 1) md += Math.abs(tp[j] - m[i]);
      md /= p; if (md > 0) out[i] = (tp[i] - m[i]) / (0.015 * md);
    }
    f[`cci${p}`] = out;
  }
  // Williams %R 스윕
  for (const p of [7, 14, 21]) {
    const hh = rollingMax(high, p), ll = rollingMin(low, p);
    f[`willr${p}`] = close.map((v, i) => (finite(hh[i]) && finite(ll[i]) && hh[i] > ll[i] ? (-100 * (hh[i] - v)) / (hh[i] - ll[i]) : NaN));
  }
  // TRIX 스윕
  for (const p of [12, 15, 20]) {
    const e3 = ema(ema(ema(close, p), p), p);
    const out = e3.map((v, i) => (i > 0 && e3[i - 1] > 0 ? (v / e3[i - 1] - 1) * 100 : NaN));
    f[`trix${p}`] = out;
  }
  // ADX 스윕 (기간별)
  {
    const plusDM = close.map((_, i) => (i === 0 ? 0 : high[i] - high[i - 1] > low[i - 1] - low[i] ? Math.max(high[i] - high[i - 1], 0) : 0));
    const minusDM = close.map((_, i) => (i === 0 ? 0 : low[i - 1] - low[i] > high[i] - high[i - 1] ? Math.max(low[i - 1] - low[i], 0) : 0));
    for (const p of [7, 14, 21]) {
      const trS = rma(tr, p), pS = rma(plusDM, p), mS = rma(minusDM, p);
      const pdi = new Float64Array(n).fill(NaN), mdi = new Float64Array(n).fill(NaN), dx = new Float64Array(n).fill(NaN);
      for (let i = 0; i < n; i += 1) {
        if (!(trS[i] > 0)) continue; pdi[i] = 100 * pS[i] / trS[i]; mdi[i] = 100 * mS[i] / trS[i];
        const s = pdi[i] + mdi[i]; dx[i] = s > 0 ? 100 * Math.abs(pdi[i] - mdi[i]) / s : NaN;
      }
      f[`adx${p}`] = rma(dx, p); f[`plusDi${p}`] = pdi; f[`minusDi${p}`] = mdi;
    }
  }
  // ATR 스윕 및 상대 변동성
  for (const p of [7, 14, 21]) {
    const a = rma(tr, p); f[`atrPct${p}`] = a.map((v, i) => (close[i] > 0 ? v / close[i] : NaN));
    const ma = sma(f[`atrPct${p}`], 50);
    f[`atrRel${p}`] = f[`atrPct${p}`].map((v, i) => (finite(ma[i]) && ma[i] > 0 ? v / ma[i] : NaN));
  }
  // 볼린저 스윕
  f.bbCfg = {};
  for (const p of [10, 20, 30]) {
    const m = sma(close, p), sd = rollingStd(close, p);
    const upper = m.map((v, i) => v + 2 * sd[i]), lower = m.map((v, i) => v - 2 * sd[i]);
    const pctB = close.map((v, i) => (finite(upper[i]) && finite(lower[i]) && upper[i] > lower[i] ? (v - lower[i]) / (upper[i] - lower[i]) : NaN));
    const width = m.map((v, i) => (finite(sd[i]) && v > 0 ? (2 * sd[i]) / v : NaN));
    const wMa = sma(width, 50);
    const squeeze = width.map((v, i) => (finite(v) && finite(wMa[i]) && wMa[i] > 0 ? (v < 0.75 * wMa[i] ? 1 : 0) : 0));
    f.bbCfg[p] = { upper, lower, pctB, width, squeeze };
  }
  // 켈트너 위치 (ATR14 기준)
  f.kcCfg = {};
  for (const [p, mult] of [[20, 1.5], [20, 2], [10, 1.5]]) {
    const m = sma(close, p), a = rma(tr, 14);
    const pos = close.map((v, i) => (finite(m[i]) && finite(a[i]) && a[i] > 0 ? (v - m[i]) / (mult * a[i]) : NaN));
    f.kcCfg[`${p}_${String(mult).replace('.', '_')}`] = { pos };
  }
  // 돈치안 스윕
  f.donCfg = {};
  for (const p of [10, 20, 55]) {
    const hi = rollingMax(high, p, 1), lo = rollingMin(low, p, 1);
    const pos = close.map((v, i) => (finite(hi[i]) && finite(lo[i]) && hi[i] > lo[i] ? (v - lo[i]) / (hi[i] - lo[i]) : NaN));
    f.donCfg[p] = { hi, lo, pos };
  }
  // 수퍼트렌드 스윕
  f.stCfg = {};
  for (const [p, mult] of [[10, 3], [7, 2], [14, 4]]) {
    const a = rma(tr, p); const dir = new Int8Array(n); let up = NaN, dn = NaN, trend = 1;
    for (let i = 0; i < n; i += 1) {
      if (!finite(a[i]) || i === 0) { dir[i] = trend; continue; }
      const u = hl2[i] - mult * a[i], d = hl2[i] + mult * a[i];
      up = !finite(up) ? u : (close[i - 1] > up ? Math.max(u, up) : u);
      dn = !finite(dn) ? d : (close[i - 1] < dn ? Math.min(d, dn) : d);
      if (close[i] > dn) trend = 1; else if (close[i] < up) trend = -1;
      dir[i] = trend;
    }
    f.stCfg[`${p}_${mult}`] = { dir };
  }
  // VWAP/VWMA 스윕
  for (const p of [10, 20, 50]) {
    const vwma = new Float64Array(n).fill(NaN), vwap = new Float64Array(n).fill(NaN);
    for (let i = p - 1; i < n; i += 1) {
      let pv = 0, vv = 0, tv = 0;
      for (let j = i - p + 1; j <= i; j += 1) { pv += close[j] * volume[j]; vv += volume[j]; tv += hlc3[j] * volume[j]; }
      if (vv > 0) { vwma[i] = pv / vv; vwap[i] = tv / vv; }
    }
    f[`vwma${p}Dev`] = close.map((v, i) => (finite(vwma[i]) && vwma[i] > 0 ? (v / vwma[i] - 1) * 100 : NaN));
    f[`vwap${p}Dev`] = close.map((v, i) => (finite(vwap[i]) && vwap[i] > 0 ? (v / vwap[i] - 1) * 100 : NaN));
  }
  // 상하락 거래량비 스윕
  for (const p of [10, 20]) {
    const out = new Float64Array(n).fill(NaN);
    for (let i = p; i < n; i += 1) {
      let up = 0, dn = 0;
      for (let j = i - p + 1; j <= i; j += 1) { if (close[j] >= close[j - 1]) up += volume[j]; else dn += volume[j]; }
      if (up + dn > 0) out[i] = dn > 0 ? up / dn : 5;
    }
    f[`updownVol${p}`] = out;
  }
  // Aroon / Vortex / Fisher 스윕
  for (const p of [14, 25, 50]) {
    const up = new Float64Array(n).fill(NaN), dn = new Float64Array(n).fill(NaN);
    for (let i = p; i < n; i += 1) {
      let hi = i, lo = i;
      for (let j = i - p; j <= i; j += 1) { if (high[j] >= high[hi]) hi = j; if (low[j] <= low[lo]) lo = j; }
      up[i] = ((p - (i - hi)) / p) * 100; dn[i] = ((p - (i - lo)) / p) * 100;
    }
    f[`aroonUp${p}`] = up; f[`aroonDown${p}`] = dn;
  }
  for (const p of [14, 21]) {
    const vp = new Float64Array(n).fill(NaN), vm = new Float64Array(n).fill(NaN);
    for (let i = p; i < n; i += 1) {
      let a = 0, b = 0, trs = 0, ok = true;
      for (let j = i - p + 1; j <= i; j += 1) {
        if (!finite(close[j - 1])) { ok = false; break; }
        a += Math.abs(high[j] - low[j - 1]); b += Math.abs(low[j] - high[j - 1]); trs += tr[j];
      }
      if (ok && trs > 0) { vp[i] = a / trs; vm[i] = b / trs; }
    }
    f[`vortexPlus${p}`] = vp; f[`vortexMinus${p}`] = vm;
  }
  for (const p of [9, 14]) {
    const out = new Float64Array(n).fill(NaN); let fv = 0;
    for (let i = p; i < n; i += 1) {
      let hi = -Infinity, lo = Infinity; for (let j = i - p + 1; j <= i; j += 1) { if (high[j] > hi) hi = high[j]; if (low[j] < lo) lo = low[j]; }
      if (!(hi > lo)) continue;
      const x = 0.33 * 2 * ((hl2[i] - lo) / (hi - lo) - 0.5) + 0.67 * fv; const c = Math.max(-0.999, Math.min(0.999, x));
      fv = c; out[i] = 0.5 * Math.log((1 + c) / (1 - c));
    }
    f[`fisher${p}`] = out;
  }
  // 고정 지표: AO, Ultimate, DPO, KST, Efficiency ratio, regression, supertrend 기본, PSAR, Ichimoku, HMA, WaveTrend, QQE, Squeeze, Klinger, priceVolCorr
  {
    const a5 = sma(hl2, 5), a34 = sma(hl2, 34); f.ao = hl2.map((_, i) => (finite(a5[i]) && finite(a34[i]) ? a5[i] - a34[i] : NaN));
    const bp = close.map((_, i) => (i === 0 ? 0 : close[i] - Math.min(low[i], close[i - 1])));
    f.ult = new Float64Array(n).fill(NaN);
    for (let i = 28; i < n; i += 1) {
      let s7 = 0, t7 = 0, s14 = 0, t14 = 0, s28 = 0, t28 = 0, ok = true;
      for (let k = 0; k < 28; k += 1) {
        const j = i - k; if (j < 1 || !finite(tr[j]) || !finite(bp[j])) { ok = false; break; }
        s28 += bp[j]; t28 += tr[j]; if (k < 14) { s14 += bp[j]; t14 += tr[j]; } if (k < 7) { s7 += bp[j]; t7 += tr[j]; }
      }
      if (ok && t7 > 0 && t14 > 0 && t28 > 0) f.ult[i] = 100 * (4 * (s7 / t7) + 2 * (s14 / t14) + (s28 / t28)) / 7;
    }
    f.dpo = new Float64Array(n).fill(NaN);
    for (let i = 20; i < n; i += 1) { const past = f.sma20[i - 10]; if (finite(past)) f.dpo[i] = close[i] - past; }
    const r = [10, 15, 20, 30].map((p) => close.map((v, i) => (i >= p && close[i - p] > 0 ? (v / close[i - p] - 1) * 100 : NaN)));
    const r1 = sma(r[0], 10), r2 = sma(r[1], 10), r3 = sma(r[2], 15), r4 = sma(r[3], 20);
    f.kst = new Float64Array(n).fill(NaN);
    for (let i = 0; i < n; i += 1) if (finite(r1[i]) && finite(r2[i]) && finite(r3[i]) && finite(r4[i])) f.kst[i] = r1[i] + 2 * r2[i] + 3 * r3[i] + 4 * r4[i];
    f.effRatio20 = new Float64Array(n).fill(NaN);
    for (let i = 20; i < n; i += 1) {
      let path = 0, ok = true;
      for (let j = i - 19; j <= i; j += 1) { const d = close[j] - close[j - 1]; if (!finite(d)) { ok = false; break; } path += Math.abs(d); }
      if (ok && path > 0 && finite(close[i - 20])) f.effRatio20[i] = Math.abs(close[i] - close[i - 20]) / path;
    }
    const reg = linReg(close, 20);
    f.regSlopePct = reg.slope.map((v, i) => (finite(v) && close[i] > 0 ? (v / close[i]) * 100 : NaN));
    f.regR2 = reg.r2;
    // PSAR
    f.psarDir = new Int8Array(n);
    {
      let bull = true, af = 0.02, ep = high[0], sar = low[0];
      for (let i = 1; i < n; i += 1) {
        sar += af * (ep - sar);
        if (bull) { if (low[i] < sar) { bull = false; sar = ep; ep = low[i]; af = 0.02; } else if (high[i] > ep) { ep = high[i]; af = Math.min(0.2, af + 0.02); } }
        else { if (high[i] > sar) { bull = true; sar = ep; ep = high[i]; af = 0.02; } else if (low[i] < ep) { ep = low[i]; af = Math.min(0.2, af + 0.02); } }
        f.psarDir[i] = bull ? 1 : -1;
      }
    }
    // Ichimoku
    const h9 = rollingMax(high, 9), l9 = rollingMin(low, 9), h26 = rollingMax(high, 26), l26 = rollingMin(low, 26), h52 = rollingMax(high, 52), l52 = rollingMin(low, 52);
    f.tenkan = h9.map((v, i) => (finite(v) ? (v + l9[i]) / 2 : NaN));
    f.kijun = new Float64Array(n).fill(NaN);
    f.spanA = new Float64Array(n).fill(NaN); f.spanB = new Float64Array(n).fill(NaN);
    for (let i = 0; i < n; i += 1) {
      if (i >= 25) f.kijun[i] = (h26[i] + l26[i]) / 2;
      const q = i - 26; if (q >= 25) { f.spanA[i] = ((h9[q] + l9[q]) / 2 + (h26[q] + l26[q]) / 2) / 2; f.spanB[i] = (h52[q] + l52[q]) / 2; }
    }
    // HMA20
    const wma = (a, p) => { const o = new Float64Array(a.length).fill(NaN); for (let i = p - 1; i < a.length; i += 1) { let s = 0, w = 0, ok = true; for (let k = 0; k < p; k += 1) { const v = a[i - k]; if (!finite(v)) { ok = false; break; } s += v * (p - k); w += p - k; } if (ok) o[i] = s / w; } return o; };
    const w10 = wma(close, 10), w20 = wma(close, 20);
    const hraw = close.map((_, i) => (finite(w10[i]) && finite(w20[i]) ? 2 * w10[i] - w20[i] : NaN));
    f.hma20 = wma(hraw, 4);
    f.hmaSlope = f.hma20.map((v, i) => (i >= 3 && finite(f.hma20[i - 3]) && f.hma20[i - 3] > 0 ? (v / f.hma20[i - 3] - 1) * 100 : NaN));
    // WaveTrend
    const esa = ema(hlc3, 10); const dev = hlc3.map((v, i) => Math.abs(v - esa[i])); const dEma = ema(dev, 10);
    const ci = hlc3.map((v, i) => (finite(dEma[i]) && dEma[i] > 0 ? (v - esa[i]) / (0.015 * dEma[i]) : NaN));
    f.wt1 = ema(ci, 21); f.wt2 = sma(f.wt1, 4);
    f.waveCrossUp = f.wt1.map((v, i) => (i > 0 && finite(v) && finite(f.wt2[i]) && f.wt1[i - 1] <= f.wt2[i - 1] && v > f.wt2[i] ? 1 : 0));
    f.waveCrossDown = f.wt1.map((v, i) => (i > 0 && finite(v) && finite(f.wt2[i]) && f.wt1[i - 1] >= f.wt2[i - 1] && v < f.wt2[i] ? 1 : 0));
    // QQE
    const rsiSm = ema(f.rsi14, 5);
    const delta = rsiSm.map((v, i) => (i > 0 && finite(v) && finite(rsiSm[i - 1]) ? Math.abs(v - rsiSm[i - 1]) : NaN));
    const qAtr = rma(delta, 14);
    f.qqeLong = new Uint8Array(n); f.qqeShort = new Uint8Array(n);
    {
      let tl = NaN, ts = NaN;
      for (let i = 0; i < n; i += 1) {
        if (!finite(rsiSm[i]) || !finite(qAtr[i])) continue;
        const off = 4.236 * qAtr[i];
        if (!finite(tl) || rsiSm[i] > tl || rsiSm[i - 1] > tl) tl = rsiSm[i] - off;
        if (!finite(ts) || rsiSm[i] < ts || rsiSm[i - 1] < ts) ts = rsiSm[i] + off;
        if (rsiSm[i] > tl) f.qqeLong[i] = 1;
        if (rsiSm[i] < ts) f.qqeShort[i] = 1;
      }
    }
    // Squeeze Momentum
    const hi20i = rollingMax(high, 20), lo20i = rollingMin(low, 20);
    const sqBase = close.map((_, i) => (finite(hi20i[i]) && finite(lo20i[i]) && finite(f.sma20[i]) ? close[i] - (hi20i[i] + lo20i[i] + f.sma20[i]) / 3 : NaN));
    f.squeezeMom = linReg(sqBase, 20).endVal;
    // Klinger 근사
    const dm = close.map((_, i) => (i > 0 ? high[i] - low[i] : NaN));
    const trend = close.map((_, i) => (i === 0 ? 1 : high[i] + low[i] + close[i] > (hl2[i - 1] * 2 + close[i - 1]) ? 1 : -1));
    const vf = close.map((_, i) => (i > 0 && finite(dm[i]) && finite(dm[i - 1]) && dm[i] > 0 && dm[i - 1] > 0 && finite(f.volMa20[i]) ? volume[i] * Math.abs(2 * (dm[i] / dm[i - 1] - 1)) * trend[i] * 100 / (f.volMa20[i] || 1) : NaN));
    const e34 = ema(vf, 34), e55 = ema(vf, 55);
    f.klinger = new Float64Array(n).fill(NaN);
    for (let i = 0; i < n; i += 1) if (finite(e34[i]) && finite(e55[i])) f.klinger[i] = e34[i] - e55[i];
    // 가격-거래량 상관
    f.priceVolCorr20 = new Float64Array(n).fill(NaN);
    for (let i = 20; i < n; i += 1) {
      const rets = [], vols = [];
      for (let j = i - 19; j <= i; j += 1) { if (close[j - 1] > 0) { rets.push(close[j] / close[j - 1] - 1); vols.push(volume[j]); } }
      if (rets.length < 15) continue;
      const mr = mean(rets), mv = mean(vols); let cov = 0, vr = 0, vv = 0;
      for (let k = 0; k < rets.length; k += 1) { cov += (rets[k] - mr) * (vols[k] - mv); vr += (rets[k] - mr) ** 2; vv += (vols[k] - mv) ** 2; }
      if (vr > 0 && vv > 0) f.priceVolCorr20[i] = cov / Math.sqrt(vr * vv);
    }
    // 가격구조
    f.closePos = high.map((h, i) => (h > low[i] ? (close[i] - low[i]) / (h - low[i]) : 0.5));
    f.rangePct = high.map((h, i) => (close[i] > 0 ? (h - low[i]) / close[i] * 100 : NaN));
    f.streak = new Int16Array(n);
    for (let i = 1; i < n; i += 1) { if (close[i] > close[i - 1]) f.streak[i] = Math.max(1, f.streak[i - 1] + 1); else if (close[i] < close[i - 1]) f.streak[i] = Math.min(-1, f.streak[i - 1] - 1); }
    const atr14ForStretch = rma(tr, 14);
    f.distEma20Atr = close.map((v, i) => (finite(f.ema20[i]) && finite(atr14ForStretch[i]) ? (v - f.ema20[i]) / atr14ForStretch[i] : NaN));
    f.gapPct = open.map((v, i) => (i > 0 && close[i - 1] > 0 ? (v / close[i - 1] - 1) * 100 : NaN));
  }
  return f;
}

/* ── 파라미터 원자 생성 ───────────────────────────────── */
export function buildParamAtoms() {
  const atoms = [];
  const A = (id, family, side, setting, desc, test) => atoms.push({ id, family, side, setting, desc, test });
  const g = (v, t) => finite(v) && v > t;
  const l = (v, t) => finite(v) && v < t;
  for (const side of ['LONG', 'SHORT']) {
    const L = side === 'LONG';
    // 거래량 RSI (기간 스윕)
    for (const p of [5, 9, 14, 21, 30]) {
      const fk = `volRsi${p}`;
      A(`volRsi${p}_gt70`, 'volRsi', side, `p=${p}`, `거래량 RSI(${p})>70(거래량 급증)`, (f, i) => g(f[fk][i], 70));
      A(`volRsi${p}_gt80`, 'volRsi', side, `p=${p}`, `거래량 RSI(${p})>80`, (f, i) => g(f[fk][i], 80));
      A(`volRsi${p}_lt30`, 'volRsi', side, `p=${p}`, `거래량 RSI(${p})<30`, (f, i) => l(f[fk][i], 30));
      A(`volRsi${p}_lt20`, 'volRsi', side, `p=${p}`, `거래량 RSI(${p})<20`, (f, i) => l(f[fk][i], 20));
    }
    // RSI (기간 스윕)
    for (const p of [5, 9, 14, 21, 30]) {
      const fk = `rsi${p}`;
      if (L) {
        A(`rsi${p}_lt30`, 'rsi', side, `p=${p}`, `RSI(${p})<30`, (f, i) => l(f[fk][i], 30));
        A(`rsi${p}_lt25`, 'rsi', side, `p=${p}`, `RSI(${p})<25`, (f, i) => l(f[fk][i], 25));
        A(`rsi${p}_gt55`, 'rsi', side, `p=${p}`, `RSI(${p})>55`, (f, i) => g(f[fk][i], 55));
        A(`rsi${p}_gt65`, 'rsi', side, `p=${p}`, `RSI(${p})>65`, (f, i) => g(f[fk][i], 65));
      } else {
        A(`rsi${p}_gt70`, 'rsi', side, `p=${p}`, `RSI(${p})>70`, (f, i) => g(f[fk][i], 70));
        A(`rsi${p}_gt75`, 'rsi', side, `p=${p}`, `RSI(${p})>75`, (f, i) => g(f[fk][i], 75));
        A(`rsi${p}_lt45`, 'rsi', side, `p=${p}`, `RSI(${p})<45`, (f, i) => l(f[fk][i], 45));
        A(`rsi${p}_lt35`, 'rsi', side, `p=${p}`, `RSI(${p})<35`, (f, i) => l(f[fk][i], 35));
      }
    }
    // MACD (설정 스윕)
    for (const cfg of ['8_17_9', '12_26_9', '19_39_9', '5_35_5']) {
      const lbl = cfg.replaceAll('_', '/');
      if (L) {
        A(`macd_${cfg}_hist_pos`, 'macd', side, `MACD ${lbl}`, `MACD(${lbl}) 히스토그램>0`, (f, i) => g(f.macdCfg[cfg].hist[i], 0));
        A(`macd_${cfg}_hist_rise`, 'macd', side, `MACD ${lbl}`, `MACD(${lbl}) 히스토그램 상승`, (f, i) => finite(f.macdCfg[cfg].hist[i]) && finite(f.macdCfg[cfg].hist[i - 1]) && f.macdCfg[cfg].hist[i] > f.macdCfg[cfg].hist[i - 1]);
      } else {
        A(`macd_${cfg}_hist_neg`, 'macd', side, `MACD ${lbl}`, `MACD(${lbl}) 히스토그램<0`, (f, i) => l(f.macdCfg[cfg].hist[i], 0));
        A(`macd_${cfg}_hist_fall`, 'macd', side, `MACD ${lbl}`, `MACD(${lbl}) 히스토그램 하락`, (f, i) => finite(f.macdCfg[cfg].hist[i]) && finite(f.macdCfg[cfg].hist[i - 1]) && f.macdCfg[cfg].hist[i] < f.macdCfg[cfg].hist[i - 1]);
      }
    }
    // Stochastic (설정 스윕)
    for (const cfg of ['5_3_3', '14_3_3', '21_5_5']) {
      const lbl = cfg.replaceAll('_', '/');
      const s = (f) => f.stochCfg[cfg];
      if (L) {
        A(`stoch_${cfg}_oversold_cross`, 'stoch', side, `Stoch ${lbl}`, `스토캐스틱(${lbl}) 과매도 골든크로스`, (f, i) => s(f).crossUp[i] === 1 && l(s(f).K[i], 35));
        A(`stoch_${cfg}_strong`, 'stoch', side, `Stoch ${lbl}`, `스토캐스틱(${lbl}) K>50 & K>D`, (f, i) => g(s(f).K[i], 50) && finite(s(f).D[i]) && s(f).K[i] > s(f).D[i]);
      } else {
        A(`stoch_${cfg}_overbought_cross`, 'stoch', side, `Stoch ${lbl}`, `스토캐스틱(${lbl}) 과매수 데드크로스`, (f, i) => s(f).crossDown[i] === 1 && g(s(f).K[i], 65));
        A(`stoch_${cfg}_weak`, 'stoch', side, `Stoch ${lbl}`, `스토캐스틱(${lbl}) K<50 & K<D`, (f, i) => l(s(f).K[i], 50) && finite(s(f).D[i]) && s(f).K[i] < s(f).D[i]);
      }
    }
    // MFI (기간 스윕)
    for (const p of [7, 14, 21, 30]) {
      const fk = `mfi${p}`;
      if (L) {
        A(`mfi${p}_lt20`, 'mfi', side, `p=${p}`, `MFI(${p})<20`, (f, i) => l(f[fk][i], 20));
        A(`mfi${p}_lt30`, 'mfi', side, `p=${p}`, `MFI(${p})<30`, (f, i) => l(f[fk][i], 30));
        A(`mfi${p}_gt50`, 'mfi', side, `p=${p}`, `MFI(${p})>50`, (f, i) => g(f[fk][i], 50));
        A(`mfi${p}_gt60`, 'mfi', side, `p=${p}`, `MFI(${p})>60`, (f, i) => g(f[fk][i], 60));
      } else {
        A(`mfi${p}_gt80`, 'mfi', side, `p=${p}`, `MFI(${p})>80`, (f, i) => g(f[fk][i], 80));
        A(`mfi${p}_gt70`, 'mfi', side, `p=${p}`, `MFI(${p})>70`, (f, i) => g(f[fk][i], 70));
        A(`mfi${p}_lt50`, 'mfi', side, `p=${p}`, `MFI(${p})<50`, (f, i) => l(f[fk][i], 50));
        A(`mfi${p}_lt40`, 'mfi', side, `p=${p}`, `MFI(${p})<40`, (f, i) => l(f[fk][i], 40));
      }
    }
    // CMF (기간 스윕)
    for (const p of [10, 20, 50]) {
      const fk = `cmf${p}`;
      if (L) {
        A(`cmf${p}_gt01`, 'cmf', side, `p=${p}`, `CMF(${p})>0.1`, (f, i) => g(f[fk][i], 0.1));
        A(`cmf${p}_gt02`, 'cmf', side, `p=${p}`, `CMF(${p})>0.2`, (f, i) => g(f[fk][i], 0.2));
      } else {
        A(`cmf${p}_lt-01`, 'cmf', side, `p=${p}`, `CMF(${p})<-0.1`, (f, i) => l(f[fk][i], -0.1));
        A(`cmf${p}_lt-02`, 'cmf', side, `p=${p}`, `CMF(${p})<-0.2`, (f, i) => l(f[fk][i], -0.2));
      }
    }
    // 거래량 비율 (MA 기간 스윕)
    for (const p of [10, 20, 50]) {
      const fk = `volRatio${p}`;
      A(`volRatio${p}_gt15`, 'volRatio', side, `MA=${p}`, `거래량/${p}봉평균 >1.5배`, (f, i) => g(f[fk][i], 1.5));
      A(`volRatio${p}_gt25`, 'volRatio', side, `MA=${p}`, `거래량/${p}봉평균 >2.5배`, (f, i) => g(f[fk][i], 2.5));
      A(`volRatio${p}_dry06`, 'volRatio', side, `MA=${p}`, `거래량/${p}봉평균 <0.6배`, (f, i) => l(f[fk][i], 0.6));
    }
    // OBV/PVT/Force/EOM 기간 스윕
    for (const p of [5, 10, 20]) A(`obv${p}_pos`, 'obv', side, `p=${p}`, `OBV ${p}봉 기울기 양수`, (f, i) => g(f[`obvSlope${p}`][i], 0.05));
    for (const p of [5, 10, 20]) A(`obv${p}_neg`, 'obv', side, `p=${p}`, `OBV ${p}봉 기울기 음수`, (f, i) => l(f[`obvSlope${p}`][i], -0.05));
    for (const p of [10, 20]) A(`pvt${p}_pos`, 'pvt', side, `p=${p}`, `PVT ${p}봉 상승`, (f, i) => g(f[`pvtSlope${p}`][i], 0));
    for (const p of [10, 20]) A(`pvt${p}_neg`, 'pvt', side, `p=${p}`, `PVT ${p}봉 하락`, (f, i) => l(f[`pvtSlope${p}`][i], 0));
    for (const p of [7, 13, 21]) A(`force${p}_pos`, 'force', side, `p=${p}`, `Force Index(${p})>0.5`, (f, i) => g(f[`force${p}`][i], 0.5));
    for (const p of [7, 13, 21]) A(`force${p}_neg`, 'force', side, `p=${p}`, `Force Index(${p})<-0.5`, (f, i) => l(f[`force${p}`][i], -0.5));
    for (const p of [7, 14, 21]) A(`eom${p}_pos`, 'eom', side, `p=${p}`, `EOM(${p})>0.05`, (f, i) => g(f[`eom${p}`][i], 0.05));
    for (const p of [7, 14, 21]) A(`eom${p}_neg`, 'eom', side, `p=${p}`, `EOM(${p})<-0.05`, (f, i) => l(f[`eom${p}`][i], -0.05));
    // ROC 기간 스윕
    for (const p of [5, 10, 20, 60]) {
      if (L) { A(`roc${p}_pos`, 'roc', side, `p=${p}`, `ROC(${p})>0`, (f, i) => g(f[`roc${p}`][i], 0)); A(`roc${p}_lt-5`, 'roc', side, `p=${p}`, `ROC(${p})<-5%`, (f, i) => l(f[`roc${p}`][i], -5)); }
      else { A(`roc${p}_neg`, 'roc', side, `p=${p}`, `ROC(${p})<0`, (f, i) => l(f[`roc${p}`][i], 0)); A(`roc${p}_gt5`, 'roc', side, `p=${p}`, `ROC(${p})>+5%`, (f, i) => g(f[`roc${p}`][i], 5)); }
    }
    // CCI / Williams %R / TRIX / ADX / ATR / BB / Keltner / Donchian 스윕
    for (const p of [14, 20, 40]) {
      if (L) { A(`cci${p}_lt-100`, 'cci', side, `p=${p}`, `CCI(${p})<-100`, (f, i) => l(f[`cci${p}`][i], -100)); A(`cci${p}_gt0`, 'cci', side, `p=${p}`, `CCI(${p})>0`, (f, i) => g(f[`cci${p}`][i], 0)); }
      else { A(`cci${p}_gt100`, 'cci', side, `p=${p}`, `CCI(${p})>100`, (f, i) => g(f[`cci${p}`][i], 100)); A(`cci${p}_lt0`, 'cci', side, `p=${p}`, `CCI(${p})<0`, (f, i) => l(f[`cci${p}`][i], 0)); }
    }
    for (const p of [7, 14, 21]) {
      if (L) A(`willr${p}_lt-80`, 'willr', side, `p=${p}`, `Williams %R(${p})<-80`, (f, i) => l(f[`willr${p}`][i], -80));
      else A(`willr${p}_gt-20`, 'willr', side, `p=${p}`, `Williams %R(${p})>-20`, (f, i) => g(f[`willr${p}`][i], -20));
    }
    for (const p of [12, 15, 20]) {
      if (L) A(`trix${p}_pos`, 'trix', side, `p=${p}`, `TRIX(${p})>0`, (f, i) => g(f[`trix${p}`][i], 0));
      else A(`trix${p}_neg`, 'trix', side, `p=${p}`, `TRIX(${p})<0`, (f, i) => l(f[`trix${p}`][i], 0));
    }
    for (const p of [7, 14, 21]) {
      if (L) A(`adx${p}_bull`, 'adx', side, `p=${p}`, `ADX(${p})>25 & +DI>-DI`, (f, i) => g(f[`adx${p}`][i], 25) && finite(f[`plusDi${p}`][i]) && f[`plusDi${p}`][i] > f[`minusDi${p}`][i]);
      else A(`adx${p}_bear`, 'adx', side, `p=${p}`, `ADX(${p})>25 & -DI>+DI`, (f, i) => g(f[`adx${p}`][i], 25) && finite(f[`plusDi${p}`][i]) && f[`minusDi${p}`][i] > f[`plusDi${p}`][i]);
    }
    for (const p of [7, 14, 21]) {
      A(`atr${p}_high`, 'atr', side, `p=${p}`, `ATR(${p}) 50봉평균 대비 1.2배+`, (f, i) => g(f[`atrRel${p}`][i], 1.2));
      A(`atr${p}_low`, 'atr', side, `p=${p}`, `ATR(${p}) 50봉평균 대비 0.8배-`, (f, i) => finite(f[`atrRel${p}`][i]) && f[`atrRel${p}`][i] < 0.8);
    }
    for (const p of [10, 20, 30]) {
      if (L) {
        A(`bb${p}_lower`, 'bb', side, `p=${p}`, `볼린저(${p}) 하단 터치 %B<0.05`, (f, i) => l(f.bbCfg[p].pctB[i], 0.05));
        A(`bb${p}_breakout`, 'bb', side, `p=${p}`, `볼린저(${p}) 상단 돌파 %B>1`, (f, i) => g(f.bbCfg[p].pctB[i], 1));
      } else {
        A(`bb${p}_upper`, 'bb', side, `p=${p}`, `볼린저(${p}) 상단 터치 %B>0.95`, (f, i) => g(f.bbCfg[p].pctB[i], 0.95));
        A(`bb${p}_breakdown`, 'bb', side, `p=${p}`, `볼린저(${p}) 하단 이탈 %B<0`, (f, i) => l(f.bbCfg[p].pctB[i], 0));
      }
      A(`bb${p}_squeeze`, 'bb', side, `p=${p}`, `볼린저(${p}) 밴드폭 50봉평균 0.75배-`, (f, i) => f.bbCfg[p].squeeze[i] === 1);
    }
    for (const [cfg, lbl] of [['20_1_5', '20/1.5'], ['20_2', '20/2'], ['10_1_5', '10/1.5']]) {
      if (L) { A(`kc${cfg}_upper`, 'keltner', side, `KC ${lbl}`, `켈트너(${lbl}) 상단 돌파`, (f, i) => g(f.kcCfg[cfg].pos[i], 1)); A(`kc${cfg}_lower`, 'keltner', side, `KC ${lbl}`, `켈트너(${lbl}) 하단 터치`, (f, i) => l(f.kcCfg[cfg].pos[i], -1)); }
      else { A(`kc${cfg}_upper`, 'keltner', side, `KC ${lbl}`, `켈트너(${lbl}) 상단 터치`, (f, i) => g(f.kcCfg[cfg].pos[i], 1)); A(`kc${cfg}_lower`, 'keltner', side, `KC ${lbl}`, `켈트너(${lbl}) 하단 이탈`, (f, i) => l(f.kcCfg[cfg].pos[i], -1)); }
    }
    for (const p of [10, 20, 55]) {
      if (L) {
        A(`don${p}_breakout`, 'donchian', side, `p=${p}`, `돈치안(${p}) 고가 돌파`, (f, i) => finite(f.donCfg[p].hi[i]) && f.close[i] > f.donCfg[p].hi[i]);
        A(`don${p}_low20`, 'donchian', side, `p=${p}`, `돈치안(${p}) 채널 하단 20%-`, (f, i) => l(f.donCfg[p].pos[i], 0.2));
      } else {
        A(`don${p}_breakdown`, 'donchian', side, `p=${p}`, `돈치안(${p}) 저가 이탈`, (f, i) => finite(f.donCfg[p].lo[i]) && f.close[i] < f.donCfg[p].lo[i]);
        A(`don${p}_high20`, 'donchian', side, `p=${p}`, `돈치안(${p}) 채널 상단 80%+`, (f, i) => g(f.donCfg[p].pos[i], 0.8));
      }
    }
    for (const cfg of ['10_3', '7_2', '14_4']) {
      const lbl = cfg.replace('_', '/');
      if (L) A(`st${cfg}_bull`, 'supertrend', side, `ST ${lbl}`, `SuperTrend(${lbl}) 상승`, (f, i) => f.stCfg[cfg].dir[i] === 1);
      else A(`st${cfg}_bear`, 'supertrend', side, `ST ${lbl}`, `SuperTrend(${lbl}) 하락`, (f, i) => f.stCfg[cfg].dir[i] === -1);
    }
    // VWAP/VWMA 스윕
    for (const p of [10, 20, 50]) {
      if (L) {
        A(`vwma${p}_above`, 'vwma', side, `p=${p}`, `VWMA(${p}) 위`, (f, i) => g(f[`vwma${p}Dev`][i], 0.2));
        A(`vwap${p}_neg`, 'vwma', side, `p=${p}`, `VWAP(${p}) 대비 -2%-`, (f, i) => l(f[`vwap${p}Dev`][i], -2));
      } else {
        A(`vwma${p}_below`, 'vwma', side, `p=${p}`, `VWMA(${p}) 아래`, (f, i) => l(f[`vwma${p}Dev`][i], -0.2));
        A(`vwap${p}_pos`, 'vwma', side, `p=${p}`, `VWAP(${p}) 대비 +2%+`, (f, i) => g(f[`vwap${p}Dev`][i], 2));
      }
    }
    // 거래량 파생 지표
    if (L) {
      A('volZ20_gt15', 'volZ', side, 'p=20', '거래량 Z점수>1.5', (f, i) => g(f.volZ20[i], 1.5));
      A('volRoc5_gt50', 'volRoc', side, 'p=5', '거래량 5봉 +50%', (f, i) => g(f.volRoc5[i], 50));
      A('updownVol10_gt15', 'updown', side, 'p=10', '상승/하락 거래량비>1.5', (f, i) => g(f.updownVol10[i], 1.5));
      A('updownVol20_gt15', 'updown', side, 'p=20', '상승/하락 거래량비(20)>1.5', (f, i) => g(f.updownVol20[i], 1.5));
      A('pvCorr_gt05', 'pvcorr', side, 'p=20', '수익률-거래량 상관>0.5', (f, i) => g(f.priceVolCorr20[i], 0.5));
      A('klinger_pos', 'klinger', side, 'fixed', 'Klinger>0', (f, i) => g(f.klinger[i], 0.05));
      A('absorption_bull', 'absorption', side, 'fixed', '거래량1.5배+양봉 상단마감', (f, i) => g(f.volRatio20[i], 1.5) && g(f.closePos[i], 0.7));
      A('climax_low', 'absorption', side, 'fixed', '거래량2배+약세마감+RSI<35', (f, i) => g(f.volRatio20[i], 2) && l(f.closePos[i], 0.3) && l(f.rsi14[i], 35));
    } else {
      A('volZ20_gt15', 'volZ', side, 'p=20', '거래량 Z점수>1.5', (f, i) => g(f.volZ20[i], 1.5));
      A('volRoc5_gt50', 'volRoc', side, 'p=5', '거래량 5봉 +50%', (f, i) => g(f.volRoc5[i], 50));
      A('updownVol10_lt067', 'updown', side, 'p=10', '상승/하락 거래량비<0.67', (f, i) => finite(f.updownVol10[i]) && f.updownVol10[i] < 0.67);
      A('updownVol20_lt067', 'updown', side, 'p=20', '상승/하락 거래량비(20)<0.67', (f, i) => finite(f.updownVol20[i]) && f.updownVol20[i] < 0.67);
      A('pvCorr_neg05', 'pvcorr', side, 'p=20', '수익률-거래량 상관<-0.5', (f, i) => l(f.priceVolCorr20[i], -0.5));
      A('klinger_neg', 'klinger', side, 'fixed', 'Klinger<0', (f, i) => l(f.klinger[i], -0.05));
      A('absorption_bear', 'absorption', side, 'fixed', '거래량1.5배+음봉 하단마감', (f, i) => g(f.volRatio20[i], 1.5) && l(f.closePos[i], 0.3));
      A('climax_high', 'absorption', side, 'fixed', '거래량2배+강세마감+RSI>65', (f, i) => g(f.volRatio20[i], 2) && g(f.closePos[i], 0.7) && g(f.rsi14[i], 65));
    }
    // 추세 강도/구조 (고정 + 일부 스윕)
    for (const p of [14, 25, 50]) {
      if (L) A(`aroon${p}_bull`, 'aroon', side, `p=${p}`, `Aroon(${p}) Up>70 & Down<30`, (f, i) => g(f[`aroonUp${p}`][i], 70) && l(f[`aroonDown${p}`][i], 30));
      else A(`aroon${p}_bear`, 'aroon', side, `p=${p}`, `Aroon(${p}) Down>70 & Up<30`, (f, i) => g(f[`aroonDown${p}`][i], 70) && l(f[`aroonUp${p}`][i], 30));
    }
    for (const p of [14, 21]) {
      if (L) A(`vortex${p}_bull`, 'vortex', side, `p=${p}`, `Vortex(${p}) VI+>VI-`, (f, i) => finite(f[`vortexPlus${p}`][i]) && f[`vortexPlus${p}`][i] > f[`vortexMinus${p}`][i]);
      else A(`vortex${p}_bear`, 'vortex', side, `p=${p}`, `Vortex(${p}) VI->VI+`, (f, i) => finite(f[`vortexPlus${p}`][i]) && f[`vortexMinus${p}`][i] > f[`vortexPlus${p}`][i]);
    }
    for (const p of [9, 14]) {
      if (L) A(`fisher${p}_low`, 'fisher', side, `p=${p}`, `Fisher(${p})<-1.5`, (f, i) => l(f[`fisher${p}`][i], -1.5));
      else A(`fisher${p}_high`, 'fisher', side, `p=${p}`, `Fisher(${p})>1.5`, (f, i) => g(f[`fisher${p}`][i], 1.5));
    }
    if (L) {
      A('ema9_gt_ema21', 'emacross', side, '9/21', 'EMA9>EMA21', (f, i) => finite(f.ema9[i]) && finite(f.ema21[i]) && f.ema9[i] > f.ema21[i]);
      A('ema20_gt_ema50', 'emacross', side, '20/50', 'EMA20>EMA50', (f, i) => finite(f.ema20[i]) && finite(f.ema50[i]) && f.ema20[i] > f.ema50[i]);
      A('ema50_gt_ema200', 'emacross', side, '50/200', 'EMA50>EMA200', (f, i) => finite(f.ema50[i]) && finite(f.ema200[i]) && f.ema50[i] > f.ema200[i]);
      A('above_ema200', 'emacross', side, '200', 'EMA200 위', (f, i) => finite(f.ema200[i]) && f.close[i] > f.ema200[i]);
      A('above_ema20', 'emacross', side, '20', 'EMA20 위', (f, i) => finite(f.ema20[i]) && f.close[i] > f.ema20[i]);
      A('ichimoku_above', 'ichimoku', side, 'fixed', '일목 구름 위+전환>기준', (f, i) => finite(f.spanA[i]) && finite(f.spanB[i]) && f.close[i] > f.spanA[i] && f.close[i] > f.spanB[i] && f.tenkan[i] > f.kijun[i]);
      A('psar_bull', 'psar', side, 'fixed', 'PSAR 상승', (f, i) => f.psarDir[i] === 1);
      A('hma_bull', 'hma', side, '20', 'HullMA20 상승+가격 위', (f, i) => g(f.hmaSlope[i], 0.05) && finite(f.hma20[i]) && f.close[i] > f.hma20[i]);
      A('squeeze_bull', 'squeeze', side, 'fixed', '스퀴즈 모멘텀>0 & 상승', (f, i) => finite(f.squeezeMom[i]) && finite(f.squeezeMom[i - 1]) && f.squeezeMom[i] > 0 && f.squeezeMom[i] > f.squeezeMom[i - 1]);
      A('wave_oversold_cross', 'wavetrend', side, 'fixed', '웨이브트렌드 과매도 상향교차', (f, i) => f.waveCrossUp[i] === 1 && l(f.wt1[i], -30));
      A('qqe_long', 'qqe', side, 'fixed', 'QQE 롱 추세', (f, i) => f.qqeLong[i] === 1);
      A('effRatio_gt03', 'effratio', side, 'p=20', '효율지수>0.3', (f, i) => g(f.effRatio20[i], 0.3));
      A('reg_pos_r2', 'regression', side, 'p=20', '회귀 기울기 양수 & R²>0.5', (f, i) => g(f.regSlopePct[i], 0) && g(f.regR2[i], 0.5));
      A('ao_pos', 'ao', side, '5/34', 'Awesome Oscillator>0', (f, i) => g(f.ao[i], 0));
      A('ult_lt30', 'ultimate', side, '7/14/28', 'Ultimate<30', (f, i) => l(f.ult[i], 30));
      A('dpo_pos', 'dpo', side, '20', 'DPO>0', (f, i) => g(f.dpo[i], 0));
      A('kst_pos', 'kst', side, 'fixed', 'KST>0', (f, i) => g(f.kst[i], 0));
      A('stretch_below', 'stretch', side, '2ATR', 'EMA20 대비 -2ATR 이하', (f, i) => l(f.distEma20Atr[i], -2));
      A('bb_lower_touch', 'stretch', side, 'fixed', '종가 봉 하단 20%- & ATR높음', (f, i) => l(f.closePos[i], 0.2) && g(f.atrRel14[i], 1.2));
      A('gap_down', 'gap', side, 'fixed', '갭 하락 -1%', (f, i) => l(f.gapPct[i], -1));
      A('drop3', 'streak', side, '3', '3봉 연속 하락', (f, i) => f.streak[i] <= -3);
      A('connors_oversold', 'streak', side, 'RSI2<15', 'RSI2<15 & 2봉 연속 하락', (f, i) => l(f.rsi2[i], 15) && f.streak[i] <= -2);
    } else {
      A('ema9_lt_ema21', 'emacross', side, '9/21', 'EMA9<EMA21', (f, i) => finite(f.ema9[i]) && finite(f.ema21[i]) && f.ema9[i] < f.ema21[i]);
      A('ema20_lt_ema50', 'emacross', side, '20/50', 'EMA20<EMA50', (f, i) => finite(f.ema20[i]) && finite(f.ema50[i]) && f.ema20[i] < f.ema50[i]);
      A('ema50_lt_ema200', 'emacross', side, '50/200', 'EMA50<EMA200', (f, i) => finite(f.ema50[i]) && finite(f.ema200[i]) && f.ema50[i] < f.ema200[i]);
      A('below_ema200', 'emacross', side, '200', 'EMA200 아래', (f, i) => finite(f.ema200[i]) && f.close[i] < f.ema200[i]);
      A('below_ema20', 'emacross', side, '20', 'EMA20 아래', (f, i) => finite(f.ema20[i]) && f.close[i] < f.ema20[i]);
      A('ichimoku_below', 'ichimoku', side, 'fixed', '일목 구름 아래+전환<기준', (f, i) => finite(f.spanA[i]) && finite(f.spanB[i]) && f.close[i] < f.spanA[i] && f.close[i] < f.spanB[i] && f.tenkan[i] < f.kijun[i]);
      A('psar_bear', 'psar', side, 'fixed', 'PSAR 하락', (f, i) => f.psarDir[i] === -1);
      A('hma_bear', 'hma', side, '20', 'HullMA20 하락+가격 아래', (f, i) => l(f.hmaSlope[i], -0.05) && finite(f.hma20[i]) && f.close[i] < f.hma20[i]);
      A('squeeze_bear', 'squeeze', side, 'fixed', '스퀴즈 모멘텀<0 & 하락', (f, i) => finite(f.squeezeMom[i]) && finite(f.squeezeMom[i - 1]) && f.squeezeMom[i] < 0 && f.squeezeMom[i] < f.squeezeMom[i - 1]);
      A('wave_overbought_cross', 'wavetrend', side, 'fixed', '웨이브트렌드 과매수 하향교차', (f, i) => f.waveCrossDown[i] === 1 && g(f.wt1[i], 30));
      A('qqe_short', 'qqe', side, 'fixed', 'QQE 숏 추세', (f, i) => f.qqeShort[i] === 1);
      A('effRatio_gt03', 'effratio', side, 'p=20', '효율지수>0.3', (f, i) => g(f.effRatio20[i], 0.3));
      A('reg_neg_r2', 'regression', side, 'p=20', '회귀 기울기 음수 & R²>0.5', (f, i) => l(f.regSlopePct[i], 0) && g(f.regR2[i], 0.5));
      A('ao_neg', 'ao', side, '5/34', 'Awesome Oscillator<0', (f, i) => l(f.ao[i], 0));
      A('ult_gt70', 'ultimate', side, '7/14/28', 'Ultimate>70', (f, i) => g(f.ult[i], 70));
      A('dpo_neg', 'dpo', side, '20', 'DPO<0', (f, i) => l(f.dpo[i], 0));
      A('kst_neg', 'kst', side, 'fixed', 'KST<0', (f, i) => l(f.kst[i], 0));
      A('stretch_above', 'stretch', side, '2ATR', 'EMA20 대비 +2ATR 이상', (f, i) => g(f.distEma20Atr[i], 2));
      A('bb_upper_touch', 'stretch', side, 'fixed', '종가 봉 상단 20%+ & ATR높음', (f, i) => g(f.closePos[i], 0.8) && g(f.atrRel14[i], 1.2));
      A('gap_up', 'gap', side, 'fixed', '갭 상승 +1%', (f, i) => g(f.gapPct[i], 1));
      A('rise3', 'streak', side, '3', '3봉 연속 상승', (f, i) => f.streak[i] >= 3);
      A('connors_overbought', 'streak', side, 'RSI2>85', 'RSI2>85 & 2봉 연속 상승', (f, i) => g(f.rsi2[i], 85) && f.streak[i] >= 2);
    }
  }
  return atoms;
}
export let PARAM_ATOMS = buildParamAtoms();
export let PARAM_ATOM_BY_ID = new Map(PARAM_ATOMS.map((a) => [a.id, a]));
export function setAtomCatalog(list) {
  PARAM_ATOMS = list;
  PARAM_ATOM_BY_ID = new Map(list.map((a) => [a.id, a]));
}

/* ── 로더 / 비용 ──────────────────────────────────────── */
function loadSeries(lane, tf) {
  const series = [];
  const push = (symbol, rows) => {
    if (!Array.isArray(rows) || rows.length < 320) return;
    const clean = rows.map((r) => ({ time: Number(r.time ?? r.openTime ?? r.t), open: Number(r.open), high: Number(r.high), low: Number(r.low), close: Number(r.close), volume: Number(r.volume ?? 0) }))
      .filter((r) => [r.time, r.open, r.high, r.low, r.close].every(finite) && r.open > 0 && r.close > 0 && r.high >= r.low)
      .sort((a, b) => a.time - b.time);
    if (clean.length >= 320) series.push({ symbol, rows: clean });
  };
  if (lane === 'FUTURES' || lane === 'SPOT') {
    for (const f of readdirSync(CANDLE_DIR)) {
      if (!f.endsWith('.json')) continue;
      try {
        const j = JSON.parse(readFileSync(path.join(CANDLE_DIR, f), 'utf8'));
        const l = j.lane === 'FUTURES' || j.lane === 'SPOT' ? j.lane : f.startsWith('futures_') ? 'FUTURES' : f.startsWith('spot_') ? 'SPOT' : null;
        const t = j.timeframe ?? (f.includes('_4H') ? '4H' : f.includes('_60m') ? '60m' : f.includes('_1D') ? '1D' : null);
        if (l === lane && String(t) === tf) push(String(j.symbol ?? f), j.rows ?? j.candles);
      } catch { /* skip */ }
    }
  } else {
    const dir = path.join(STOCKS_DIR, lane);
    if (existsSync(dir)) {
      for (const f of readdirSync(dir)) {
        if (!f.endsWith('.json')) continue;
        try {
          const j = JSON.parse(readFileSync(path.join(dir, f), 'utf8'));
          const t = j.timeframe ?? (f.includes('_1D') ? '1D' : f.includes('_60m') ? '60m' : null);
          if (String(t) === tf) push(String(j.symbol ?? f), j.rows ?? j.candles);
        } catch { /* skip */ }
      }
    }
  }
  return series;
}
function loadCosts() {
  const raw = readFileSync(COST_PATH); const sha256 = createHash('sha256').update(raw).digest('hex');
  const approvals = readFileSync(APPROVAL_PATH, 'utf8').split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  if (!approvals.some((a) => a.sha256 === sha256)) throw new Error(`COST_TABLE_NOT_APPROVED:${sha256}`);
  const table = JSON.parse(raw.toString('utf8'));
  const byKey = {};
  for (const c of LANES) { const bps = table?.markets?.[c.costKey]?.roundTripBps; if (!finite(bps)) throw new Error(`COST_MISSING:${c.costKey}`); byKey[`${c.lane}:${c.tf}`] = bps; }
  return { sha256, modelVersion: table?.modelVersion, costBps: byKey };
}

/* ── 통계 ─────────────────────────────────────────────── */
function listStats(list, fwdNet) {
  const n = list.length; if (!n) return { n: 0, mean: NaN, t: NaN };
  let s = 0, ss = 0;
  for (let k = 0; k < n; k += 1) { const v = fwdNet[list[k]]; s += v; ss += v * v; }
  const m = s / n; const varv = n > 1 ? Math.max(0, (ss - n * m * m) / (n - 1)) : 0; const sd = Math.sqrt(varv);
  return { n, mean: m, t: sd > 0 ? m / (sd / Math.sqrt(n)) : NaN };
}
function mergeLists(a, b) {
  const out = []; let i = 0, j = 0;
  while (i < a.length && j < b.length) { const x = a[i], y = b[j]; if (x === y) { out.push(x); i += 1; j += 1; } else if (x < y) i += 1; else j += 1; }
  return out;
}
function statsOfIdx(idx, fwdNet, symbols, days) {
  const n = idx.length; if (!n) return { n: 0, mean: NaN, t: NaN, symbols: 0, posSymbolRatio: NaN, posDayShare: NaN, lodoMin: NaN };
  let s = 0, ss = 0; const symAgg = new Map(), dayAgg = new Map();
  for (let k = 0; k < n; k += 1) {
    const p = idx[k], v = fwdNet[p]; s += v; ss += v * v;
    const sy = symbols[p]; const a = symAgg.get(sy); if (a) { a.s += v; a.n += 1; } else symAgg.set(sy, { s: v, n: 1 });
    const d = days[p]; const b = dayAgg.get(d); if (b) { b.s += v; b.n += 1; } else dayAgg.set(d, { s: v, n: 1 });
  }
  const m = s / n; const varv = n > 1 ? Math.max(0, (ss - n * m * m) / (n - 1)) : 0; const sd = Math.sqrt(varv);
  let posSym = 0; for (const a of symAgg.values()) if (a.s / a.n > 0) posSym += 1;
  let posDay = 0; for (const b of dayAgg.values()) if (b.s / b.n > 0) posDay += 1;
  let lodo = Infinity;
  for (const b of dayAgg.values()) { const rest = n - b.n; if (rest <= 0) continue; const v = (s - b.s) / rest; if (v < lodo) lodo = v; }
  return { n, mean: m, t: sd > 0 ? m / (sd / Math.sqrt(n)) : NaN, symbols: symAgg.size, posSymbolRatio: symAgg.size ? posSym / symAgg.size : NaN, posDayShare: dayAgg.size ? posDay / dayAgg.size : NaN, days: dayAgg.size, lodoMin: finite(lodo) ? lodo : NaN };
}
const medianT = (arr) => { if (!arr.length) return 0; const a = [...arr].sort((x, y) => x - y); return a[Math.floor(a.length / 2)]; };

/* ── 레인-방향 분석 ───────────────────────────────────── */
function analyze({ parts, side, tf, costBps, horizonBars, splitT }) {
  // 풀링
  let nPool = 0;
  for (const p of parts) nPool += p.lastI - START_BAR + 1;
  if (!nPool) return null;
  const cols = {};
  const first = parts[0].feats;
  const copyKeys = new Set();
  const srcArr = new Map();
  for (const [k, v] of Object.entries(first)) {
    if (k === 'macdCfg' || k === 'stochCfg' || k === 'bbCfg' || k === 'kcCfg' || k === 'donCfg' || k === 'stCfg') {
      for (const [sub, obj] of Object.entries(v)) {
        for (const [kk, arr] of Object.entries(obj)) {
          const key = `${k}.${sub}.${kk}`;
          const ref = (f) => f[k][sub][kk];
          copyKeys.add(key); cols[key] = new Float64Array(nPool); srcArr.set(key, ref);
        }
      }
      continue;
    }
    if (Array.isArray(v) || ArrayBuffer.isView(v)) { copyKeys.add(k); cols[k] = new Float64Array(nPool); srcArr.set(k, (f) => f[k]); }
  }
  const fwdNet = new Float64Array(nPool), barTime = new Float64Array(nPool), symId = new Uint16Array(nPool), dayId = new Int32Array(nPool);
  let w = 0;
  for (let si = 0; si < parts.length; si += 1) {
    const { rows, feats, lastI } = parts[si];
    for (let i = START_BAR; i <= lastI; i += 1) {
      const entry = rows[i + 1].open, exit = rows[i + 1 + horizonBars].open;
      if (entry > 0 && exit > 0) { const gross = side === 'LONG' ? (exit - entry) / entry : (entry - exit) / entry; fwdNet[w] = gross - costBps / 10_000; } else fwdNet[w] = NaN;
      barTime[w] = rows[i].time; symId[w] = si; dayId[w] = Math.floor((rows[i].time + 9 * 3600_000) / 86400_000);
      for (const key of copyKeys) {
        const arr = srcArr.get(key)(feats);
        cols[key][w] = arr[i];
      }
      w += 1;
    }
  }
  const N = w;
  const validFwd = new Uint8Array(N); for (let i = 0; i < N; i += 1) validFwd[i] = finite(fwdNet[i]) ? 1 : 0;
  const trainAll = [], oosAll = [];
  for (let i = 0; i < N; i += 1) if (validFwd[i]) (barTime[i] < splitT ? trainAll : oosAll).push(i);
  const baseTrain = listStats(trainAll, fwdNet).mean, baseOos = listStats(oosAll, fwdNet).mean;
  const trainMidT = medianT(trainAll.map((i) => barTime[i])), oosMidT = medianT(oosAll.map((i) => barTime[i]));
  const trH1 = trainAll.filter((i) => barTime[i] < trainMidT), trH2 = trainAll.filter((i) => barTime[i] >= trainMidT);
  const ooH1 = oosAll.filter((i) => barTime[i] < oosMidT), ooH2 = oosAll.filter((i) => barTime[i] >= oosMidT);
  const baseTrH1 = listStats(trH1, fwdNet).mean, baseTrH2 = listStats(trH2, fwdNet).mean;
  const baseOoH1 = listStats(ooH1, fwdNet).mean, baseOoH2 = listStats(ooH2, fwdNet).mean;

  // 중첩 설정(cfg) 접근이 가능한 뷰: cols는 'bbCfg.20.pctB' 같은 평탄 키
  const nestedCols = {};
  for (const key of copyKeys) {
    if (!key.includes('.')) continue;
    const [a, b, c] = key.split('.');
    if (!nestedCols[a]) nestedCols[a] = {};
    if (!nestedCols[a][b]) nestedCols[a][b] = {};
    nestedCols[a][b][c] = cols[key];
  }
  const view = new Proxy(cols, { get(t, p) { return (typeof p === 'string' && nestedCols[p]) ? nestedCols[p] : t[p]; } });
  const validIdx = [];
  for (let i = 0; i < N; i += 1) if (validFwd[i]) validIdx.push(i);
  const atoms = PARAM_ATOMS.filter((a) => a.side === side);
  const atomData = [];
  for (const atom of atoms) {
    const list = [];
    let bad = false;
    try { atom.test(view, validIdx[0]); } catch { bad = true; }
    if (!bad) {
      for (let k = 0; k < validIdx.length; k += 1) { const i = validIdx[k]; if (atom.test(view, i)) list.push(i); }
    }
    const tr = []; for (const i of list) if (barTime[i] < splitT) tr.push(i);
    const st = listStats(tr, fwdNet);
    atomData.push({ atom, list, trainList: tr, trainStats: st });
  }

  // 단일 조건: 패밀리별 최고 설정과 전체 상위 (기간/설정 비교용)
  const singleAll = [];
  for (const d of atomData) {
    if (d.trainStats.n < 60) continue;
    const pl = d.list; const oosL = []; for (const i of pl) if (barTime[i] >= splitT) oosL.push(i);
    const oosSt = listStats(oosL, fwdNet);
    singleAll.push({
      id: d.atom.id, family: d.atom.family, setting: d.atom.setting, desc: d.atom.desc,
      train: { n: d.trainStats.n, mean: d.trainStats.mean, t: d.trainStats.t },
      oos: { n: oosSt.n, mean: oosSt.mean, t: oosSt.t },
    });
  }
  const bestByFamily = {};
  for (const s of singleAll) {
    const cur = bestByFamily[s.family];
    if (!cur || (s.train.t > cur.train.t && s.train.n >= 80) || (cur.train.n < 80 && s.train.n >= 80)) bestByFamily[s.family] = s;
  }
  const settingTable = Object.fromEntries(Object.entries(bestByFamily).map(([k, v]) => [k, v]));
  // 설정별 최고 원자만 남겨 기간/설정 민감도를 공정 비교
  const settingVariants = {};
  {
    const bestByFamSetting = new Map();
    for (const s of singleAll) {
      if (s.train.n < 80) continue;
      const k = `${s.family}|${s.setting}`;
      const cur = bestByFamSetting.get(k);
      if (!cur || s.train.t > cur.train.t) bestByFamSetting.set(k, s);
    }
    for (const s of bestByFamSetting.values()) {
      if (!settingVariants[s.family]) settingVariants[s.family] = [];
      settingVariants[s.family].push(s);
    }
    for (const fam of Object.keys(settingVariants)) settingVariants[fam].sort((a, b) => b.train.t - a.train.t);
  }

  // 콤보 풀: 패밀리별 train t 상위 TOP_PER_FAMILY + volRsi/macd 상위 추가
  const byFam = new Map();
  for (const d of atomData) { if (d.trainStats.n < 80) continue; if (!byFam.has(d.atom.family)) byFam.set(d.atom.family, []); byFam.get(d.atom.family).push(d); }
  const pool = [];
  for (const [, arr] of byFam.entries()) {
    arr.sort((a, b) => (b.trainStats.t ?? -Infinity) - (a.trainStats.t ?? -Infinity));
    for (const x of arr.slice(0, TOP_PER_FAMILY)) pool.push(x);
  }
  pool.sort((a, b) => (b.trainStats.t ?? -Infinity) - (a.trainStats.t ?? -Infinity));
  const atomPool = pool.slice(0, POOL_CAP);
  // 거래량 RSI / MACD 설정이 풀에 반드시 있도록 보강
  for (const fam of ['volRsi', 'macd']) {
    const best = (byFam.get(fam) ?? []).slice(0, 3);
    for (const b of best) if (!atomPool.includes(b)) atomPool.push(b);
  }

  const trainMap = new Map(atomPool.map((d) => [d.atom.id, d.trainList]));
  let pairTrials = 0, tripleTrials = 0;
  const pairCands = [];
  for (let a = 0; a < atomPool.length; a += 1) {
    for (let b = a + 1; b < atomPool.length; b += 1) {
      const A = atomPool[a], B = atomPool[b];
      pairTrials += 1;
      const inter = mergeLists(trainMap.get(A.atom.id), trainMap.get(B.atom.id));
      if (inter.length < MIN_TRAIN_N) continue;
      const st = listStats(inter, fwdNet);
      if (!(st.mean > 0) || !(st.t >= 1.8)) continue;
      pairCands.push({ ids: [A.atom.id, B.atom.id], fams: [A.atom.family, B.atom.family], trainStats: st, trainIdx: inter, score: st.t });
    }
  }
  pairCands.sort((x, y) => y.score - x.score);
  const topPairs = pairCands.slice(0, TOP_PAIRS);
  const tripleCands = [];
  for (const pair of topPairs) {
    for (const other of atomData) {
      if (pair.ids.includes(other.atom.id)) continue;
      tripleTrials += 1;
      const inter = mergeLists(pair.trainIdx, other.trainList);
      if (inter.length < MIN_TRAIN_N) continue;
      const st = listStats(inter, fwdNet);
      if (!(st.mean > 0) || !(st.t >= 2.0)) continue;
      tripleCands.push({ ids: [...pair.ids, other.atom.id], fams: [...pair.fams, other.atom.family], trainStats: st, trainIdx: inter, score: st.t });
    }
  }
  tripleCands.sort((x, y) => y.score - x.score);
  const trials = atoms.length + pairTrials + tripleTrials;

  // 검증
  function evaluate(cand) {
    const lists = cand.ids.map((id) => atomData.find((d) => d.atom.id === id).list);
    const allIdx = [];
    outer: for (const i of lists[0]) { for (let k = 1; k < lists.length; k += 1) if (!binaryHas(lists[k], i)) continue outer; allIdx.push(i); }
    const tr = [], oos = [];
    for (const i of allIdx) (barTime[i] < splitT ? tr : oos).push(i);
    const stTr = statsOfIdx(tr, fwdNet, symId, dayId), stOos = statsOfIdx(oos, fwdNet, symId, dayId);
    const tr1 = tr.filter((i) => barTime[i] < trainMidT), tr2 = tr.filter((i) => barTime[i] >= trainMidT);
    const oo1 = oos.filter((i) => barTime[i] < oosMidT), oo2 = oos.filter((i) => barTime[i] >= oosMidT);
    const tr1m = listStats(tr1, fwdNet).mean, tr2m = listStats(tr2, fwdNet).mean, oo1m = listStats(oo1, fwdNet).mean, oo2m = listStats(oo2, fwdNet).mean;
    const p = pTwoSided(stTr.t), pAdj = Math.min(1, p * trials);
    const gates = {
      trainN: stTr.n >= MIN_TRAIN_N, oosN: stOos.n >= MIN_OOS_N,
      trainMean: stTr.mean > 0, oosMean: stOos.mean > 0, trainT: stTr.t >= 2.0, oosT: stOos.t >= 1.2,
      trainHalves: tr1m > 0 && tr2m > 0, oosHalves: oo1m > 0 && oo2m > 0,
      trainExcessH1: tr1m > baseTrH1, trainExcessH2: tr2m > baseTrH2,
      oosExcess: stOos.mean > baseOos, oosExcessH1: oo1m > baseOoH1, oosExcessH2: oo2m > baseOoH2,
      symbolsTrain: stTr.symbols >= 6, symbolsOos: stOos.symbols >= 5,
      posSymbolOos: stOos.posSymbolRatio >= 0.4, posDayTrain: stTr.posDayShare >= 0.5, posDayOos: stOos.posDayShare >= 0.5,
      lodoTrain: stTr.lodoMin > 0, lodoOos: stOos.lodoMin > 0, pAdj: pAdj < 0.05,
    };
    const failed = Object.entries(gates).filter(([, v]) => !v).map(([k]) => k);
    return {
      id: cand.ids.join('+'), atomIds: cand.ids,
      conditions: cand.ids.map((id) => PARAM_ATOM_BY_ID.get(id).desc),
      families: [...new Set(cand.ids.map((id) => PARAM_ATOM_BY_ID.get(id).family))],
      train: { ...stTr, h1Mean: tr1m, h2Mean: tr2m, meanExcess: stTr.mean - baseTrain, excessH1: tr1m - baseTrH1, excessH2: tr2m - baseTrH2 },
      oos: { ...stOos, h1Mean: oo1m, h2Mean: oo2m, meanExcess: stOos.mean - baseOos, excessH1: oo1m - baseOoH1, excessH2: oo2m - baseOoH2 },
      p, pAdj, pass: failed.length === 0, failed,
    };
  }
  const cands = [];
  // 중복 방지(순서 무관 집합)
  const seen = new Set();
  for (const c of [...pairCands.slice(0, MAX_CAND), ...tripleCands.slice(0, MAX_CAND)]) {
    const key = [...c.ids].sort().join('+'); if (seen.has(key)) continue; seen.add(key);
    cands.push(evaluate(c));
  }
  const passed = cands.filter((c) => c.pass).sort((a, b) => (b.oos.t - a.oos.t) || (b.oos.mean - a.oos.mean));
  const near = cands.filter((c) => !c.pass).sort((a, b) => (a.failed.length - b.failed.length) || (b.oos.t - a.oos.t));

  return {
    side, timeframe: tf, horizonBars, costBps,
    bars: N, universeSymbols: parts.length,
    splitAt: new Date(splitT).toISOString().slice(0, 10),
    baseline: { train: baseTrain, oos: baseOos, trainH1: baseTrH1, trainH2: baseTrH2, oosH1: baseOoH1, oosH2: baseOoH2 },
    atomCount: atoms.length, trials: { atoms: atoms.length, pairs: pairTrials, triples: tripleTrials, total: trials },
    settingBest: settingTable,
    settingVariants: Object.fromEntries(Object.entries(settingVariants).map(([k, v]) => [k, v.slice(0, 8)])),
    passedCount: passed.length, passed: passed.slice(0, 12),
    nearCount: near.length, near: near.slice(0, 6),
  };
}
function binaryHas(arr, v) { let lo = 0, hi = arr.length - 1; while (lo <= hi) { const m = (lo + hi) >> 1; if (arr[m] === v) return true; if (arr[m] < v) lo = m + 1; else hi = m - 1; } return false; }

/* ── 메인 ─────────────────────────────────────────────── */
async function main() {
  const t0 = Date.now();
  const args = process.argv.slice(2);
  const opt = (name) => { const a = args.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : null; };
  const atomsPath = opt('atoms');
  if (atomsPath) {
    const mod = await import(pathToFileURL(atomsPath).href);
    const list = mod.buildThresholdAtoms ? mod.buildThresholdAtoms() : mod.buildAtoms();
    setAtomCatalog(list);
    console.log(`[param] atom catalog loaded: ${path.basename(atomsPath)} atoms=${list.length}`);
  }
  const mergePaths = opt('merge');
  if (mergePaths) {
    const partsJson = mergePaths.split(',').map((f) => JSON.parse(readFileSync(f, 'utf8')));
    const order = LANES.map((c) => `${c.lane}:${c.tf}`);
    const results = partsJson.flatMap((p) => p.results);
    results.sort((a, b) => order.indexOf(`${a.lane}:${a.timeframe}`) - order.indexOf(`${b.lane}:${b.timeframe}`)
      || ['LONG', 'SHORT'].indexOf(a.side) - ['LONG', 'SHORT'].indexOf(b.side));
    const out = {
      ...partsJson[0],
      generatedAt: new Date().toISOString(),
      elapsedSec: Math.max(...partsJson.map((p) => p.elapsedSec ?? 0)),
      parallelRuns: partsJson.length,
      results,
    };
    const mergeOut = opt('out') ?? OUT_JSON;
    writeFileSync(mergeOut, JSON.stringify(out, null, 1));
    writeMarkdown(out, opt('md') ?? OUT_MD);
    console.log(`[param] merged ${partsJson.length} partial runs -> ${mergeOut}`);
    return;
  }
  const only = opt('only');
  const outPath = opt('out') ?? OUT_JSON;
  const mdPath = opt('md') ?? OUT_MD;
  const costs = loadCosts();
  mkdirSync(path.dirname(outPath), { recursive: true });
  const results = [];
  const laneList = only ? LANES.filter((c) => only.split(',').includes(`${c.lane}:${c.tf}`)) : LANES;
  for (const cfg of laneList) {
    const laneKey = `${cfg.lane}:${cfg.tf}`;
    const series = loadSeries(cfg.lane, cfg.tf);
    if (!series.length) { results.push({ lane: cfg.lane, timeframe: cfg.tf, note: 'DATA_UNAVAILABLE' }); continue; }
    const horizonBars = HORIZON[cfg.tf];
    const costBps = costs.costBps[laneKey];
    console.log(`[param] ${laneKey} symbols=${series.length} features...`);
    const parts = [];
    for (const s of series) {
      const feats = computeParamFeatures(s.rows);
      const lastI = s.rows.length - 1 - (horizonBars + 1);
      if (lastI >= START_BAR) parts.push({ symbol: s.symbol, rows: s.rows, feats, lastI });
    }
    // 분할 시각
    const times = [];
    for (const p of parts) for (let i = START_BAR; i <= p.lastI; i += 1) times.push(p.rows[i].time);
    times.sort((a, b) => a - b);
    const splitT = times[Math.floor(times.length * TRAIN_FRAC)];
    for (const side of cfg.sides) {
      const ts = Date.now();
      const res = analyze({ parts, side, tf: cfg.tf, costBps, horizonBars, splitT });
      results.push({ lane: cfg.lane, timeframe: cfg.tf, ...res });
      console.log(`[param] ${laneKey} ${side} atoms=${res.atomCount} trials=${res.trials.total} passed=${res.passedCount} (${((Date.now() - ts) / 1000).toFixed(1)}s)`);
    }
    parts.length = 0;
  }
  const out = {
    schemaVersion: 'indicator-param-study-v1',
    generatedAt: new Date().toISOString(),
    elapsedSec: Math.round((Date.now() - t0) / 1000),
    method: {
      data: '/opt/stock-app/data/ml/indicator-research',
      horizons: HORIZON, trainFraction: TRAIN_FRAC, trainSelectionOnly: true,
      costTable: { path: COST_PATH, sha256: costs.sha256, modelVersion: costs.modelVersion, approved: true, costBps: costs.costBps },
      atomCatalog: atomsPath ? path.basename(atomsPath) : 'period/setting sweep (default)',
      sweep: {
        volRsi: [5, 9, 14, 21, 30], rsi: [5, 9, 14, 21, 30], macd: ['8/17/9', '12/26/9', '19/39/9', '5/35/5'],
        stoch: ['5/3/3', '14/3/3', '21/5/5'], mfi: [7, 14, 21, 30], cmf: [10, 20, 50],
        obv: [5, 10, 20], force: [7, 13, 21], eom: [7, 14, 21], pvt: [10, 20], volRatio: [10, 20, 50],
        roc: [5, 10, 20, 60], cci: [14, 20, 40], willr: [7, 14, 21], trix: [12, 15, 20], adx: [7, 14, 21], atr: [7, 14, 21],
        bb: [10, 20, 30], keltner: ['20/1.5', '20/2', '10/1.5'], donchian: [10, 20, 55], supertrend: ['10/3', '7/2', '14/4'],
        vwapVwma: [10, 20, 50], updown: [10, 20], aroon: [14, 25, 50], vortex: [14, 21], fisher: [9, 14],
      },
      gates: {
        minTrainN: MIN_TRAIN_N, minOosN: MIN_OOS_N, trainT: 2.0, oosT: 1.2,
        excessVsBaseline: 'train/OOS 전·후반 모두 같은 기간·방향 기준선 초과',
        symbols: 'train≥6, OOS≥5, OOS 양수종목 비율≥0.4', posDayShare: 'train·OOS 각 ≥0.5', lodo: 'train·OOS 각 >0',
        multipleTesting: 'p(양측)×가족 시도 수(원자+쌍+삼중) < 0.05',
      },
      directions: '실행 가능 방향만: FUTURES LONG/SHORT, SPOT·US·KR LONG(롱 전용 시장)',
    },
    executionAuthority: 'NONE', profitabilityClaimAllowed: false,
    results,
  };
  writeFileSync(outPath, JSON.stringify(out, null, 1));
  if (!only) writeMarkdown(out, mdPath);
  console.log(`[param] done in ${out.elapsedSec}s -> ${outPath}`);
}

function writeMarkdown(out, mdPath = OUT_MD) {
  const L = [];
  const isThresh = /threshold/i.test(out.method.atomCatalog ?? '');
  L.push(isThresh ? '# 시장별 임계값(문턱값) 스윕 및 조합 탐색 (2026-12-26)' : '# 지표 기간·설정 스윕 및 설정 조합 탐색 (2026-12-26)');
  if (isThresh) L.push(`- 원자 카탈로그: \`${out.method.atomCatalog}\`(기간은 고정, 문턱값 다중 스윕). 레인·방향별로 시도 수·Bonferroni를 따로 계산한다.`);
  L.push('');
  L.push('## 방법');
  L.push('- 표준 고정값 1회전(이전 연구)과 달리, 지표 **기간·설정을 여러 값으로 바꿔** 단일 조건 민감도와 2~3중 조합을 다시 검증했다.');
  L.push('- 데이터: `/opt/stock-app/data/ml/indicator-research` 실캔들. 진입 i+1 시가, 고정지평(4H/60m=6봉, 1D=5봉) 청산, 승인 비용표 왕복 bp 차감.');
  L.push(`- 비용표 sha256 \`${out.method.costTable.sha256}\` 승인확인=true (FUTURES 12·SPOT 20·KR 33·US 6bp).`);
  L.push('- 실행 가능 방향만 평가(선물 LONG/SHORT, 현물·미국·국내 LONG). 선택은 train(전반 60%)만, OOS는 검증 전용.');
  L.push('- 설정 스윕: ' + Object.entries(out.method.sweep).map(([k, v]) => `${k}:${v.join('/')}`).join(' · '));
  L.push('- 게이트: train n≥120·OOS n≥60·train t≥2.0·OOS t≥1.2·전/후반 양수·기준선 초과·종목/일자 분산·LODO>0·Bonferroni pAdj<0.05.');
  L.push('');
  L.push('## 레인·방향별 요약');
  L.push('| 레인 | TF | 방향 | 설정 조합 시도 수 | 통과 | 기준선 train/OOS % |');
  L.push('|---|---|---|---|---|---|');
  for (const r of out.results) {
    if (r.note) { L.push(`| ${r.lane} | ${r.timeframe} | - | - | ${r.note} | - |`); continue; }
    L.push(`| ${r.lane} | ${r.timeframe} | ${r.side} | ${r.atomCount}+${r.trials.pairs}+${r.trials.triples}=${r.trials.total} | ${r.passedCount} | ${f3(r.baseline.train * 100)}/${f3(r.baseline.oos * 100)} |`);
  }
  L.push('');
  L.push('## 기간·설정 민감도 — 패밀리별 최고 설정 (train t 기준, OOS 함께 표기)');
  for (const r of out.results) {
    if (r.note) continue;
    L.push('');
    L.push(`### ${r.lane} ${r.timeframe} ${r.side}`);
    L.push('| 지표 패밀리 | 최고 설정 | 조건 | train n/net%/t | OOS n/net%/t |');
    L.push('|---|---|---|---|---|');
    const rows = Object.entries(r.settingBest).sort((a, b) => (b[1].train.t ?? -Infinity) - (a[1].train.t ?? -Infinity));
    for (const [fam, s] of rows.slice(0, 14)) {
      L.push(`| ${fam} | ${s.setting} | ${s.desc} | ${s.train.n}/${f3(s.train.mean * 100)}/${f3(s.train.t, 2)} | ${s.oos.n}/${f3(s.oos.mean * 100)}/${f3(s.oos.t, 2)} |`);
    }
  }
  L.push('');
  L.push('## 설정별 비교 — 거래량 RSI 기간 / MACD 설정');
  L.push('| 레인 | TF | 방향 | 거래량 RSI 기간별 train t (5/9/14/21/30 중 상위) | MACD 설정별 train t (8/17/9·12/26/9·19/39/9·5/35/5 중 상위) |');
  L.push('|---|---|---|---|---|');
  for (const r of out.results) {
    if (r.note) continue;
    const vr = (r.settingVariants?.volRsi ?? []).map((s) => `${s.setting}:${f3(s.train.t, 2)}${s.train.mean > 0 ? '' : '(음)'}`).join(', ') || '-';
    const mc = (r.settingVariants?.macd ?? []).map((s) => `${s.setting}:${f3(s.train.t, 2)}`).join(', ') || '-';
    L.push(`| ${r.lane} | ${r.timeframe} | ${r.side} | ${vr} | ${mc} |`);
  }
  L.push('');
  L.push('## 통과 설정 조합 (게이트 전부 통과)');
  if (!out.results.some((r) => (r.passed ?? []).length)) L.push('통과 조합 없음.');
  for (const r of out.results) {
    if (r.note || !r.passed?.length) continue;
    L.push('');
    L.push(`### ${r.lane} ${r.timeframe} ${r.side}`);
    L.push('| # | 조건 조합 | train n/net%/t | OOS n/net%/t | OOS excess H1/H2% | OOS 양수종목/일자 | LODO tr/oos% | pAdj |');
    L.push('|---|---|---|---|---|---|---|---|');
    r.passed.forEach((c, i) => {
      L.push(`| ${i + 1} | ${c.conditions.join(' + ')} | ${c.train.n}/${f3(c.train.mean * 100)}/${f3(c.train.t, 2)} | ${c.oos.n}/${f3(c.oos.mean * 100)}/${f3(c.oos.t, 2)} | ${f3(c.oos.excessH1 * 100)}/${f3(c.oos.excessH2 * 100)} | ${f3(c.oos.posSymbolRatio, 2)}/${f3(c.oos.posDayShare, 2)} | ${f3(c.train.lodoMin * 100)}/${f3(c.oos.lodoMin * 100)} | ${c.pAdj.toExponential(1)} |`);
    });
  }
  L.push('');
  L.push('## 게이트 미달 관찰 후보 (상위)');
  for (const r of out.results) {
    if (r.note || !r.near?.length) continue;
    L.push('');
    L.push(`### ${r.lane} ${r.timeframe} ${r.side}`);
    L.push('| 조건 조합 | train n/net%/t | OOS n/net%/t | 미달 게이트 | pAdj |');
    L.push('|---|---|---|---|---|');
    for (const c of r.near.slice(0, 3)) {
      L.push(`| ${c.conditions.join(' + ')} | ${c.train.n}/${f3(c.train.mean * 100)}/${f3(c.train.t, 2)} | ${c.oos.n}/${f3(c.oos.mean * 100)}/${f3(c.oos.t, 2)} | ${c.failed.join(',')} | ${c.pAdj.toExponential(1)} |`);
    }
  }
  L.push('');
  L.push('## 한계');
  L.push('- 표준 정의 재구현 근사치, 캐시 유니버스 생존편향 가능, 비용은 기본 가정.');
  L.push('- 설정 수를 늘린 만큼 다중검정(Bonferroni)이 강해져 신규 통과는 보수적이다. "관찰"은 채택 금지.');
  L.push('- 자동 채택 없음(executionAuthority=NONE).');
  L.push('');
  writeFileSync(mdPath, L.join('\n'));
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) {
  main().catch((err) => { console.error('[param] FAILED', err); process.exit(1); });
}
