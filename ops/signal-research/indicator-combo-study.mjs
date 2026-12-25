#!/usr/bin/env node
/**
 * 4시장 지표 조합 탐색 연구 (2026-12-26)
 *
 * 목표: 거래량 지표(거래량 RSI·OBV·MFI·CMF·Force·EOM·차이킨·VWMA·PVT·Klinger)와
 *       트레이딩뷰 계열 지표(슈퍼트렌드·일목균형표·스퀴즈 모멘텀·웨이브트렌드·QQE·헐MA·PSAR·
 *       보텍스·Ultimate·피셔·TRIX·KST·아룬·ADX·스토캐스틱·볼린저·켈트너·돈치안·CCI·%R 등)를
 *       수십 종 계산해 2~3개 조건 조합을 찾는다.
 *
 * 원칙(기존 연구 관례 준수):
 *  - 실캔들만 사용(/opt/stock-app/data/ml/indicator-research). 미래 참조 금지: i번째 완료봉까지 계산 → i+1 시가 진입.
 *  - 비용은 승인된 비용표(costs.json, sha256 확인) 왕복 bp 차감. approval 로그에 sha가 없으면 중단.
 *  - 조합 "선택"은 전반 60%(train) 구간에서만 한다. 후반 40%(OOS)는 검증 전용(선택에 미사용).
 *  - 시장·시간봉·방향별로 가족 분리. Long/Short 따로.
 *  - 다중검정 보정: 가족(레인:시간봉:방향)별 시도 수 × 양측 p (보수적 Bonferroni 상한) 기록.
 *  - 기준선(같은 기간·방향·보유·비용으로 모든 봉 진입) 대비 초과수익(excess)을 함께 요구한다(강세장 착시 방지).
 *  - 자동 채택·주문 권한 없음(executionAuthority NONE). 연구 기록 전용.
 *
 * 실행: node ops/signal-research/indicator-combo-study.mjs
 * 출력: data/indicator-combo-study/result.json, docs/reports/indicator-combo-study-2026-12-26.md
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = '/root/seungjae20260713';
const CANDLE_DIR = '/opt/stock-app/data/ml/indicator-research/candles';
const STOCKS_DIR = '/opt/stock-app/data/ml/indicator-research/candles-stocks';
const COST_PATH = path.join(ROOT, 'market-prediction-lab/docs/research-loop/costs.json');
const APPROVAL_PATH = path.join(ROOT, 'market-prediction-lab/docs/research-loop/cost-table-approvals.jsonl');
const OUT_DIR = path.join(ROOT, 'data/indicator-combo-study');
const OUT_JSON = path.join(OUT_DIR, 'result.json');
const OUT_MD = path.join(ROOT, 'docs/reports/indicator-combo-study-2026-12-26.md');

const START_BAR = 210; // SMA200·장기 지표 안정화 여유
const TRAIN_FRAC = 0.6;
const HORIZON = { '4H': 6, '60m': 6, '1D': 5 }; // 보유 봉 수(기존 연구 관례: 4H=24h, 60m=6h, 1D=5일)
const LANES = [
  { lane: 'FUTURES', tf: '4H', costKey: 'crypto-futures-1h' },
  { lane: 'FUTURES', tf: '60m', costKey: 'crypto-futures-1h' },
  { lane: 'SPOT', tf: '4H', costKey: 'spot-upbit-4h' },
  { lane: 'SPOT', tf: '60m', costKey: 'spot-upbit-4h' },
  { lane: 'US', tf: '1D', costKey: 'us-stock-1d' },
  { lane: 'US', tf: '60m', costKey: 'us-stock-1h' },
  { lane: 'KR', tf: '1D', costKey: 'kr-stock-1d' },
  { lane: 'KR', tf: '60m', costKey: 'kr-stock-1h' },
];

const MIN_TRAIN_N = 120;
const MIN_OOS_N = 60;
const PAIR_POOL = 55;
const TOP_PAIRS_FOR_TRIPLES = 120;
const MAX_ATOM_POOL = 55;
const MAX_CANDIDATES_PER_SIDE = 400;

/* ── 유틸 ─────────────────────────────────────────────── */
const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : NaN);
const finite = Number.isFinite;

function normalCdf(z) {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989422804014327 * Math.exp(-z * z / 2);
  const p = d * t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return z >= 0 ? 1 - p : p;
}
const pTwoSided = (t) => (finite(t) ? 2 * (1 - normalCdf(Math.abs(t))) : 1);
const fmt = (v, d = 3) => (finite(v) ? Number(v).toFixed(d) : '-');
function minOf(arr) { let m = Infinity; for (let i = 0; i < arr.length; i += 1) if (arr[i] > 0 && arr[i] < m) m = arr[i]; return m; }
function maxOf(arr) { let m = -Infinity; for (let i = 0; i < arr.length; i += 1) if (arr[i] > m) m = arr[i]; return m; }
const isoDay = (t) => (finite(t) && t > 0 ? new Date(t).toISOString().slice(0, 10) : '-');

/* ── 지표 기본 함수 ───────────────────────────────────── */
function sma(a, n) {
  const out = new Float64Array(a.length).fill(NaN); let s = 0;
  for (let i = 0; i < a.length; i += 1) { s += a[i]; if (i >= n) s -= a[i - n]; if (i >= n - 1) out[i] = s / n; }
  return out;
}
function ema(a, n) {
  const out = new Float64Array(a.length).fill(NaN); const k = 2 / (n + 1); let prev = NaN;
  for (let i = 0; i < a.length; i += 1) {
    const v = a[i];
    if (!finite(v)) { out[i] = prev; continue; }
    if (!finite(prev)) {
      if (i >= n - 1) { let s = 0, ok = true; for (let j = i - n + 1; j <= i; j += 1) { if (!finite(a[j])) { ok = false; break; } s += a[j]; } if (ok) { prev = s / n; out[i] = prev; } }
    } else { prev = v * k + prev * (1 - k); out[i] = prev; }
  }
  return out;
}
function rma(a, n) {
  const out = new Float64Array(a.length).fill(NaN); let prev = NaN;
  for (let i = 0; i < a.length; i += 1) {
    const v = a[i];
    if (!finite(v)) continue;
    if (!finite(prev)) {
      if (i >= n - 1) { let s = 0, ok = true; for (let j = i - n + 1; j <= i; j += 1) { if (!finite(a[j])) { ok = false; break; } s += a[j]; } if (ok) { prev = s / n; out[i] = prev; } }
    } else { prev = (prev * (n - 1) + v) / n; out[i] = prev; }
  }
  return out;
}
function rsiSeries(a, n) {
  const out = new Float64Array(a.length).fill(NaN);
  if (a.length <= n) return out;
  let g = 0, l = 0;
  for (let i = 1; i <= n; i += 1) { const d = a[i] - a[i - 1]; if (d > 0) g += d; else l -= d; }
  let ag = g / n, al = l / n;
  out[n] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  for (let i = n + 1; i < a.length; i += 1) {
    const d = a[i] - a[i - 1];
    ag = (ag * (n - 1) + Math.max(d, 0)) / n;
    al = (al * (n - 1) + Math.max(-d, 0)) / n;
    out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al);
  }
  return out;
}
function rollingMax(a, n, offset = 0) { // offset=1 → 직전 봉까지(현재 봉 제외)
  const out = new Float64Array(a.length).fill(NaN);
  for (let i = 0; i < a.length; i += 1) {
    const end = i - offset; const start = end - n + 1;
    if (start < 0) continue;
    let m = -Infinity, ok = true;
    for (let j = start; j <= end; j += 1) { if (!finite(a[j])) { ok = false; break; } if (a[j] > m) m = a[j]; }
    if (ok) out[i] = m;
  }
  return out;
}
function rollingMin(a, n, offset = 0) {
  const out = new Float64Array(a.length).fill(NaN);
  for (let i = 0; i < a.length; i += 1) {
    const end = i - offset; const start = end - n + 1;
    if (start < 0) continue;
    let m = Infinity, ok = true;
    for (let j = start; j <= end; j += 1) { if (!finite(a[j])) { ok = false; break; } if (a[j] < m) m = a[j]; }
    if (ok) out[i] = m;
  }
  return out;
}
function rollingStd(a, n) {
  const out = new Float64Array(a.length).fill(NaN);
  for (let i = 0; i < a.length; i += 1) {
    if (i < n - 1) continue;
    let s = 0, ok = true;
    for (let j = i - n + 1; j <= i; j += 1) { if (!finite(a[j])) { ok = false; break; } s += a[j]; }
    if (!ok) continue;
    const m = s / n; let ss = 0;
    for (let j = i - n + 1; j <= i; j += 1) ss += (a[j] - m) ** 2;
    out[i] = Math.sqrt(ss / (n - 1));
  }
  return out;
}
function linReg(y, n) {
  const slope = new Float64Array(y.length).fill(NaN);
  const r2 = new Float64Array(y.length).fill(NaN);
  const endVal = new Float64Array(y.length).fill(NaN);
  for (let i = n - 1; i < y.length; i += 1) {
    let ok = true; for (let j = i - n + 1; j <= i; j += 1) if (!finite(y[j])) { ok = false; break; }
    if (!ok) continue;
    let sx = 0, sy = 0, sxx = 0, sxy = 0;
    for (let k = 0; k < n; k += 1) { const v = y[i - n + 1 + k]; sx += k; sy += v; sxx += k * k; sxy += k * v; }
    const den = n * sxx - sx * sx; if (!(den !== 0)) continue;
    const b = (n * sxy - sx * sy) / den; const a0 = (sy - b * sx) / n;
    slope[i] = b; endVal[i] = a0 + b * (n - 1);
    const my = sy / n; let ssTot = 0, ssRes = 0;
    for (let k = 0; k < n; k += 1) { const v = y[i - n + 1 + k]; const pred = a0 + b * k; ssTot += (v - my) ** 2; ssRes += (v - pred) ** 2; }
    r2[i] = ssTot > 0 ? 1 - ssRes / ssTot : NaN;
  }
  return { slope, r2, endVal };
}
function percentileRank(a, window) {
  const out = new Float64Array(a.length).fill(NaN);
  for (let i = 0; i < a.length; i += 1) {
    if (!finite(a[i])) continue;
    const from = Math.max(0, i - window + 1); let c = 0, tot = 0;
    for (let j = from; j <= i; j += 1) { if (!finite(a[j])) continue; tot += 1; if (a[j] <= a[i]) c += 1; }
    if (tot >= 20) out[i] = c / tot;
  }
  return out;
}

/* ── 지표 세트 (수십 종) ──────────────────────────────── */
export function computeFeatures(rows) {
  const n = rows.length;
  const open = rows.map((r) => r.open), high = rows.map((r) => r.high), low = rows.map((r) => r.low);
  const close = rows.map((r) => r.close), volume = rows.map((r) => (finite(r.volume) ? r.volume : 0));
  const hlc3 = Array.from({ length: n }, (_, i) => (high[i] + low[i] + close[i]) / 3);
  const hl2 = Array.from({ length: n }, (_, i) => (high[i] + low[i]) / 2);
  const prevClose = close.map((_, i) => (i > 0 ? close[i - 1] : NaN));

  const ema9 = ema(close, 9), ema12 = ema(close, 12), ema20 = ema(close, 20), ema21 = ema(close, 21), ema26 = ema(close, 26), ema50 = ema(close, 50), ema200 = ema(close, 200);
  const sma20 = sma(close, 20), sma50 = sma(close, 50), sma200 = sma(close, 200);
  const macd = close.map((_, i) => ema12[i] - ema26[i]);
  const macdSignal = ema(macd, 9);
  const macdHist = macd.map((v, i) => v - macdSignal[i]);

  const rsi14 = rsiSeries(close, 14), rsi7 = rsiSeries(close, 7), rsi2 = rsiSeries(close, 2);
  const tr = close.map((_, i) => (i === 0 ? high[i] - low[i] : Math.max(high[i] - low[i], Math.abs(high[i] - close[i - 1]), Math.abs(low[i] - close[i - 1]))));
  const atr14 = rma(tr, 14);
  const atrPct = atr14.map((v, i) => (close[i] > 0 ? v / close[i] : NaN));
  const atrPctRank100 = percentileRank(atrPct, 100);

  // ADX/DI
  const plusDM = close.map((_, i) => (i === 0 ? 0 : Math.max(high[i] - high[i - 1], 0) > Math.max(low[i - 1] - low[i], 0) ? Math.max(high[i] - high[i - 1], 0) : 0));
  const minusDM = close.map((_, i) => (i === 0 ? 0 : Math.max(low[i - 1] - low[i], 0) > Math.max(high[i] - high[i - 1], 0) ? Math.max(low[i - 1] - low[i], 0) : 0));
  const trS = rma(tr, 14), pdiS = rma(plusDM, 14), mdiS = rma(minusDM, 14);
  const plusDi = new Float64Array(n).fill(NaN), minusDi = new Float64Array(n).fill(NaN), dx = new Float64Array(n).fill(NaN);
  for (let i = 0; i < n; i += 1) {
    if (!(trS[i] > 0)) continue;
    plusDi[i] = 100 * pdiS[i] / trS[i]; minusDi[i] = 100 * mdiS[i] / trS[i];
    const sum = plusDi[i] + minusDi[i]; dx[i] = sum > 0 ? 100 * Math.abs(plusDi[i] - minusDi[i]) / sum : NaN;
  }
  const adx = rma(dx, 14);

  // Stochastic
  const hh14 = rollingMax(high, 14), ll14 = rollingMin(low, 14);
  const stochKraw = close.map((_, i) => (finite(hh14[i]) && hh14[i] > ll14[i] ? (100 * (close[i] - ll14[i])) / (hh14[i] - ll14[i]) : NaN));
  const stochK = sma(stochKraw, 3), stochD = sma(stochK, 3);
  const rsiMin14 = rollingMin(rsi14, 14), rsiMax14 = rollingMax(rsi14, 14);
  const stochRsi = rsi14.map((v, i) => (finite(v) && finite(rsiMin14[i]) && rsiMax14[i] > rsiMin14[i] ? (v - rsiMin14[i]) / (rsiMax14[i] - rsiMin14[i]) : NaN));

  // Bollinger / Keltner / Donchian / Squeeze
  const bbPctB = new Float64Array(n).fill(NaN), bbWidthPct = new Float64Array(n).fill(NaN), bbUpper = new Float64Array(n).fill(NaN), bbLower = new Float64Array(n).fill(NaN);
  for (let i = 19; i < n; i += 1) {
    let s = 0; for (let j = i - 19; j <= i; j += 1) s += close[j];
    const m = s / 20; let ss = 0; for (let j = i - 19; j <= i; j += 1) ss += (close[j] - m) ** 2;
    const sd = Math.sqrt(ss / 19); if (!(sd > 0)) continue;
    bbUpper[i] = m + 2 * sd; bbLower[i] = m - 2 * sd;
    bbPctB[i] = (close[i] - bbLower[i]) / (bbUpper[i] - bbLower[i]);
    bbWidthPct[i] = m > 0 ? (bbUpper[i] - bbLower[i]) / m : NaN;
  }
  const kcUpper = new Float64Array(n).fill(NaN), kcLower = new Float64Array(n).fill(NaN);
  for (let i = 0; i < n; i += 1) if (finite(sma20[i]) && finite(atr14[i])) { kcUpper[i] = sma20[i] + 2 * atr14[i]; kcLower[i] = sma20[i] - 2 * atr14[i]; }
  const bbWidthRank100 = percentileRank(bbWidthPct, 100);
  const squeezeOn = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) if (finite(bbUpper[i]) && finite(kcUpper[i]) && bbUpper[i] < kcUpper[i] && bbLower[i] > kcLower[i]) squeezeOn[i] = 1;
  const donchianHi20 = rollingMax(high, 20, 1), donchianLo20 = rollingMin(low, 20, 1); // 직전 20봉(현재봉 제외)
  const donchianPos = close.map((_, i) => (finite(donchianHi20[i]) && donchianHi20[i] > donchianLo20[i] ? (close[i] - donchianLo20[i]) / (donchianHi20[i] - donchianLo20[i]) : NaN));
  const hi20inc = rollingMax(high, 20, 0), lo20inc = rollingMin(low, 20, 0);
  const squeezeBase = close.map((_, i) => {
    const hi = hi20inc[i], lo = lo20inc[i];
    return finite(hi) && finite(lo) && finite(sma20[i]) ? close[i] - (hi + lo + sma20[i]) / 3 : NaN;
  });
  const sqLin = linReg(squeezeBase, 20);
  const squeezeMom = sqLin.endVal;

  // CCI / Williams %R / ROC / TRIX / AO / Ultimate / Fisher / KST / DPO
  const tp = hlc3;
  const tpSma20 = sma(tp, 20);
  const cci = new Float64Array(n).fill(NaN);
  for (let i = 19; i < n; i += 1) {
    let md = 0, ok = true;
    for (let j = i - 19; j <= i; j += 1) { if (!finite(tpSma20[i])) { ok = false; break; } md += Math.abs(tp[j] - tpSma20[i]); }
    if (!ok) continue; md /= 20;
    if (md > 0) cci[i] = (tp[i] - tpSma20[i]) / (0.015 * md);
  }
  const ll14low = rollingMin(low, 14);
  const willr14 = hh14.map((h, i) => (finite(h) && finite(ll14low[i]) && h > ll14low[i] ? (-100 * (h - close[i])) / (h - ll14low[i]) : NaN));
  const roc5 = close.map((v, i) => (i >= 5 && close[i - 5] > 0 ? (v / close[i - 5] - 1) * 100 : NaN));
  const roc10 = close.map((v, i) => (i >= 10 && close[i - 10] > 0 ? (v / close[i - 10] - 1) * 100 : NaN));
  const roc20 = close.map((v, i) => (i >= 20 && close[i - 20] > 0 ? (v / close[i - 20] - 1) * 100 : NaN));
  const e12c = ema(close, 12), e26c = ema(close, 26), macdL = close.map((_, i) => e12c[i] - e26c[i]), macdSig = ema(macdL, 9);
  const macdHist2 = macdL.map((v, i) => v - macdSig[i]);
  const trixBase = ema(ema(ema(close, 15), 15), 15);
  const trix = trixBase.map((v, i) => (i > 0 && trixBase[i - 1] > 0 ? (v / trixBase[i - 1] - 1) * 100 : NaN));
  const trixSignal = sma(trix, 9);
  const aoSma5 = sma(hl2, 5), aoSma34 = sma(hl2, 34), aoArr = hl2.map((_, i) => (finite(aoSma5[i]) && finite(aoSma34[i]) ? aoSma5[i] - aoSma34[i] : NaN));
  // Ultimate Oscillator
  const bp = close.map((_, i) => (i === 0 ? 0 : close[i] - Math.min(low[i], close[i - 1])));
  const ult = new Float64Array(n).fill(NaN);
  for (let i = 28; i < n; i += 1) {
    let s7 = 0, t7 = 0, s14 = 0, t14 = 0, s28 = 0, t28 = 0, ok = true;
    for (let k = 0; k < 28; k += 1) {
      const j = i - k; if (j < 1 || !finite(tr[j]) || !finite(bp[j])) { ok = false; break; }
      s28 += bp[j]; t28 += tr[j];
      if (k < 14) { s14 += bp[j]; t14 += tr[j]; }
      if (k < 7) { s7 += bp[j]; t7 += tr[j]; }
    }
    if (!ok || t7 <= 0 || t14 <= 0 || t28 <= 0) continue;
    ult[i] = 100 * (4 * (s7 / t7) + 2 * (s14 / t14) + (s28 / t28)) / 7;
  }
  // Fisher Transform(10)
  const fisher = new Float64Array(n).fill(NaN); let fVal = 0;
  for (let i = 10; i < n; i += 1) {
    let hi = -Infinity, lo = Infinity; for (let j = i - 9; j <= i; j += 1) { if (high[j] > hi) hi = high[j]; if (low[j] < lo) lo = low[j]; }
    if (!(hi > lo)) continue;
    const x = 0.33 * 2 * ((hl2[i] - lo) / (hi - lo) - 0.5) + 0.67 * fVal;
    const c = Math.max(-0.999, Math.min(0.999, x));
    fVal = c; fisher[i] = 0.5 * Math.log((1 + c) / (1 - c));
  }
  // KST
  const rocArr = [10, 15, 20, 30].map((p) => close.map((v, i) => (i >= p && close[i - p] > 0 ? (v / close[i - p] - 1) * 100 : NaN)));
  const kst = new Float64Array(n).fill(NaN);
  const r1 = sma(rocArr[0], 10), r2 = sma(rocArr[1], 10), r3 = sma(rocArr[2], 15), r4 = sma(rocArr[3], 20);
  for (let i = 0; i < n; i += 1) if (finite(r1[i]) && finite(r2[i]) && finite(r3[i]) && finite(r4[i])) kst[i] = r1[i] + 2 * r2[i] + 3 * r3[i] + 4 * r4[i];
  const kstSig = sma(kst, 9);
  // DPO: close - SMA(20) shifted back 10 (lookback only)
  const dpoArr = new Float64Array(n).fill(NaN);
  for (let i = 20; i < n; i += 1) { const past = sma20[i - 10]; if (finite(past)) dpoArr[i] = close[i] - past; }

  // SuperTrend(10,3)
  const stDir = new Int8Array(n); let stUp = NaN, stDn = NaN, stTrendVal = 1;
  for (let i = 0; i < n; i += 1) {
    if (!finite(atr14[i]) || i === 0) { stDir[i] = stTrendVal; continue; }
    const up = hl2[i] - 3 * atr14[i], dn = hl2[i] + 3 * atr14[i];
    stUp = !finite(stUp) ? up : Math.max(up, finite(stUp) && close[i - 1] > stUp ? stUp : up);
    stDn = !finite(stDn) ? dn : Math.min(dn, finite(stDn) && close[i - 1] < stDn ? stDn : dn);
    if (close[i] > stDn) stTrendVal = 1; else if (close[i] < stUp) stTrendVal = -1;
    stDir[i] = stTrendVal;
  }
  // PSAR(0.02, 0.2)
  const psarDir = new Int8Array(n);
  {
    let bull = true, af = 0.02, ep = high[0], sar = low[0];
    for (let i = 1; i < n; i += 1) {
      sar = sar + af * (ep - sar);
      if (bull) {
        if (low[i] < sar) { bull = false; sar = ep; ep = low[i]; af = 0.02; } else if (high[i] > ep) { ep = high[i]; af = Math.min(0.2, af + 0.02); }
      } else {
        if (high[i] > sar) { bull = true; sar = ep; ep = high[i]; af = 0.02; } else if (low[i] < ep) { ep = low[i]; af = Math.min(0.2, af + 0.02); }
      }
      psarDir[i] = bull ? 1 : -1;
    }
  }
  // Aroon(25)
  const aroonUp = new Float64Array(n).fill(NaN), aroonDown = new Float64Array(n).fill(NaN);
  for (let i = 25; i < n; i += 1) {
    let hiIdx = i, loIdx = i;
    for (let j = i - 25; j <= i; j += 1) { if (high[j] >= high[hiIdx]) hiIdx = j; if (low[j] <= low[loIdx]) loIdx = j; }
    aroonUp[i] = (25 - (i - hiIdx)) / 25 * 100; aroonDown[i] = (25 - (i - loIdx)) / 25 * 100;
  }
  // Ichimoku (no lookahead: 현재 봉에서 보이는 구름은 26봉 전 계산값)
  const tenkan = new Float64Array(n).fill(NaN), kijun = new Float64Array(n).fill(NaN), spanA = new Float64Array(n).fill(NaN), spanB = new Float64Array(n).fill(NaN);
  const h9 = rollingMax(high, 9), l9 = rollingMin(low, 9), h26 = rollingMax(high, 26), l26 = rollingMin(low, 26), h52 = rollingMax(high, 52), l52 = rollingMin(low, 52);
  for (let i = 8; i < n; i += 1) { if (finite(h9[i])) tenkan[i] = (h9[i] + l9[i]) / 2; }
  {
    for (let i = 0; i < n; i += 1) {
      if (i >= 25) kijun[i] = (h26[i] + l26[i]) / 2;
      const p = i - 26;
      if (p >= 25) { spanA[i] = ((h9[p] + l9[p]) / 2 + (h26[p] + l26[p]) / 2) / 2; spanB[i] = (h52[p] + l52[p]) / 2; }
    }
  }
  // Hull MA(20) / WaveTrend / QQE
  const wma = (a, n) => { const out = new Float64Array(a.length).fill(NaN); for (let i = n - 1; i < a.length; i += 1) { let s = 0, w = 0, ok = true; for (let k = 0; k < n; k += 1) { const v = a[i - k]; if (!finite(v)) { ok = false; break; } s += v * (n - k); w += (n - k); } if (ok) out[i] = s / w; } return out; };
  const wmaHalf = wma(close, 10);
  const hmaRaw = close.map((_, i) => (finite(wmaHalf[i]) ? 2 * wmaHalf[i] - (i >= 19 ? (() => { let s = 0, w = 0; for (let k = 0; k < 20; k += 1) { s += close[i - k] * (20 - k); w += (20 - k); } return s / w; })() : NaN) : NaN));
  const hma20 = wma(hmaRaw, 4);
  // WaveTrend (LazyBear Cipher B 근사)
  const esa = ema(hlc3, 10);
  const dev = hlc3.map((v, i) => Math.abs(v - esa[i]));
  const dEma = ema(dev, 10);
  const ciArr = hlc3.map((v, i) => (finite(dEma[i]) && dEma[i] > 0 ? (v - esa[i]) / (0.015 * dEma[i]) : NaN));
  const wt1 = ema(ciArr, 21), wt2 = sma(wt1, 4);
  // QQE 근사: RSI 스무딩 + ATR 기반 트레일
  const rsiSm = ema(rsi14, 5);
  const qqeDelta = rsiSm.map((v, i) => (i > 0 && finite(v) && finite(rsiSm[i - 1]) ? Math.abs(v - rsiSm[i - 1]) : NaN));
  const qqeAtr = rma(qqeDelta, 14);
  const qqeLong = new Uint8Array(n), qqeShort = new Uint8Array(n);
  {
    let tl = NaN, ts = NaN;
    for (let i = 0; i < n; i += 1) {
      if (!finite(rsiSm[i]) || !finite(qqeAtr[i])) continue;
      const off = 4.236 * qqeAtr[i];
      if (!finite(tl) || rsiSm[i] > tl || rsiSm[i - 1] > tl) tl = rsiSm[i] - off;
      if (!finite(ts) || rsiSm[i] < ts || rsiSm[i - 1] < ts) ts = rsiSm[i] + off;
      if (rsiSm[i] > tl) qqeLong[i] = 1;
      if (rsiSm[i] < ts) qqeShort[i] = 1;
    }
  }
  // Vortex(14)
  const vortexPlus = new Float64Array(n).fill(NaN), vortexMinus = new Float64Array(n).fill(NaN);
  for (let i = 14; i < n; i += 1) {
    let vp = 0, vm = 0, trSum = 0, ok = true;
    for (let j = i - 13; j <= i; j += 1) {
      if (!finite(close[j - 1])) { ok = false; break; }
      vp += Math.abs(high[j] - low[j - 1]); vm += Math.abs(low[j] - high[j - 1]); trSum += tr[j];
    }
    if (ok && trSum > 0) { vortexPlus[i] = vp / trSum; vortexMinus[i] = vm / trSum; }
  }
  // Efficiency ratio(20) + regression(20)
  const effRatio20 = new Float64Array(n).fill(NaN);
  for (let i = 20; i < n; i += 1) {
    let path = 0; let ok = true;
    for (let j = i - 19; j <= i; j += 1) { const d = close[j] - close[j - 1]; if (!finite(d)) { ok = false; break; } path += Math.abs(d); }
    if (ok && path > 0 && finite(close[i - 20])) effRatio20[i] = Math.abs(close[i] - close[i - 20]) / path;
  }
  const reg = linReg(close, 20);
  const regSlopePct = reg.slope.map((v, i) => (finite(v) && close[i] > 0 ? (v / close[i]) * 100 : NaN));

  // Volume 지표
  const volumeRatio = new Float64Array(n).fill(NaN), volumeZ20 = new Float64Array(n).fill(NaN);
  const volMean20prev = new Float64Array(n).fill(NaN), volStd20prev = new Float64Array(n).fill(NaN);
  for (let i = 20; i < n; i += 1) {
    let s = 0; for (let j = i - 20; j < i; j += 1) s += volume[j];
    const m = s / 20; volMean20prev[i] = m;
    let ss = 0; for (let j = i - 20; j < i; j += 1) ss += (volume[j] - m) ** 2;
    const sd = Math.sqrt(ss / 19); volStd20prev[i] = sd;
    volumeRatio[i] = m > 0 ? volume[i] / m : NaN;
    volumeZ20[i] = sd > 0 ? (volume[i] - m) / sd : NaN;
  }
  const volumeRsi14 = rsiSeries(volume, 14);
  const volumeRoc5 = volume.map((v, i) => (i >= 5 && volume[i - 5] > 0 ? (v / volume[i - 5] - 1) * 100 : NaN));
  const obv = new Float64Array(n); const adLine = new Float64Array(n); const pvt = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    const up = i === 0 ? 1 : close[i] > close[i - 1] ? 1 : close[i] < close[i - 1] ? -1 : 0;
    obv[i] = (i ? obv[i - 1] : 0) + up * volume[i];
    const hlRange = high[i] - low[i];
    const mfm = hlRange > 0 ? ((close[i] - low[i]) - (high[i] - close[i])) / hlRange : 0;
    const mfv = mfm * volume[i];
    adLine[i] = (i ? adLine[i - 1] : 0) + mfv;
    pvt[i] = (i ? pvt[i - 1] : 0) + (close[i - 1] > 0 ? ((close[i] - close[i - 1]) / close[i - 1]) * volume[i] : 0);
  }
  const obvSlope10 = new Float64Array(n).fill(NaN), obvMax10 = new Float64Array(n).fill(NaN), pvtSlope10 = new Float64Array(n).fill(NaN);
  for (let i = 10; i < n; i += 1) {
    const base = volMean20prev[i] > 0 ? volMean20prev[i] : 1;
    obvSlope10[i] = (obv[i] - obv[i - 10]) / (base * 10);
    pvtSlope10[i] = pvt[i] - pvt[i - 10];
  }
  const obvMaxPrev10 = rollingMax(obv, 10, 1);
  // CMF(20)
  const cmf20 = new Float64Array(n).fill(NaN);
  for (let i = 19; i < n; i += 1) {
    let mfvSum = 0, vSum = 0;
    for (let j = i - 19; j <= i; j += 1) {
      const hlRange = high[j] - low[j];
      const mfm = hlRange > 0 ? ((close[j] - low[j]) - (high[j] - close[j])) / hlRange : 0;
      mfvSum += mfm * volume[j]; vSum += volume[j];
    }
    if (vSum > 0) cmf20[i] = mfvSum / vSum;
  }
  // MFI(14)
  const mfi14 = new Float64Array(n).fill(NaN);
  for (let i = 14; i < n; i += 1) {
    let pos = 0, neg = 0, ok = true;
    for (let j = i - 13; j <= i; j += 1) {
      if (!finite(hlc3[j - 1])) { ok = false; break; }
      if (hlc3[j] > hlc3[j - 1]) pos += hlc3[j] * volume[j]; else neg += hlc3[j] * volume[j];
    }
    if (ok && pos + neg > 0) mfi14[i] = pos + neg > 0 ? 100 * pos / (pos + neg) : NaN;
  }
  // Chaikin oscillator, Force Index, EOM, VWMA, Up/Down volume ratio, price-volume corr, Klinger 근사
  const emaAd3 = ema(Array.from(adLine), 3), emaAd10 = ema(Array.from(adLine), 10);
  const chaikinOsc = new Float64Array(n).fill(NaN);
  for (let i = 0; i < n; i += 1) { const base = volMean20prev[i] > 0 ? volMean20prev[i] * 20 : NaN; if (finite(emaAd3[i]) && finite(emaAd10[i]) && finite(base) && base > 0) chaikinOsc[i] = (emaAd3[i] - emaAd10[i]) / base; }
  const fiRaw = close.map((_, i) => (i > 0 && close[i - 1] > 0 && finite(volMean20prev[i]) && volMean20prev[i] > 0 ? ((close[i] - close[i - 1]) / close[i - 1]) * (volume[i] / volMean20prev[i]) * 100 : NaN));
  const forceIndex13 = ema(fiRaw, 13);
  const eom14 = new Float64Array(n).fill(NaN);
  {
    const eomRaw = close.map((_, i) => {
      if (i === 0 || !(close[i] > 0) || !(volume[i] > 0) || !finite(hl2[i - 1]) || !finite(volMean20prev[i]) || !(volMean20prev[i] > 0)) return NaN;
      return ((hl2[i] - hl2[i - 1]) / close[i]) / (volume[i] / volMean20prev[i]) * 100;
    });
    for (let i = 13; i < n; i += 1) { let s = 0, ok = true; for (let j = i - 13; j <= i; j += 1) { if (!finite(eomRaw[j])) { ok = false; break; } s += eomRaw[j]; } if (ok) eom14[i] = s / 14; }
  }
  const vwma20 = new Float64Array(n).fill(NaN), vwap20 = new Float64Array(n).fill(NaN);
  for (let i = 19; i < n; i += 1) {
    let pv = 0, vv = 0, tv = 0;
    for (let j = i - 19; j <= i; j += 1) { pv += close[j] * volume[j]; vv += volume[j]; tv += ((high[j] + low[j] + close[j]) / 3) * volume[j]; }
    if (vv > 0) { vwma20[i] = pv / vv; vwap20[i] = tv / vv; }
  }
  const vwmaDevPct = close.map((v, i) => (finite(vwma20[i]) && vwma20[i] > 0 ? (v / vwma20[i] - 1) * 100 : NaN));
  const vwapDevPct = close.map((v, i) => (finite(vwap20[i]) && vwap20[i] > 0 ? (v / vwap20[i] - 1) * 100 : NaN));
  const updownVol10 = new Float64Array(n).fill(NaN);
  for (let i = 10; i < n; i += 1) {
    let up = 0, dn = 0;
    for (let j = i - 9; j <= i; j += 1) { if (close[j] >= close[j - 1]) up += volume[j]; else dn += volume[j]; }
    if (up + dn > 0) updownVol10[i] = dn > 0 ? up / dn : 5;
  }
  const priceVolCorr20 = new Float64Array(n).fill(NaN);
  for (let i = 20; i < n; i += 1) {
    const rets = [], vols = [];
    for (let j = i - 19; j <= i; j += 1) { if (!(close[j - 1] > 0)) continue; rets.push(close[j] / close[j - 1] - 1); vols.push(volume[j]); }
    if (rets.length < 15) continue;
    const mr = mean(rets), mv = mean(vols);
    let cov = 0, vr = 0, vv = 0;
    for (let k = 0; k < rets.length; k += 1) { cov += (rets[k] - mr) * (vols[k] - mv); vr += (rets[k] - mr) ** 2; vv += (vols[k] - mv) ** 2; }
    if (vr > 0 && vv > 0) priceVolCorr20[i] = cov / Math.sqrt(vr * vv);
  }
  const klinger = new Float64Array(n).fill(NaN);
  {
    const dm = close.map((_, i) => (i > 0 ? high[i] - low[i] : NaN));
    const trend = close.map((_, i) => (i === 0 ? 1 : high[i] + low[i] + close[i] > (i > 0 ? (hl2[i - 1] * 2 + close[i - 1]) : 0) ? 1 : -1));
    const vf = close.map((_, i) => (i > 0 && finite(dm[i]) && finite(dm[i - 1]) && dm[i] > 0 && dm[i - 1] > 0 && finite(volMean20prev[i]) ? volume[i] * Math.abs(2 * (dm[i] / dm[i - 1] - 1)) * trend[i] * 100 / (volMean20prev[i] || 1) : NaN));
    const e34 = ema(vf, 34), e55 = ema(vf, 55);
    for (let i = 0; i < n; i += 1) if (finite(e34[i]) && finite(e55[i])) klinger[i] = e34[i] - e55[i];
  }

  // 단순 파생
  const closePos = high.map((h, i) => (h > low[i] ? (close[i] - low[i]) / (h - low[i]) : 0.5));
  const rangePct = high.map((h, i) => (close[i] > 0 ? (h - low[i]) / close[i] * 100 : NaN));
  const distEma20Atr = close.map((v, i) => (finite(ema20[i]) && finite(atr14[i]) && atr14[i] > 0 ? (v - ema20[i]) / atr14[i] : NaN));
  const distEma50Pct = close.map((v, i) => (finite(ema50[i]) && ema50[i] > 0 ? (v / ema50[i] - 1) * 100 : NaN));
  const distSma200Pct = close.map((v, i) => (finite(sma200[i]) && sma200[i] > 0 ? (v / sma200[i] - 1) * 100 : NaN));
  const high50 = rollingMax(high, 50);
  const high50Ratio = close.map((v, i) => (finite(high50[i]) && high50[i] > 0 ? v / high50[i] : NaN));
  const ema20Slope = ema20.map((v, i) => (i >= 5 && finite(ema20[i - 5]) && ema20[i - 5] > 0 ? (v / ema20[i - 5] - 1) * 100 : NaN));
  const streak = new Int16Array(n); // +상승 연속, -하락 연속
  for (let i = 1; i < n; i += 1) { if (close[i] > close[i - 1]) streak[i] = Math.max(1, streak[i - 1] + 1); else if (close[i] < close[i - 1]) streak[i] = Math.min(-1, streak[i - 1] - 1); else streak[i] = 0; }
  const gapPct = open.map((v, i) => (i > 0 && close[i - 1] > 0 ? (v / close[i - 1] - 1) * 100 : NaN));
  const emaStackBull = close.map((_, i) => (finite(ema20[i]) && finite(ema50[i]) && finite(ema200[i]) && ema20[i] > ema50[i] && ema50[i] > ema200[i] ? 1 : 0));
  const emaStackBear = close.map((_, i) => (finite(ema20[i]) && finite(ema50[i]) && finite(ema200[i]) && ema20[i] < ema50[i] && ema50[i] < ema200[i] ? 1 : 0));
  const hmaSlope = hma20.map((v, i) => (i >= 3 && finite(hma20[i - 3]) && hma20[i - 3] > 0 ? (v / hma20[i - 3] - 1) * 100 : NaN));
  const tenkanCrossUp = tenkan.map((v, i) => (i > 0 && finite(v) && finite(kijun[i]) && finite(tenkan[i - 1]) && finite(kijun[i - 1]) && tenkan[i - 1] <= kijun[i - 1] && v > kijun[i] ? 1 : 0));
  const tenkanCrossDown = tenkan.map((v, i) => (i > 0 && finite(v) && finite(kijun[i]) && finite(tenkan[i - 1]) && finite(kijun[i - 1]) && tenkan[i - 1] >= kijun[i - 1] && v < kijun[i] ? 1 : 0));
  const waveCrossUp = wt1.map((v, i) => (i > 0 && finite(v) && finite(wt2[i]) && finite(wt1[i - 1]) && finite(wt2[i - 1]) && wt1[i - 1] <= wt2[i - 1] && v > wt2[i] ? 1 : 0));
  const waveCrossDown = wt1.map((v, i) => (i > 0 && finite(v) && finite(wt2[i]) && finite(wt1[i - 1]) && finite(wt2[i - 1]) && wt1[i - 1] >= wt2[i - 1] && v < wt2[i] ? 1 : 0));
  const stochCrossUp = stochK.map((v, i) => (i > 0 && finite(v) && finite(stochD[i]) && finite(stochK[i - 1]) && finite(stochD[i - 1]) && stochK[i - 1] <= stochD[i - 1] && v > stochD[i] ? 1 : 0));
  const stochCrossDown = stochK.map((v, i) => (i > 0 && finite(v) && finite(stochD[i]) && finite(stochK[i - 1]) && finite(stochD[i - 1]) && stochK[i - 1] >= stochD[i - 1] && v < stochD[i] ? 1 : 0));

  return {
    open, high, low, close, volume, hlc3, hl2,
    ema9, ema20, ema50, ema200, sma20, sma50, sma200, ema20Slope,
    macdHist2, rsi14, rsi7, rsi2, stochK, stochD, stochRsi, stochCrossUp, stochCrossDown,
    atr14, atrPct, atrPctRank100, adx, plusDi, minusDi,
    bbPctB, bbWidthPct, bbWidthRank100, bbUpper, bbLower, kcUpper, kcLower,
    squeezeOn, squeezeMom, donchianHi20, donchianLo20, donchianPos,
    cci, willr14, roc5, roc10, roc20, trix, trixSignal, ao: aoArr, ult, fisher, kst, kstSig, dpo: dpoArr,
    stDir, psarDir, aroonUp, aroonDown, tenkan, kijun, spanA, spanB,
    hma20, hmaSlope, wt1, wt2, waveCrossUp, waveCrossDown, qqeLong, qqeShort,
    vortexPlus, vortexMinus, effRatio20, regSlopePct, regR2: reg.r2, regEnd: reg.endVal,
    volumeRatio, volumeZ20, volumeRsi14, volumeRoc5, obv, obvSlope10, obvMaxPrev10, pvtSlope10,
    cmf20, mfi14, chaikinOsc, forceIndex13, eom14, vwmaDevPct, vwapDevPct, updownVol10, priceVolCorr20, klinger,
    closePos, rangePct, distEma20Atr, distEma50Pct, distSma200Pct, high50Ratio, streak, gapPct,
    emaStackBull, emaStackBear, tenkanCrossUp, tenkanCrossDown,
  };
}

/* ── 조건(원자) 라이브러리: 지표 수십 종 × 방향 ─────────── */
function buildAtoms() {
  const atoms = [];
  const A = (id, family, side, desc, test) => atoms.push({ id, family, side, desc, test });
  const g = (arr, i, t) => finite(arr[i]) && arr[i] > t;
  const l = (arr, i, t) => finite(arr[i]) && arr[i] < t;
  const both = (arr, i, lo, hi) => finite(arr[i]) && arr[i] >= lo && arr[i] <= hi;
  const cross = (c, i) => c[i] === 1;

  for (const side of ['LONG', 'SHORT']) {
    const L = side === 'LONG';
    const S = side === 'SHORT';
    // ── 거래량 계열 ──
    if (L) {
      A('volRsi_low30', 'volume', side, '거래량 RSI<30(거래 위축)', (f, i) => l(f.volumeRsi14, i, 30));
      A('volRsi_surge70', 'volume', side, '거래량 RSI>70(거래량 급증)', (f, i) => g(f.volumeRsi14, i, 70));
      A('volRatio_gt15', 'volume', side, '거래량 20봉평균 대비 1.5배', (f, i) => g(f.volumeRatio, i, 1.5));
      A('volRatio_gt25', 'volume', side, '거래량 2.5배 이상', (f, i) => g(f.volumeRatio, i, 2.5));
      A('volRatio_dry06', 'volume', side, '거래량 0.6배 이하(소강)', (f, i) => l(f.volumeRatio, i, 0.6));
      A('volZ_gt15', 'volume', side, '거래량 Z점수>1.5', (f, i) => g(f.volumeZ20, i, 1.5));
      A('volRoc5_gt50', 'volume', side, '거래량 5봉 변화 +50% 이상', (f, i) => g(f.volumeRoc5, i, 50));
      A('mfi_lt20', 'volume', side, 'MFI<20 자금흐름 과매도', (f, i) => l(f.mfi14, i, 20));
      A('mfi_lt30', 'volume', side, 'MFI<30', (f, i) => l(f.mfi14, i, 30));
      A('mfi_gt50', 'volume', side, 'MFI>50 자금 유입', (f, i) => g(f.mfi14, i, 50));
      A('cmf_gt01', 'volume', side, 'CMF>0.1 매수압', (f, i) => g(f.cmf20, i, 0.1));
      A('cmf_gt025', 'volume', side, 'CMF>0.25 강한 매수압', (f, i) => g(f.cmf20, i, 0.25));
      A('obv_slope_pos', 'volume', side, 'OBV 10봉 기울기 양수', (f, i) => g(f.obvSlope10, i, 0.05));
      A('obv_newhigh', 'volume', side, 'OBV 10봉 신고가', (f, i) => finite(f.obv[i]) && finite(f.obvMaxPrev10[i]) && f.obv[i] > f.obvMaxPrev10[i]);
      A('pvt_slope_pos', 'volume', side, 'PVT 10봉 상승', (f, i) => g(f.pvtSlope10, i, 0));
      A('chaikin_pos', 'volume', side, '차이킨 오실레이터>0', (f, i) => g(f.chaikinOsc, i, 0.02));
      A('force_pos', 'volume', side, '엘더 Force Index>0.5', (f, i) => g(f.forceIndex13, i, 0.5));
      A('eom_pos', 'volume', side, 'EOM(용이성)<양수>', (f, i) => g(f.eom14, i, 0.05));
      A('updownVol_gt15', 'volume', side, '상승/하락 거래량비 1.5+', (f, i) => g(f.updownVol10, i, 1.5));
      A('pvCorr_gt05', 'volume', side, '수익률-거래량 상관 0.5+', (f, i) => g(f.priceVolCorr20, i, 0.5));
      A('klinger_pos', 'volume', side, 'Klinger 오실레이터>0', (f, i) => g(f.klinger, i, 0.05));
      A('vwma_above', 'volume', side, 'VWMA20 위', (f, i) => g(f.vwmaDevPct, i, 0.2));
      A('vwap_dev_neg', 'volume', side, 'VWAP20 대비 -2% 이하', (f, i) => l(f.vwapDevPct, i, -2));
      A('vol_absorption_bull', 'volume', side, '거래량 1.5배+강한 양봉 마감', (f, i) => g(f.volumeRatio, i, 1.5) && g(f.closePos, i, 0.7));
      A('vol_climax_low', 'volume', side, '거래량 2배+약세마감+RSI<35(투매)', (f, i) => g(f.volumeRatio, i, 2) && l(f.closePos, i, 0.3) && l(f.rsi14, i, 35));
      A('vol_breakout_high20', 'volume', side, '거래량 1.5배+20봉 고가 돌파', (f, i) => g(f.volumeRatio, i, 1.5) && finite(f.donchianHi20[i]) && f.close[i] > f.donchianHi20[i]);
    } else {
      A('volRsi_low30', 'volume', side, '거래량 RSI<30', (f, i) => l(f.volumeRsi14, i, 30));
      A('volRsi_surge70', 'volume', side, '거래량 RSI>70(거래량 급증)', (f, i) => g(f.volumeRsi14, i, 70));
      A('volRatio_gt15', 'volume', side, '거래량 1.5배', (f, i) => g(f.volumeRatio, i, 1.5));
      A('volRatio_gt25', 'volume', side, '거래량 2.5배 이상', (f, i) => g(f.volumeRatio, i, 2.5));
      A('volRatio_dry06', 'volume', side, '거래량 0.6배 이하', (f, i) => l(f.volumeRatio, i, 0.6));
      A('volZ_gt15', 'volume', side, '거래량 Z점수>1.5', (f, i) => g(f.volumeZ20, i, 1.5));
      A('volRoc5_gt50', 'volume', side, '거래량 5봉 +50%', (f, i) => g(f.volumeRoc5, i, 50));
      A('mfi_gt80', 'volume', side, 'MFI>80 과매수', (f, i) => g(f.mfi14, i, 80));
      A('mfi_gt70', 'volume', side, 'MFI>70', (f, i) => g(f.mfi14, i, 70));
      A('mfi_lt50', 'volume', side, 'MFI<50 자금 유출', (f, i) => l(f.mfi14, i, 50));
      A('cmf_lt-01', 'volume', side, 'CMF<-0.1 매도압', (f, i) => l(f.cmf20, i, -0.1));
      A('cmf_lt-025', 'volume', side, 'CMF<-0.25 강한 매도압', (f, i) => l(f.cmf20, i, -0.25));
      A('obv_slope_neg', 'volume', side, 'OBV 기울기 음수', (f, i) => l(f.obvSlope10, i, -0.05));
      A('pvt_slope_neg', 'volume', side, 'PVT 10봉 하락', (f, i) => l(f.pvtSlope10, i, 0));
      A('chaikin_neg', 'volume', side, '차이킨 오실레이터<0', (f, i) => l(f.chaikinOsc, i, -0.02));
      A('force_neg', 'volume', side, 'Force Index<-0.5', (f, i) => l(f.forceIndex13, i, -0.5));
      A('eom_neg', 'volume', side, 'EOM 음수', (f, i) => l(f.eom14, i, -0.05));
      A('updownVol_lt067', 'volume', side, '상승/하락 거래량비 0.67 이하', (f, i) => finite(f.updownVol10[i]) && f.updownVol10[i] < 0.67);
      A('pvCorr_neg05', 'volume', side, '수익률-거래량 상관 -0.5 이하', (f, i) => l(f.priceVolCorr20, i, -0.5));
      A('klinger_neg', 'volume', side, 'Klinger<0', (f, i) => l(f.klinger, i, -0.05));
      A('vwma_below', 'volume', side, 'VWMA20 아래', (f, i) => l(f.vwmaDevPct, i, -0.2));
      A('vwap_dev_pos', 'volume', side, 'VWAP20 대비 +2% 이상', (f, i) => g(f.vwapDevPct, i, 2));
      A('vol_absorption_bear', 'volume', side, '거래량 1.5배+약한 음봉 마감', (f, i) => g(f.volumeRatio, i, 1.5) && l(f.closePos, i, 0.3));
      A('vol_climax_high', 'volume', side, '거래량 2배+강세마감+RSI>65(과열)', (f, i) => g(f.volumeRatio, i, 2) && g(f.closePos, i, 0.7) && g(f.rsi14, i, 65));
      A('vol_breakdown_low20', 'volume', side, '거래량 1.5배+20봉 저가 이탈', (f, i) => g(f.volumeRatio, i, 1.5) && finite(f.donchianLo20[i]) && f.close[i] < f.donchianLo20[i]);
    }

    // ── 모멘텀/오실레이터 계열 (트레이딩뷰 인기 지표 포함) ──
    if (L) {
      A('rsi14_lt30', 'momentum', side, 'RSI14<30', (f, i) => l(f.rsi14, i, 30));
      A('rsi14_gt55', 'momentum', side, 'RSI14>55', (f, i) => g(f.rsi14, i, 55));
      A('rsi7_lt20', 'momentum', side, 'RSI7<20', (f, i) => l(f.rsi7, i, 20));
      A('rsi2_lt10', 'momentum', side, 'RSI2<10', (f, i) => l(f.rsi2, i, 10));
      A('stoch_oversold_cross', 'momentum', side, '스토캐스틱 과매도 골든크로스', (f, i) => cross(f.stochCrossUp, i) && l(f.stochK, i, 35));
      A('stoch_strong', 'momentum', side, '스토캐스틱 K>50 & K>D', (f, i) => g(f.stochK, i, 50) && finite(f.stochD[i]) && f.stochK[i] > f.stochD[i]);
      A('stochRsi_lt02', 'momentum', side, '스토캐스틱 RSI<0.2', (f, i) => l(f.stochRsi, i, 0.2));
      A('macdHist_pos', 'momentum', side, 'MACD 히스토그램>0', (f, i) => g(f.macdHist2, i, 0));
      A('cci_lt-100', 'momentum', side, 'CCI<-100', (f, i) => l(f.cci, i, -100));
      A('willr_lt-80', 'momentum', side, 'Williams %R<-80', (f, i) => l(f.willr14, i, -80));
      A('roc5_pos', 'momentum', side, 'ROC5>0', (f, i) => g(f.roc5, i, 0));
      A('roc10_lt-5', 'momentum', side, 'ROC10<-5%', (f, i) => l(f.roc10, i, -5));
      A('trix_pos', 'momentum', side, 'TRIX>0', (f, i) => g(f.trix, i, 0));
      A('ao_pos', 'momentum', side, 'Awesome Oscillator>0', (f, i) => g(f.ao, i, 0));
      A('ult_lt30', 'momentum', side, 'Ultimate Oscillator<30', (f, i) => l(f.ult, i, 30));
      A('fisher_lt-15', 'momentum', side, 'Fisher<-1.5', (f, i) => l(f.fisher, i, -1.5));
      A('dpo_pos', 'momentum', side, 'DPO>0', (f, i) => g(f.dpo, i, 0));
      A('kst_pos', 'momentum', side, 'KST>0', (f, i) => g(f.kst, i, 0));
      A('wave_oversold_cross', 'momentum', side, '웨이브트렌드 과매도 상향 교차', (f, i) => cross(f.waveCrossUp, i) && l(f.wt1, i, -30));
      A('wave_pos', 'momentum', side, '웨이브트렌드 wt1>0', (f, i) => g(f.wt1, i, 0));
      A('qqe_long', 'momentum', side, 'QQE 롱 추세', (f, i) => f.qqeLong[i] === 1);
      A('connors_oversold', 'momentum', side, 'RSI2<15 & 2봉 연속 하락', (f, i) => l(f.rsi2, i, 15) && f.streak[i] <= -2);
      A('drop3', 'momentum', side, '3봉 연속 하락', (f, i) => f.streak[i] <= -3);
    } else {
      A('rsi14_gt70', 'momentum', side, 'RSI14>70', (f, i) => g(f.rsi14, i, 70));
      A('rsi14_lt45', 'momentum', side, 'RSI14<45', (f, i) => l(f.rsi14, i, 45));
      A('rsi7_gt80', 'momentum', side, 'RSI7>80', (f, i) => g(f.rsi7, i, 80));
      A('rsi2_gt90', 'momentum', side, 'RSI2>90', (f, i) => g(f.rsi2, i, 90));
      A('stoch_overbought_cross', 'momentum', side, '스토캐스틱 과매수 데드크로스', (f, i) => cross(f.stochCrossDown, i) && g(f.stochK, i, 65));
      A('stoch_weak', 'momentum', side, '스토캐스틱 K<50 & K<D', (f, i) => l(f.stochK, i, 50) && finite(f.stochD[i]) && f.stochK[i] < f.stochD[i]);
      A('stochRsi_gt08', 'momentum', side, '스토캐스틱 RSI>0.8', (f, i) => g(f.stochRsi, i, 0.8));
      A('macdHist_neg', 'momentum', side, 'MACD 히스토그램<0', (f, i) => l(f.macdHist2, i, 0));
      A('cci_gt100', 'momentum', side, 'CCI>100', (f, i) => g(f.cci, i, 100));
      A('willr_gt-20', 'momentum', side, 'Williams %R>-20', (f, i) => g(f.willr14, i, -20));
      A('roc5_neg', 'momentum', side, 'ROC5<0', (f, i) => l(f.roc5, i, 0));
      A('roc10_gt5', 'momentum', side, 'ROC10>+5%', (f, i) => g(f.roc10, i, 5));
      A('trix_neg', 'momentum', side, 'TRIX<0', (f, i) => l(f.trix, i, 0));
      A('ao_neg', 'momentum', side, 'Awesome Oscillator<0', (f, i) => l(f.ao, i, 0));
      A('ult_gt70', 'momentum', side, 'Ultimate Oscillator>70', (f, i) => g(f.ult, i, 70));
      A('fisher_gt15', 'momentum', side, 'Fisher>1.5', (f, i) => g(f.fisher, i, 1.5));
      A('dpo_neg', 'momentum', side, 'DPO<0', (f, i) => l(f.dpo, i, 0));
      A('kst_neg', 'momentum', side, 'KST<0', (f, i) => l(f.kst, i, 0));
      A('wave_overbought_cross', 'momentum', side, '웨이브트렌드 과매수 하향 교차', (f, i) => cross(f.waveCrossDown, i) && g(f.wt1, i, 30));
      A('wave_neg', 'momentum', side, '웨이브트렌드 wt1<0', (f, i) => l(f.wt1, i, 0));
      A('qqe_short', 'momentum', side, 'QQE 숏 추세', (f, i) => f.qqeShort[i] === 1);
      A('connors_overbought', 'momentum', side, 'RSI2>85 & 2봉 연속 상승', (f, i) => g(f.rsi2, i, 85) && f.streak[i] >= 2);
      A('rise3', 'momentum', side, '3봉 연속 상승', (f, i) => f.streak[i] >= 3);
    }

    // ── 추세/구조 계열 ──
    if (L) {
      A('emaStack_bull', 'trend', side, 'EMA20>50>200 정배열', (f, i) => f.emaStackBull[i] === 1);
      A('ema20_gt_50', 'trend', side, 'EMA20>EMA50', (f, i) => finite(f.ema20[i]) && finite(f.ema50[i]) && f.ema20[i] > f.ema50[i]);
      A('above_ema200', 'trend', side, 'EMA200 위', (f, i) => g(f.distSma200Pct, i, 0));
      A('above_ema20', 'trend', side, 'EMA20 위', (f, i) => g(f.distEma50Pct, i, 0) && finite(f.ema20[i]) && f.close[i] > f.ema20[i]);
      A('ema20_rising', 'trend', side, 'EMA20 5봉 기울기 양수', (f, i) => g(f.ema20Slope, i, 0.05));
      A('supertrend_bull', 'trend', side, 'SuperTrend 상승', (f, i) => f.stDir[i] === 1);
      A('psar_bull', 'trend', side, 'PSAR 상승', (f, i) => f.psarDir[i] === 1);
      A('ichimoku_above_cloud', 'trend', side, '일목 구름 위 + 전환/기준 상향', (f, i) => finite(f.spanA[i]) && finite(f.spanB[i]) && f.close[i] > f.spanA[i] && f.close[i] > f.spanB[i] && finite(f.tenkan[i]) && finite(f.kijun[i]) && f.tenkan[i] > f.kijun[i]);
      A('ichimoku_tk_cross_up', 'trend', side, '일목 전환선/기준선 상향 교차', (f, i) => cross(f.tenkanCrossUp, i));
      A('hma_bull', 'trend', side, 'Hull MA20 상승+가격 위', (f, i) => g(f.hmaSlope, i, 0.05) && finite(f.hma20[i]) && f.close[i] > f.hma20[i]);
      A('adx_bull', 'trend', side, 'ADX>25 & +DI>-DI', (f, i) => g(f.adx, i, 25) && finite(f.plusDi[i]) && finite(f.minusDi[i]) && f.plusDi[i] > f.minusDi[i]);
      A('aroon_bull', 'trend', side, 'Aroon Up>70 & Down<30', (f, i) => g(f.aroonUp, i, 70) && l(f.aroonDown, i, 30));
      A('vortex_bull', 'trend', side, 'Vortex VI+ > VI-', (f, i) => finite(f.vortexPlus[i]) && finite(f.vortexMinus[i]) && f.vortexPlus[i] > f.vortexMinus[i]);
      A('effRatio_trend', 'trend', side, '효율지수>0.3(추세 뚜렷)', (f, i) => g(f.effRatio20, i, 0.3));
      A('regSlope_pos_r2', 'trend', side, '회귀 기울기 양수 & R²>0.5', (f, i) => g(f.regSlopePct, i, 0) && g(f.regR2, i, 0.5));
      A('squeeze_bull', 'trend', side, '스퀴즈 모멘텀>0 & 전봉 대비 상승', (f, i) => finite(f.squeezeMom[i]) && finite(f.squeezeMom[i - 1]) && f.squeezeMom[i] > 0 && f.squeezeMom[i] > f.squeezeMom[i - 1]);
      A('squeeze_release_bull', 'trend', side, '스퀴즈 해제 + 모멘텀 양수', (f, i) => f.squeezeOn[i - 1] === 1 && f.squeezeOn[i] === 0 && finite(f.squeezeMom[i]) && f.squeezeMom[i] > 0);
      A('donchian_breakout', 'trend', side, '돈치안 20봉 고가 돌파', (f, i) => finite(f.donchianHi20[i]) && f.close[i] > f.donchianHi20[i]);
      A('donchian_pos_gt08', 'trend', side, '돈치안 채널 상단 80%+', (f, i) => g(f.donchianPos, i, 0.8));
      A('keltner_upper_break', 'trend', side, '켈트너 상단 돌파', (f, i) => finite(f.kcUpper[i]) && f.close[i] > f.kcUpper[i]);
      A('high50_breakout', 'trend', side, '50봉 고가 도달(돌파 근접)', (f, i) => g(f.high50Ratio, i, 0.995));
    } else {
      A('emaStack_bear', 'trend', side, 'EMA20<50<200 역배열', (f, i) => f.emaStackBear[i] === 1);
      A('ema20_lt_50', 'trend', side, 'EMA20<EMA50', (f, i) => finite(f.ema20[i]) && finite(f.ema50[i]) && f.ema20[i] < f.ema50[i]);
      A('below_ema200', 'trend', side, 'EMA200 아래', (f, i) => l(f.distSma200Pct, i, 0));
      A('below_ema20', 'trend', side, 'EMA20 아래', (f, i) => finite(f.ema20[i]) && f.close[i] < f.ema20[i]);
      A('ema20_falling', 'trend', side, 'EMA20 기울기 음수', (f, i) => l(f.ema20Slope, i, -0.05));
      A('supertrend_bear', 'trend', side, 'SuperTrend 하락', (f, i) => f.stDir[i] === -1);
      A('psar_bear', 'trend', side, 'PSAR 하락', (f, i) => f.psarDir[i] === -1);
      A('ichimoku_below_cloud', 'trend', side, '일목 구름 아래 + 전환<기준', (f, i) => finite(f.spanA[i]) && finite(f.spanB[i]) && f.close[i] < f.spanA[i] && f.close[i] < f.spanB[i] && finite(f.tenkan[i]) && finite(f.kijun[i]) && f.tenkan[i] < f.kijun[i]);
      A('ichimoku_tk_cross_down', 'trend', side, '일목 전환/기준 하향 교차', (f, i) => cross(f.tenkanCrossDown, i));
      A('hma_bear', 'trend', side, 'Hull MA20 하락+가격 아래', (f, i) => l(f.hmaSlope, i, -0.05) && finite(f.hma20[i]) && f.close[i] < f.hma20[i]);
      A('adx_bear', 'trend', side, 'ADX>25 & -DI>+DI', (f, i) => g(f.adx, i, 25) && finite(f.plusDi[i]) && finite(f.minusDi[i]) && f.minusDi[i] > f.plusDi[i]);
      A('aroon_bear', 'trend', side, 'Aroon Down>70 & Up<30', (f, i) => g(f.aroonDown, i, 70) && l(f.aroonUp, i, 30));
      A('vortex_bear', 'trend', side, 'Vortex VI- > VI+', (f, i) => finite(f.vortexPlus[i]) && finite(f.vortexMinus[i]) && f.vortexMinus[i] > f.vortexPlus[i]);
      A('effRatio_trend', 'trend', side, '효율지수>0.3', (f, i) => g(f.effRatio20, i, 0.3));
      A('regSlope_neg_r2', 'trend', side, '회귀 기울기 음수 & R²>0.5', (f, i) => l(f.regSlopePct, i, 0) && g(f.regR2, i, 0.5));
      A('squeeze_bear', 'trend', side, '스퀴즈 모멘텀<0 & 하락', (f, i) => finite(f.squeezeMom[i]) && finite(f.squeezeMom[i - 1]) && f.squeezeMom[i] < 0 && f.squeezeMom[i] < f.squeezeMom[i - 1]);
      A('squeeze_release_bear', 'trend', side, '스퀴즈 해제 + 모멘텀 음수', (f, i) => f.squeezeOn[i - 1] === 1 && f.squeezeOn[i] === 0 && finite(f.squeezeMom[i]) && f.squeezeMom[i] < 0);
      A('donchian_breakdown', 'trend', side, '돈치안 20봉 저가 이탈', (f, i) => finite(f.donchianLo20[i]) && f.close[i] < f.donchianLo20[i]);
      A('donchian_pos_lt02', 'trend', side, '돈치안 채널 하단 20%-', (f, i) => l(f.donchianPos, i, 0.2));
      A('keltner_lower_break', 'trend', side, '켈트너 하단 이탈', (f, i) => finite(f.kcLower[i]) && f.close[i] < f.kcLower[i]);
      A('low50_breakdown', 'trend', side, '50봉 저가 이탈 근접', (f, i) => l(f.high50Ratio, i, 0.6) && finite(f.donchianLo20[i]) && f.close[i] < f.donchianLo20[i]);
    }

    // ── 변동성/가격구조 계열 ──
    if (L) {
      A('bb_lower_touch', 'volatility', side, '볼린저 하단 터치(%B<0.05)', (f, i) => l(f.bbPctB, i, 0.05));
      A('bb_upper_break', 'volatility', side, '볼린저 상단 돌파(%B>1)', (f, i) => g(f.bbPctB, i, 1));
      A('bb_squeeze_low', 'volatility', side, '볼린저 밴드폭 하위 20%', (f, i) => l(f.bbWidthRank100, i, 0.2));
      A('atr_low', 'volatility', side, 'ATR 백분위 30% 이하', (f, i) => l(f.atrPctRank100, i, 0.3));
      A('atr_high', 'volatility', side, 'ATR 백분위 70% 이상', (f, i) => g(f.atrPctRank100, i, 0.7));
      A('strong_close', 'volatility', side, '종가가 봉 상단 80%+', (f, i) => g(f.closePos, i, 0.8));
      A('gap_down', 'volatility', side, '갭 하락 -1% 이하', (f, i) => l(f.gapPct, i, -1));
      A('stretch_below', 'volatility', side, 'EMA20 대비 -2 ATR 이하', (f, i) => l(f.distEma20Atr, i, -2));
      A('long_upper_wick', 'volatility', side, '윗꼬리 긴 음봉(반전)', (f, i) => l(f.closePos, i, 0.25) && g(f.rangePct, i, 1));
    } else {
      A('bb_upper_touch', 'volatility', side, '볼린저 상단 터치(%B>0.95)', (f, i) => g(f.bbPctB, i, 0.95));
      A('bb_lower_break', 'volatility', side, '볼린저 하단 이탈(%B<0)', (f, i) => l(f.bbPctB, i, 0));
      A('bb_squeeze_low', 'volatility', side, '볼린저 밴드폭 하위 20%', (f, i) => l(f.bbWidthRank100, i, 0.2));
      A('atr_low', 'volatility', side, 'ATR 백분위 30% 이하', (f, i) => l(f.atrPctRank100, i, 0.3));
      A('atr_high', 'volatility', side, 'ATR 백분위 70% 이상', (f, i) => g(f.atrPctRank100, i, 0.7));
      A('weak_close', 'volatility', side, '종가가 봉 하단 20%-', (f, i) => l(f.closePos, i, 0.2));
      A('gap_up', 'volatility', side, '갭 상승 +1% 이상', (f, i) => g(f.gapPct, i, 1));
      A('stretch_above', 'volatility', side, 'EMA20 대비 +2 ATR 이상', (f, i) => g(f.distEma20Atr, i, 2));
      A('long_lower_wick', 'volatility', side, '아랫꼬리 긴 양봉(반전)', (f, i) => g(f.closePos, i, 0.75) && g(f.rangePct, i, 1));
    }
  }
  return atoms;
}
export const ATOMS = buildAtoms();
export const ATOM_BY_ID = new Map(ATOMS.map((a) => [a.id, a]));
export { LANES, HORIZON, START_BAR };

/* ── 캔들 로더 ────────────────────────────────────────── */
function readDirJson(dir) {
  try { return readdirSyncSafe(dir).filter((f) => f.endsWith('.json')); } catch { return []; }
}
function readdirSyncSafe(dir) { return readdirSync(dir); }

function loadUniverse() {
  const buckets = new Map();
  const push = (lane, tf, symbol, rows) => {
    if (!Array.isArray(rows) || rows.length < 320) return;
    const clean = rows.map((r) => ({ time: Number(r.time ?? r.openTime ?? r.t), open: Number(r.open), high: Number(r.high), low: Number(r.low), close: Number(r.close), volume: Number(r.volume ?? 0) }))
      .filter((r) => [r.time, r.open, r.high, r.low, r.close].every(finite) && r.open > 0 && r.close > 0 && r.high >= r.low)
      .sort((a, b) => a.time - b.time);
    if (clean.length < 320) return;
    const key = `${lane}:${tf}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push({ symbol, rows: clean });
  };
  for (const f of readDirJson(CANDLE_DIR)) {
    try {
      const j = JSON.parse(readFileSync(path.join(CANDLE_DIR, f), 'utf8'));
      const lane = j.lane === 'FUTURES' || j.lane === 'SPOT' ? j.lane : (f.startsWith('futures_') ? 'FUTURES' : f.startsWith('spot_') ? 'SPOT' : null);
      const tf = j.timeframe ?? (f.includes('_4H') ? '4H' : f.includes('_60m') ? '60m' : f.includes('_1D') ? '1D' : null);
      if (!lane || !tf) continue;
      push(lane, String(tf), String(j.symbol ?? f), j.rows ?? j.candles);
    } catch { /* skip */ }
  }
  for (const lane of ['US', 'KR']) {
    for (const f of readDirJson(path.join(STOCKS_DIR, lane))) {
      try {
        const j = JSON.parse(readFileSync(path.join(STOCKS_DIR, lane, f), 'utf8'));
        const tf = j.timeframe ?? (f.includes('_1D') ? '1D' : f.includes('_60m') ? '60m' : null);
        if (!tf) continue;
        push(lane, String(tf), String(j.symbol ?? f), j.rows ?? j.candles);
      } catch { /* skip */ }
    }
  }
  return buckets;
}

/* ── 비용표 진위 확인 ─────────────────────────────────── */
function loadCosts() {
  const raw = readFileSync(COST_PATH);
  const sha256 = createHash('sha256').update(raw).digest('hex');
  const approvals = readFileSync(APPROVAL_PATH, 'utf8').split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const approved = approvals.some((a) => a.sha256 === sha256);
  if (!approved) throw new Error(`COST_TABLE_NOT_APPROVED:sha=${sha256}`);
  const table = JSON.parse(raw.toString('utf8'));
  const byLaneTf = {};
  for (const c of LANES) {
    const bps = table?.markets?.[c.costKey]?.roundTripBps;
    if (!finite(bps)) throw new Error(`COST_MISSING:${c.costKey}`);
    byLaneTf[`${c.lane}:${c.tf}`] = bps;
  }
  return { sha256, modelVersion: table?.modelVersion, approved, costBps: byLaneTf };
}

/* ── 유틸(통계) ───────────────────────────────────────── */
function statsOfIdx(idx, fwdNet, symbols, days) {
  const n = idx.length;
  if (!n) return { n: 0, mean: NaN, t: NaN, symbols: 0, posSymbolRatio: NaN, posDayShare: NaN, lodoMin: NaN };
  let s = 0, ss = 0;
  const symAgg = new Map(); const dayAgg = new Map();
  for (let k = 0; k < n; k += 1) {
    const p = idx[k]; const v = fwdNet[p]; s += v; ss += v * v;
    const sy = symbols[p]; const a = symAgg.get(sy); if (a) { a.s += v; a.n += 1; } else symAgg.set(sy, { s: v, n: 1 });
    const d = days[p]; const b = dayAgg.get(d); if (b) { b.s += v; b.n += 1; } else dayAgg.set(d, { s: v, n: 1 });
  }
  const m = s / n;
  const varv = n > 1 ? Math.max(0, (ss - n * m * m) / (n - 1)) : 0;
  const sd = Math.sqrt(varv);
  const t = sd > 0 ? m / (sd / Math.sqrt(n)) : NaN;
  let posSym = 0; for (const a of symAgg.values()) if (a.s / a.n > 0) posSym += 1;
  let posDay = 0; for (const b of dayAgg.values()) if (b.s / b.n > 0) posDay += 1;
  let lodo = Infinity;
  for (const b of dayAgg.values()) {
    const restN = n - b.n; if (restN <= 0) continue;
    const v = (s - b.s) / restN; if (v < lodo) lodo = v;
  }
  return {
    n, mean: m, t, symbols: symAgg.size,
    posSymbolRatio: symAgg.size ? posSym / symAgg.size : NaN,
    posDayShare: dayAgg.size ? posDay / dayAgg.size : NaN,
    days: dayAgg.size,
    lodoMin: finite(lodo) ? lodo : NaN,
  };
}

function mergeCount(ls1, ls2) {
  let i = 0, j = 0, c = 0; const out = [];
  while (i < ls1.length && j < ls2.length) {
    const a = ls1[i], b = ls2[j];
    if (a === b) { c += 1; out.push(a); i += 1; j += 1; } else if (a < b) i += 1; else j += 1;
  }
  return out;
}
function listStats(list, fwdNet) {
  const n = list.length; if (!n) return { n: 0, mean: NaN, t: NaN };
  let s = 0, ss = 0;
  for (let k = 0; k < n; k += 1) { const v = fwdNet[list[k]]; s += v; ss += v * v; }
  const m = s / n; const varv = n > 1 ? Math.max(0, (ss - n * m * m) / (n - 1)) : 0;
  const sd = Math.sqrt(varv);
  return { n, mean: m, t: sd > 0 ? m / (sd / Math.sqrt(n)) : NaN };
}

/* ── 레인-방향 하나의 조합 탐색 ───────────────────────── */
function analyzeLaneSide({ key, lane, tf, side, horizonBars, costBps, series, baselineByPart, splitT }) {
  // 풀링: 유효 구간 i ∈ [START_BAR, len-1-(horizon+1)]
  let nPool = 0;
  const parts = [];
  for (const s of series) {
    const rows = s.rows, n = rows.length;
    const feats = computeFeatures(rows);
    const lastI = n - 1 - (horizonBars + 1);
    if (lastI < START_BAR) continue;
    parts.push({ symbol: s.symbol, rows, feats, lastI });
    nPool += lastI - START_BAR + 1;
  }
  if (!nPool) return { key, lane, tf, side, note: 'NO_BARS', candidates: [] };

  const cols = {};
  const first = parts[0].feats;
  for (const [k, v] of Object.entries(first)) {
    if (Array.isArray(v) || ArrayBuffer.isView(v)) {
      const isNum = typeof v[0] === 'number' || v instanceof Float64Array || v instanceof Int8Array || v instanceof Int16Array || v instanceof Uint8Array;
      if (isNum) cols[k] = new Float64Array(nPool);
    }
  }
  const fwdNet = new Float64Array(nPool);
  const barTime = new Float64Array(nPool);
  const symId = new Uint16Array(nPool);
  const dayId = new Int32Array(nPool);
  const symNames = [];
  let w = 0;
  for (let si = 0; si < parts.length; si += 1) {
    const { symbol, rows, feats, lastI } = parts[si];
    symNames.push(symbol);
    for (let i = START_BAR; i <= lastI; i += 1) {
      const entry = rows[i + 1].open;
      const exit = rows[i + 1 + horizonBars].open;
      if (!(entry > 0) || !(exit > 0)) { fwdNet[w] = NaN; } else {
        const gross = side === 'LONG' ? (exit - entry) / entry : (entry - exit) / entry;
        fwdNet[w] = gross - costBps / 10_000;
      }
      barTime[w] = rows[i].time;
      symId[w] = si;
      dayId[w] = Math.floor((rows[i].time + 9 * 3600 * 1000) / 86400_000);
      for (const k of Object.keys(cols)) cols[k][w] = feats[k] instanceof Float64Array || feats[k] instanceof Int8Array || feats[k] instanceof Int16Array || feats[k] instanceof Uint8Array ? feats[k][i] : (Array.isArray(feats[k]) ? feats[k][i] : feats[k]);
      w += 1;
    }
  }
  const N = w;
  const validFwd = new Uint8Array(N);
  for (let i = 0; i < N; i += 1) validFwd[i] = finite(fwdNet[i]) ? 1 : 0;

  // 기준선(전 봉 평균 net) — 시간 분할 기준 train/OOS 각각
  const baseIdx = []; for (let i = 0; i < N; i += 1) if (validFwd[i]) baseIdx.push(i);
  const trainAll = [], oosAll = [];
  for (const i of baseIdx) (barTime[i] < splitT ? trainAll : oosAll).push(i);
  const baseTrain = listStats(trainAll, fwdNet).mean;
  const baseOos = listStats(oosAll, fwdNet).mean;
  const trainMidT = medianTime(trainAll.map((i) => barTime[i]));
  const oosMidT = medianTime(oosAll.map((i) => barTime[i]));
  const trainH1 = trainAll.filter((i) => barTime[i] < trainMidT), trainH2 = trainAll.filter((i) => barTime[i] >= trainMidT);
  const oosH1 = oosAll.filter((i) => barTime[i] < oosMidT), oosH2 = oosAll.filter((i) => barTime[i] >= oosMidT);
  const baseTrainH1 = listStats(trainH1, fwdNet).mean, baseTrainH2 = listStats(trainH2, fwdNet).mean;
  const baseOosH1 = listStats(oosH1, fwdNet).mean, baseOosH2 = listStats(oosH2, fwdNet).mean;

  function medianTime(arr) { if (!arr.length) return 0; const a = [...arr].sort((x, y) => x - y); return a[Math.floor(a.length / 2)]; }

  // 원자 목록 생성
  const sideAtoms = ATOMS.filter((a) => a.side === side);
  const atomLists = new Map();
  for (const atom of sideAtoms) {
    const list = [];
    for (let i = 0; i < N; i += 1) {
      if (!validFwd[i]) continue;
      let ok = false;
      try { ok = atom.test(cols, i); } catch { ok = false; }
      if (ok) list.push(i);
    }
    if (list.length) atomLists.set(atom.id, list);
  }
  // 단일 조건 train 성적
  const atomScored = [];
  for (const atom of sideAtoms) {
    const list = atomLists.get(atom.id); if (!list) continue;
    const tr = []; for (const i of list) if (barTime[i] < splitT) tr.push(i);
    const st = listStats(tr, fwdNet);
    atomScored.push({ id: atom.id, family: atom.family, desc: atom.desc, train: st, list, t: st.t });
  }
  // 원자 풀: 거래량 조건(표본 충분) + train 성적 상위
  const volumePool = atomScored.filter((a) => a.family === 'volume' && a.train.n >= 60).sort((a, b) => b.train.t - a.train.t).slice(0, 22);
  const restPool = atomScored.filter((a) => a.family !== 'volume' && a.train.n >= 60).sort((a, b) => (b.train.mean - a.train.mean) || (b.train.t - a.train.t)).slice(0, MAX_ATOM_POOL);
  const poolMap = new Map();
  for (const a of [...volumePool, ...restPool]) poolMap.set(a.id, a);
  const atomPool = [...poolMap.values()];

  let pairTrials = 0, tripleTrials = 0;
  const trainIdxOf = (list) => { const out = []; for (const i of list) if (barTime[i] < splitT) out.push(i); return out; };
  const trainLists = new Map(atomPool.map((a) => [a.id, trainIdxOf(a.list)]));

  // 쌍 조합(train 에서만 평가)
  const pairCandidates = [];
  for (let a = 0; a < atomPool.length; a += 1) {
    for (let b = a + 1; b < atomPool.length; b += 1) {
      const A = atomPool[a], B = atomPool[b];
      if (A.id === B.id) continue;
      pairTrials += 1;
      const inter = mergeCount(trainLists.get(A.id), trainLists.get(B.id));
      if (inter.length < MIN_TRAIN_N) continue;
      const st = listStats(inter, fwdNet);
      if (!(st.mean > 0) || !(st.t >= 1.8)) continue;
      pairCandidates.push({ ids: [A.id, B.id], descs: [A.desc, B.desc], families: [A.family, B.family], trainStats: st, trainIdx: inter, score: st.t });
    }
  }
  pairCandidates.sort((x, y) => y.score - x.score);
  const topPairs = pairCandidates.slice(0, TOP_PAIRS_FOR_TRIPLES);

  // 삼중 조합
  const tripleCandidates = [];
  const allAtomLists = new Map(atomScored.map((a) => [a.id, trainIdxOf(a.list)]));
  for (const pair of topPairs) {
    for (const other of atomScored) {
      if (pair.ids.includes(other.id)) continue;
      if (pair.families.includes(other.family) && pair.families[0] === pair.families[1]) { /* 동일 패밀리 3중은 허용하되 후순위 */ }
      tripleTrials += 1;
      const inter = mergeCount(pair.trainIdx, allAtomLists.get(other.id));
      if (inter.length < MIN_TRAIN_N) continue;
      const st = listStats(inter, fwdNet);
      if (!(st.mean > 0) || !(st.t >= 2.0)) continue;
      tripleCandidates.push({ ids: [...pair.ids, other.id], descs: [...pair.descs, other.desc], families: [...pair.families, other.family], trainStats: st, trainIdx: inter, score: st.t });
    }
  }
  tripleCandidates.sort((x, y) => y.score - x.score);
  const topTriples = tripleCandidates.slice(0, MAX_CANDIDATES_PER_SIDE);

  // 후보 검증(OOS는 선택에 미사용)
  const trials = { atoms: sideAtoms.length, pairs: pairTrials, triples: tripleTrials, total: sideAtoms.length + pairTrials + tripleTrials };
  const candidates = [];
  for (const cand of [...pairCandidates.slice(0, MAX_CANDIDATES_PER_SIDE), ...topTriples]) {
    // 전체 idx 목록 구성(train idx + OOS idx)
    const allIdx = [];
    {
      const lists = cand.ids.map((id) => atomLists.get(id));
      const first = lists[0];
      outer: for (const i of first) {
        for (let k = 1; k < lists.length; k += 1) if (!binaryHas(lists[k], i)) continue outer;
        allIdx.push(i);
      }
    }
    const tr = [], oos = [];
    for (const i of allIdx) (barTime[i] < splitT ? tr : oos).push(i);
    const stTr = statsOfIdx(tr, fwdNet, symId, dayId);
    const stOos = statsOfIdx(oos, fwdNet, symId, dayId);
    const trH1 = tr.filter((i) => barTime[i] < trainMidT), trH2 = tr.filter((i) => barTime[i] >= trainMidT);
    const oosH1 = oos.filter((i) => barTime[i] < oosMidT), oosH2 = oos.filter((i) => barTime[i] >= oosMidT);
    const trH1m = listStats(trH1, fwdNet).mean, trH2m = listStats(trH2, fwdNet).mean;
    const oosH1m = listStats(oosH1, fwdNet).mean, oosH2m = listStats(oosH2, fwdNet).mean;
    const rawP = pTwoSided(stTr.t);
    const pAdj = Math.min(1, rawP * trials.total);
    const gates = {
      trainN: stTr.n >= MIN_TRAIN_N,
      oosN: stOos.n >= MIN_OOS_N,
      trainMean: stTr.mean > 0,
      oosMean: stOos.mean > 0,
      trainT: stTr.t >= 2.0,
      oosT: stOos.t >= 1.2,
      trainHalves: trH1m > 0 && trH2m > 0,
      oosHalves: oosH1m > 0 && oosH2m > 0,
      trainExcessH1: trH1m > baseTrainH1,
      trainExcessH2: trH2m > baseTrainH2,
      oosExcess: stOos.mean > baseOos,
      oosExcessH1: oosH1m > baseOosH1,
      oosExcessH2: oosH2m > baseOosH2,
      symbolsTrain: stTr.symbols >= 6,
      symbolsOos: stOos.symbols >= 5,
      posSymbolOos: stOos.posSymbolRatio >= 0.4,
      posDayTrain: stTr.posDayShare >= 0.5,
      posDayOos: stOos.posDayShare >= 0.5,
      lodoTrain: stTr.lodoMin > 0,
      lodoOos: stOos.lodoMin > 0,
      pAdj: pAdj < 0.05,
    };
    const failed = Object.entries(gates).filter(([, v]) => !v).map(([k]) => k);
    candidates.push({
      lane, timeframe: tf, side, id: cand.ids.join('+'), conditions: cand.descs, atomIds: cand.ids,
      families: [...new Set(cand.families)],
      train: { ...stTr, h1Mean: trH1m, h2Mean: trH2m, excessH1: trH1m - baseTrainH1, excessH2: trH2m - baseTrainH2, meanExcess: stTr.mean - baseTrain },
      oos: { ...stOos, h1Mean: oosH1m, h2Mean: oosH2m, excessH1: oosH1m - baseOosH1, excessH2: oosH2m - baseOosH2, meanExcess: stOos.mean - baseOos },
      p: rawP, pAdj, pass: failed.length === 0, failed,
      trainIdx: tr, oosIdx: oos, allIdx,
    });
  }
  const passed = candidates.filter((c) => c.pass).sort((a, b) => (b.oos.t - a.oos.t) || (b.oos.mean - a.oos.mean));
  const near = candidates.filter((c) => !c.pass).sort((a, b) => (Object.keys(a.failed).length - Object.keys(b.failed).length) || (b.oos.t - a.oos.t));
  // 반환용(인덱스 배열 제외)
  const strip = (c) => ({ ...c, trainIdx: undefined, oosIdx: undefined, allIdx: undefined });
  return {
    key, lane, timeframe: tf, side, horizonBars, costBps,
    universe: { symbols: parts.length, bars: N, from: isoDay(minOf(barTime)), to: isoDay(maxOf(barTime)), splitAt: new Date(splitT).toISOString().slice(0, 10) },
    baseline: { train: baseTrain, oos: baseOos, trainH1: baseTrainH1, trainH2: baseTrainH2, oosH1: baseOosH1, oosH2: baseOosH2 },
    trials, atomCount: atomScored.length,
    atomTop: atomScored.sort((a, b) => b.train.t - a.train.t).slice(0, 10).map((a) => ({ id: a.id, family: a.family, desc: a.desc, train: { n: a.train.n, mean: a.train.mean, t: a.train.t } })),
    passedCount: passed.length, passed: passed.slice(0, 15).map(strip),
    nearCount: near.length, near: near.slice(0, 5).map((c) => ({ ...strip(c), _raw: undefined })),
    _passedRaw: passed, _symNames: symNames, _fwdNet: fwdNet, _symId: symId, _dayId: dayId, _barTime: barTime, _splitT: splitT,
    _seriesParts: parts, _horizonBars: horizonBars, _costBps: costBps,
  };
}
function binaryHas(arr, v) {
  let lo = 0, hi = arr.length - 1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (arr[m] === v) return true; if (arr[m] < v) lo = m + 1; else hi = m - 1; }
  return false;
}

/* ── 현실적 청산 시뮬레이션 (TP/SL/시간청산, 비용 차감) ── */
function simulateExits(cand, laneInfo) {
  const { parts, horizonBars, costBps } = laneInfo;
  const side = cand.side;
  const sgn = side === 'LONG' ? 1 : -1;
  const atomObjs = cand.atomIds.map((id) => ATOM_BY_ID.get(id));
  const results = { base: [], split50: [] };
  for (const { symbol, rows, feats, lastI } of parts) {
    const atr = feats.atr14;
    for (let i = START_BAR; i <= lastI; i += 1) {
      // 조건 판정(풀링 인덱스와 무관하게 원본 피처로 재평가)
      let fired = true;
      try { for (const atom of atomObjs) if (!atom.test(feats, i)) { fired = false; break; } } catch { fired = false; }
      if (!fired) continue;
      const entry = rows[i + 1].open; if (!(entry > 0)) continue;
      const a = atr[i];
      const risk = finite(a) && a > 0 ? Math.max(a * 1.25, entry * 0.008) : entry * 0.02;
      const stop0 = entry - sgn * risk;
      const t1 = entry + sgn * risk * 1.5;
      const t2 = entry + sgn * risk * 2.2;
      const end = Math.min(rows.length - 1, i + 1 + horizonBars);
      for (const variant of ['base', 'split50']) {
        let exitPx = rows[end].close, exitKind = 'TIME';
        if (variant === 'base') {
          for (let b = i + 1; b <= end; b += 1) {
            const bar = rows[b];
            const hitStop = sgn === 1 ? bar.low <= stop0 : bar.high >= stop0;
            const hitT1 = sgn === 1 ? bar.high >= t1 : bar.low <= t1;
            if (hitStop) { exitPx = stop0; exitKind = 'STOP'; break; }
            if (hitT1) { exitPx = t1; exitKind = 'T1'; break; }
          }
          const gross = sgn * (exitPx - entry) / entry;
          results.base.push({ symbol, i, exitKind, grossPct: gross * 100, netPct: gross * 100 - costBps / 100, t: rows[i].time });
        } else {
          let stop = stop0, half = false, kind = 'TIME';
          for (let b = i + 1; b <= end; b += 1) {
            const bar = rows[b];
            if (!half) {
              const hitStop = sgn === 1 ? bar.low <= stop : bar.high >= stop;
              const hitT1 = sgn === 1 ? bar.high >= t1 : bar.low <= t1;
              if (hitStop) { exitPx = stop; kind = 'STOP'; break; }
              if (hitT1) { half = true; stop = entry; continue; }
            } else {
              const hitStop = sgn === 1 ? bar.low <= stop : bar.high >= stop;
              const hitT2 = sgn === 1 ? bar.high >= t2 : bar.low <= t2;
              if (hitStop) { exitPx = stop; kind = 'BE_STOP'; break; }
              if (hitT2) { exitPx = t2; kind = 'T2'; break; }
            }
          }
          const gross = half
            ? 0.5 * (sgn * (t1 - entry) / entry) + 0.5 * (sgn * (exitPx - entry) / entry)
            : sgn * (exitPx - entry) / entry;
          results.split50.push({ symbol, i, exitKind: kind, grossPct: gross * 100, netPct: gross * 100 - costBps / 100, t: rows[i].time });
        }
      }
      i = end; // 청산까지 재진입 금지(비중복)
    }
  }
  const summarize = (trades) => {
    if (!trades.length) return { n: 0 };
    const nets = trades.map((t) => t.netPct);
    const m = mean(nets);
    const sd = trades.length > 1 ? Math.sqrt(nets.reduce((s, v) => s + (v - m) ** 2, 0) / (trades.length - 1)) : 0;
    const wins = nets.filter((v) => v > 0); const losses = nets.filter((v) => v <= 0);
    const grossWin = wins.reduce((s, v) => s + v, 0); const grossLoss = Math.abs(losses.reduce((s, v) => s + v, 0));
    const byDay = new Map();
    for (const t of trades) { const d = Math.floor((t.t + 9 * 3600 * 1000) / 86400_000); const g = byDay.get(d) || { s: 0, n: 0 }; g.s += t.netPct; g.n += 1; byDay.set(d, g); }
    const dayMeans = [...byDay.values()].map((g) => g.s / g.n);
    return {
      n: trades.length, winRatePct: 100 * wins.length / trades.length, meanNetPct: m,
      medianNetPct: [...nets].sort((a, b) => a - b)[Math.floor(nets.length / 2)],
      t: sd > 0 ? m / (sd / Math.sqrt(nets.length)) : NaN,
      profitFactor: grossLoss > 0 ? grossWin / grossLoss : NaN,
      symbols: new Set(trades.map((t) => t.symbol)).size,
      posDayShare: dayMeans.length ? dayMeans.filter((v) => v > 0).length / dayMeans.length : NaN,
      exitKinds: trades.reduce((acc, t) => { acc[t.exitKind] = (acc[t.exitKind] || 0) + 1; return acc; }, {}),
    };
  };
  return { base: summarize(results.base), split50: summarize(results.split50) };
}

/* ── 메인 ─────────────────────────────────────────────── */
async function main() {
  const started = Date.now();
  const costs = loadCosts();
  const buckets = loadUniverse();
  mkdirSync(OUT_DIR, { recursive: true });
  const laneResults = [];
  const simResults = [];
  for (const cfg of LANES) {
    const key = `${cfg.lane}:${cfg.tf}`;
    const series = buckets.get(key) ?? [];
    if (!series.length) { laneResults.push({ lane: cfg.lane, timeframe: cfg.tf, note: 'DATA_UNAVAILABLE' }); continue; }
    const costBps = costs.costBps[key];
    const horizonBars = HORIZON[cfg.tf];
    // 시간 분할: 레인 전체 바 시각의 60분위
    const times = [];
    for (const s of series) for (let i = START_BAR; i < s.rows.length - (horizonBars + 1); i += 1) times.push(s.rows[i].time);
    times.sort((a, b) => a - b);
    const splitT = times[Math.floor(times.length * TRAIN_FRAC)];
    for (const side of ['LONG', 'SHORT']) {
      const t0 = Date.now();
      const res = analyzeLaneSide({ key: `${key}:${side}`, lane: cfg.lane, tf: cfg.tf, side, horizonBars, costBps, series, splitT });
      const secs = ((Date.now() - t0) / 1000).toFixed(1);
      console.log(`[combo] ${key} ${side} bars=${res.universe?.bars ?? 0} trials=${res.trials?.total ?? 0} passed=${res.passedCount ?? 0} (${secs}s)`);
      // 생존 조합 상위 3개는 현실 청산 시뮬레이션
      const topForSim = (res._passedRaw ?? []).slice(0, 3);
      for (const cand of topForSim) {
        const sim = simulateExits(cand, { parts: res._seriesParts, horizonBars, costBps });
        simResults.push({ lane: cfg.lane, timeframe: cfg.tf, side, id: cand.id, conditions: cand.conditions, exitBase: sim.base, exitSplit50: sim.split50 });
      }
      delete res._passedRaw; delete res._symNames; delete res._fwdNet; delete res._symId; delete res._dayId; delete res._barTime; delete res._splitT; delete res._seriesParts; delete res._horizonBars; delete res._costBps;
      laneResults.push(res);
    }
  }
  const out = {
    schemaVersion: 'indicator-combo-study-v1',
    generatedAt: new Date().toISOString(),
    elapsedSec: Math.round((Date.now() - started) / 1000),
    method: {
      data: '/opt/stock-app/data/ml/indicator-research',
      entry: 'i번째 완료봉까지 지표 계산 → i+1 시가 진입, i+1+horizon 시가 청산(고정지평)',
      horizonBars: HORIZON,
      trainFraction: TRAIN_FRAC,
      trainSelectionOnly: true,
      costTable: { path: COST_PATH, sha256: costs.sha256, modelVersion: costs.modelVersion, approved: costs.approved, costBps: costs.costBps },
      gates: {
        minTrainN: MIN_TRAIN_N, minOosN: MIN_OOS_N, trainT: 2.0, oosT: 1.2,
        halvesPositive: 'train/OOS 각 전·후반 모두 양수',
        excessVsBaseline: 'train/OOS 전·후반 모두 같은 기간·방향 기준선 초과',
        symbols: 'train≥6, OOS≥5, OOS 양수종목 비율≥0.4',
        posDayShare: 'train·OOS 각 ≥0.5', lodo: 'train·OOS 각 하루 제외 최솟값>0',
        multipleTesting: 'p(양측)×가족(레인:시간봉:방향) 시도 수 < 0.05 (보수적 Bonferroni 상한)',
      },
      exitSimulation: 'TP1 1.5R/손절 1.25ATR(최소 0.8%)/시간청산, base 와 split50(TP1 절반 후 본전스톱+TP2 2.2R) 각각. 청산까지 재진입 금지.',
      limitations: [
        '지표 계산은 표준 정의를 우리 코드로 재구현한 근사치(QQE·Klinger·EOM 등 일부 단순화).',
        '일봉/시간봉 캔들 캐시에 생존편향이 있을 수 있음(현재 유니버스 기준).',
        '비용은 승인 비용표 기본값이며 체결 슬리피지 실측이 아니다.',
        '기준선 대비 초과를 요구했으나 강세장·특정 기간 편중은 남을 수 있다.',
        '자동 채택 아님 — 후보 목록이며 스캐너 편입 전 별도 검증 필요.',
      ],
    },
    executionAuthority: 'NONE',
    profitabilityClaimAllowed: false,
    results: laneResults,
    exitSimulation: simResults,
  };
  writeFileSync(OUT_JSON, JSON.stringify(out, null, 1));
  writeMarkdown(out);
  console.log(`[combo] done in ${out.elapsedSec}s -> ${OUT_JSON}`);
}

function writeMarkdown(out) {
  const L = [];
  L.push('# 4시장 지표 조합 탐색 연구 (2026-12-26)');
  L.push('');
  L.push('## 방법');
  L.push('- 데이터: `/opt/stock-app/data/ml/indicator-research` 실캔들 (FUTURES/SPOT 4H·60m, US/KR 1D·60m).');
  L.push('- 지표: 거래량 RSI·OBV·MFI·CMF·차이킨·Force Index·EOM·VWMA·PVT·Klinger·상하락 거래량비·가격-거래량 상관 + RSI·스토캐스틱(R)·MACD·CCI·%R·ROC·TRIX·Awesome·Ultimate·Fisher·KST·DPO·웨이브트렌드·QQE·SuperTrend·PSAR·일목균형표·HullMA·ADX·Aroon·Vortex·효율지수·회귀·스퀴즈모멘텀·볼린저·켈트너·돈치안 등.');
  L.push('- 진입/청산: i 완료봉 신호 → i+1 시가 진입, 고정지평(4H/60m=6봉, 1D=5봉) 시가 청산. 비용은 승인 비용표 왕복 bp 차감.');
  L.push(`- 비용표: \`${out.method.costTable.path}\` sha256 \`${out.method.costTable.sha256}\` 승인확인=${out.method.costTable.approved} (FUTURES 12bp, SPOT 20bp, KR 33bp, US 6bp).`);
  L.push('- 선택은 전반 60%(train)에서만. 후반 40%(OOS)와 기준선(같은 기간·방향 전 봉 진입) 대비 초과, H1/H2, 종목·일자 분산, LODO, 다중검정(Bonferroni 상한) 전부 통과해야 "통과"로 표기.');
  L.push('- 자동 채택·주문 권한 없음(executionAuthority NONE).');
  L.push('');
  L.push('## 요약 (레인·시간봉·방향별)');
  L.push('| 레인 | TF | 방향 | 종목 | 바 수 | 시도 수(원자+쌍+삼중) | 통과 | 기준선 net%(train/OOS) |');
  L.push('|---|---|---|---|---|---|---|---|');
  for (const r of out.results) {
    if (r.note) { L.push(`| ${r.lane} | ${r.timeframe} | - | - | - | - | ${r.note} | - |`); continue; }
    L.push(`| ${r.lane} | ${r.timeframe} | ${r.side} | ${r.universe.symbols} | ${r.universe.bars} | ${r.trials.total} (${r.trials.atoms}+${r.trials.pairs}+${r.trials.triples}) | ${r.passedCount} | ${fmt(r.baseline.train * 100)} / ${fmt(r.baseline.oos * 100)} |`);
  }
  L.push('');
  L.push('## 통과 조합 (효과 순)');
  for (const r of out.results) {
    if (r.note) continue;
    L.push('');
    L.push(`### ${r.lane} ${r.timeframe} ${r.side} (통과 ${r.passedCount}, 후보검증 ${r.nearCount})`);
    if (!r.passed.length) { L.push('통과 조합 없음.'); }
    else {
      L.push('| # | 조건 조합 | train n/net%/t | OOS n/net%/t | OOS excess H1/H2% | OOS 양수종목/일자 | LODO train/OOS | pAdj |');
      L.push('|---|---|---|---|---|---|---|---|');
      r.passed.forEach((c, idx) => {
        L.push(`| ${idx + 1} | ${c.conditions.join(' + ')} | ${c.train.n} / ${fmt(c.train.mean * 100)} / ${fmt(c.train.t, 2)} | ${c.oos.n} / ${fmt(c.oos.mean * 100)} / ${fmt(c.oos.t, 2)} | ${fmt(c.oos.excessH1 * 100)} / ${fmt(c.oos.excessH2 * 100)} | ${fmt(c.oos.posSymbolRatio, 2)} / ${fmt(c.oos.posDayShare, 2)} | ${fmt(c.train.lodoMin * 100)} / ${fmt(c.oos.lodoMin * 100)} | ${c.pAdj.toExponential(1)} |`);
      });
    }
    if (r.atomTop.length) {
      L.push('');
      L.push('상위 단일 조건(train t): ' + r.atomTop.slice(0, 5).map((a) => `${a.desc} (n=${a.train.n}, ${fmt(a.train.mean * 100)}%, t=${fmt(a.train.t, 2)})`).join(' · '));
    }
  }
  L.push('');
  L.push('## 현실 청산 시뮬레이션 (통과 상위 조합)');
  if (!out.exitSimulation.length) L.push('시뮬레이션 대상 없음.');
  else {
    L.push('| 레인 | TF | 방향 | 조건 | base n/승률%/net%/PF | split50 n/승률%/net%/PF |');
    L.push('|---|---|---|---|---|---|');
    for (const s of out.exitSimulation) {
      const b = s.exitBase, p = s.exitSplit50;
      L.push(`| ${s.lane} | ${s.timeframe} | ${s.side} | ${s.conditions.join(' + ')} | ${b.n}/${fmt(b.winRatePct, 1)}/${fmt(b.meanNetPct)}/${fmt(b.profitFactor, 2)} | ${p.n}/${fmt(p.winRatePct, 1)}/${fmt(p.meanNetPct)}/${fmt(p.profitFactor, 2)} |`);
    }
  }
  L.push('');
  L.push('## 한계');
  for (const l of out.method.limitations) L.push(`- ${l}`);
  L.push('');
  writeFileSync(OUT_MD, L.join('\n'));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error('[combo] FAILED', err); process.exit(1); });
}
