#!/usr/bin/env node
/**
 * 4시장 자동 백테스터·탐색기 (2026-12-23)
 *
 * 입력: /opt/stock-app/data/ml/indicator-research 캔들 캐시 (FUTURES 4H · SPOT 4H · US 1D · KR 1D)
 * 원칙:
 *  - 완료봉 신호 → 다음 봉 시가 진입, 같은 봉 손절/목표 겹치면 손절 우선(보수)
 *  - 손절 1.25 ATR(최소 0.8%), 목표1 1.5R·목표2 2.2R, 지평 도달 시 종가 시간청산
 *  - 비용 왕복(bp): FUTURES 12 · US 7 · KR 30 · SPOT 20 (비용 후 순손익만 사용)
 *  - 자동 채택 없음: 게이트 통과분만 후보 목록(candidates)에 기록하고, 폐기 사유도 함께 남긴다.
 *  - 데이터 없는 레인은 지어내지 않고 DATA_UNAVAILABLE로 기록한다.
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = '/opt/stock-app/data/ml/indicator-research';
const OUT = process.env.AUTO_QUANT_OUT || '/opt/stock-app/data/ml/auto-quant/candidates.json';
const GATES = Object.freeze({
  minSamples: 300, minMeanNetPct: 0, minT: 2, minLodoPct: 0, minPosDayPct: 50, minPosSymbolRatio: 0.4,
});
export const COST_BPS = Object.freeze({ FUTURES: 12, US: 7, KR: 30, SPOT: 20 });

function emaSeries(c, n) { const out = new Array(c.length).fill(NaN); if (c.length < n) return out; const a = 2 / (n + 1); let s = 0; for (let i = 0; i < n; i++) s += c[i]; let v = s / n; out[n - 1] = v; for (let i = n; i < c.length; i++) { v = c[i] * a + v * (1 - a); out[i] = v; } return out; }
function rsiSeries(c) { const out = new Array(c.length).fill(NaN); if (c.length < 15) return out; let g = 0, l = 0; for (let i = 1; i <= 14; i++) { const d = c[i] - c[i - 1]; g += Math.max(d, 0); l += Math.max(-d, 0); } let ag = g / 14, al = l / 14; out[14] = al === 0 ? 100 : 100 - 100 / (1 + ag / al); for (let i = 15; i < c.length; i++) { const d = c[i] - c[i - 1]; ag = (ag * 13 + Math.max(d, 0)) / 14; al = (al * 13 + Math.max(-d, 0)) / 14; out[i] = al === 0 ? 100 : 100 - 100 / (1 + ag / al); } return out; }
function atrSeries(rows, n = 14) { const tr = rows.map((x, i, a) => i === 0 ? x.high - x.low : Math.max(x.high - x.low, Math.abs(x.high - a[i - 1].close), Math.abs(x.low - a[i - 1].close))); const out = new Array(rows.length).fill(NaN); if (rows.length < n) return out; let v = tr.slice(0, n).reduce((a, b) => a + b, 0) / n; out[n - 1] = v; for (let i = n; i < tr.length; i++) { v = (v * (n - 1) + tr[i]) / n; out[i] = v; } return out; }
function prep(rows, base = 0) {
  const c = rows.map((x) => x.close), v = rows.map((x) => x.volume);
  const volAvg = [];
  for (let i = 0; i < c.length; i++) { if (i < 20) { volAvg.push(NaN); continue; } let s = 0; for (let k = i - 20; k < i; k++) s += v[k]; volAvg.push(s / 20); }
  return { c, v, volAvg, e20: emaSeries(c, 20), e60: emaSeries(c, 60), e120: emaSeries(c, 120), rsi: rsiSeries(c), atr: atrSeries(rows, 14) };
}
function loadDir(dir, suffix, optional = false) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith(suffix)).map((f) => {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      const list = raw.rows || raw.candles || [];
      const rows = list.map((x) => ({ time: Number(x.time ?? x.openTime ?? x.t), open: Number(x.open), high: Number(x.high), low: Number(x.low), close: Number(x.close), volume: Number(x.volume ?? 0) }))
        .filter((x) => [x.time, x.open, x.high, x.low, x.close].every(Number.isFinite));
      if (rows.length <= 200) return null;
      return { sym: f.replace(suffix, ''), rows, p: prep(rows) };
    } catch { if (!optional) console.warn('[auto-quant] skip', f); return null; }
  }).filter(Boolean);
}

/** 신호 평가: variant base(전량 1.5R 익절) | split50(1.5R 50% + 본전 스톱) */
export function evaluateRule(sets, ruleFn, dirSign, horizonBars, costBps, variant) {
  const out = [];
  for (const { sym, rows, p } of sets) {
    for (let i = 130; i < rows.length - 1; i++) {
      const last = rows[i], prev = rows[i - 1];
      const vr = p.volAvg[i] > 0 ? p.v[i] / p.volAvg[i] : NaN;
      const atr = p.atr[i]; const atrPct = atr / last.close * 100;
      const closePos = (last.high - last.low) > 0 ? (last.close - last.low) / (last.high - last.low) : NaN;
      const barRet = (last.close / prev.close - 1) * 100;
      const extBelow = (p.e20[i] - last.close) / atr;
      const sign = ruleFn({ e20: p.e20[i], e60: p.e60[i], e120: p.e120[i], rsi: p.rsi[i], atrPct, vr, closePos, barRet, extBelow, close: last.close });
      if (sign !== dirSign) continue;
      const entry = rows[i + 1].open; if (!(entry > 0)) continue;
      const risk = Math.max(atr * 1.25, entry * 0.008); if (!(risk > 0)) continue;
      const sgn = sign === 'LONG' ? 1 : -1;
      const stopP0 = entry - sgn * risk;
      const t1P = entry + sgn * risk * 1.5, t2P = entry + sgn * risk * 2.2;
      const end = Math.min(rows.length - 1, i + horizonBars);
      const pct = (px) => sgn * (px - entry) / entry * 100;
      let netPct = null, kind = 'TO';
      if (variant === 'base') {
        let exitPx = rows[end].close;
        for (let b = i + 1; b <= end; b++) {
          const bar = rows[b];
          const hs = sign === 'LONG' ? bar.low <= stopP0 : bar.high >= stopP0;
          const h1 = sign === 'LONG' ? bar.high >= t1P : bar.low <= t1P;
          if (hs) { exitPx = stopP0; kind = 'STOP'; break; }
          if (h1) { exitPx = t1P; kind = 'T1'; break; }
        }
        netPct = pct(exitPx);
      } else {
        let stopP = stopP0, halfDone = false, exitPx = rows[end].close, exitKind = 'TO';
        for (let b = i + 1; b <= end; b++) {
          const bar = rows[b];
          const hs = sign === 'LONG' ? bar.low <= stopP : bar.high >= stopP;
          const ht2 = sign === 'LONG' ? bar.high >= t2P : bar.low <= t2P;
          const ht1 = sign === 'LONG' ? bar.high >= t1P : bar.low <= t1P;
          if (!halfDone && hs && ht1) { exitPx = stopP; exitKind = 'STOP'; break; }
          if (hs) { exitPx = stopP; exitKind = halfDone ? 'BE' : 'STOP'; break; }
          if (ht2) { exitPx = t2P; exitKind = 'T2'; break; }
          if (!halfDone && ht1) { halfDone = true; stopP = entry; }
        }
        netPct = halfDone ? 0.5 * pct(t1P) + 0.5 * pct(exitPx) : pct(exitPx);
        kind = halfDone ? `SPLIT-${exitKind}` : exitKind;
      }
      out.push({ sym, t: rows[i].time, net: netPct - costBps / 100, kind });
    }
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

function stat(tr) {
  if (!tr.length) return { n: 0, mean: 0, t: 0, win: 0 };
  const n = tr.length; const nets = tr.map((x) => x.net);
  const mean = nets.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(nets.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1) || 0);
  return { n, mean, t: sd > 0 ? mean / (sd / Math.sqrt(n)) : 0, win: nets.filter((x) => x > 0).length / n * 100 };
}
function lodo(tr) {
  const byDay = new Map();
  for (const x of tr) { const d = new Date(x.t).toISOString().slice(0, 10); (byDay.get(d) || byDay.set(d, []).get(d)).push(x.net); }
  const dm = [...byDay.values()].map((v) => v.reduce((a, b) => a + b, 0) / v.length);
  const tot = dm.reduce((a, b) => a + b, 0);
  return dm.length > 1 ? Math.min(...dm.map((_, k) => (tot - dm[k]) / (dm.length - 1))) : NaN;
}
function posDayPct(tr) {
  const byDay = new Map();
  for (const x of tr) { const d = new Date(x.t).toISOString().slice(0, 10); (byDay.get(d) || byDay.set(d, []).get(d)).push(x.net); }
  const dm = [...byDay.values()].map((v) => v.reduce((a, b) => a + b, 0) / v.length);
  return dm.length ? dm.filter((x) => x > 0).length / dm.length * 100 : 0;
}
function posSymbolRatio(tr) {
  const bySym = new Map();
  for (const x of tr) { (bySym.get(x.sym) || bySym.set(x.sym, []).get(x.sym)).push(x.net); }
  if (!bySym.size) return 0;
  const ok = [...bySym.values()].filter((v) => v.reduce((a, b) => a + b, 0) > 0).length;
  return ok / bySym.size;
}

export function evaluateAndGate(tr) {
  const a = stat(tr);
  const mid = Math.floor(tr.length / 2);
  const H1 = stat(tr.slice(0, mid)), H2 = stat(tr.slice(mid));
  const lodoPct = lodo(tr), posDay = posDayPct(tr), posSym = posSymbolRatio(tr);
  const rejectReasons = [];
  if (a.n < GATES.minSamples) rejectReasons.push(`SAMPLES_LT_${GATES.minSamples}`);
  if (!(a.mean > GATES.minMeanNetPct)) rejectReasons.push('MEAN_NOT_POSITIVE_AFTER_COST');
  if (!(a.t >= GATES.minT)) rejectReasons.push(`T_LT_${GATES.minT}`);
  if (!(lodoPct > GATES.minLodoPct)) rejectReasons.push('LODO_NOT_POSITIVE');
  if (!(H1.mean > 0 && H2.mean > 0)) rejectReasons.push('H1_OR_H2_NOT_POSITIVE');
  if (!(posDay >= GATES.minPosDayPct)) rejectReasons.push(`POS_DAY_LT_${GATES.minPosDayPct}`);
  if (!(posSym >= GATES.minPosSymbolRatio)) rejectReasons.push(`POS_SYMBOL_RATIO_LT_${GATES.minPosSymbolRatio}`);
  return {
    pass: rejectReasons.length === 0, rejectReasons,
    n: a.n, meanNetPct: Number(a.mean.toFixed(4)), t: Number(a.t.toFixed(2)), winRatePct: Number(a.win.toFixed(1)),
    lodoPct: Number.isFinite(lodoPct) ? Number(lodoPct.toFixed(4)) : null,
    h1MeanPct: Number(H1.mean.toFixed(4)), h2MeanPct: Number(H2.mean.toFixed(4)),
    posDayPct: Number(posDay.toFixed(1)), posSymbolRatio: Number(posSym.toFixed(2)),
    symbols: new Set(tr.map((x) => x.sym)).size,
  };
}

const LANES = [
  {
    lane: 'FUTURES', timeframe: '4H', horizonBars: 6, horizonHours: 24, variantDefault: 'split50',
    sets: () => loadDir(path.join(ROOT, 'candles'), '_4H.json').filter((s) => s.sym.startsWith('futures_')),
    rules: [
      { id: 'FUTURES_4H_PULLBACK', direction: 'LONG', variant: 'split50', fn: (x) => (x.e20 > x.e60 && x.close <= x.e20 && x.rsi >= 40 && x.rsi <= 55 && x.atrPct > 4 && x.vr >= 0.5 && x.closePos >= 0.3) ? 'LONG' : null },
      { id: 'FUTURES_4H_BEAR_TREND_SHORT', direction: 'SHORT', variant: 'split50', fn: (x) => (x.e20 < x.e60 && x.e60 < x.e120 && x.vr >= 1.2 && x.rsi >= 40 && x.extBelow < 1.5 && x.barRet <= 2) ? 'SHORT' : null },
    ],
  },
  {
    lane: 'US', timeframe: '1D', horizonBars: 5, horizonHours: 120, variantDefault: 'base',
    sets: () => loadDir(path.join(ROOT, 'candles-stocks', 'US'), '_1D.json'),
    rules: [
      { id: 'US_1D_OVERSOLD_BOUNCE', direction: 'LONG', variant: 'base', fn: (x) => (x.rsi < 25) ? 'LONG' : null },
      { id: 'US_1D_BULL_VOLUME', direction: 'LONG', variant: 'split50', fn: (x) => (x.e20 > x.e60 && x.e60 > x.e120 && x.vr >= 1.5 && ((x.close - x.e20) / (x.atrPct / 100 * x.close)) < 4) ? 'LONG' : null },
    ],
  },
  {
    lane: 'KR', timeframe: '1D', horizonBars: 5, horizonHours: 120, variantDefault: 'base',
    sets: () => loadDir(path.join(ROOT, 'candles-stocks', 'KR'), '_1D.json'),
    rules: [
      { id: 'KR_1D_OVERSOLD_BOUNCE_CANDIDATE', direction: 'LONG', variant: 'base', fn: (x) => (x.rsi < 25) ? 'LONG' : null },
      { id: 'KR_1D_BULL_VOLUME_CANDIDATE', direction: 'LONG', variant: 'split50', fn: (x) => (x.e20 > x.e60 && x.e60 > x.e120 && x.vr >= 1.5 && ((x.close - x.e20) / (x.atrPct / 100 * x.close)) < 4) ? 'LONG' : null },
    ],
  },
  {
    lane: 'SPOT', timeframe: '4H', horizonBars: 6, horizonHours: 24, variantDefault: 'split50',
    sets: () => loadDir(path.join(ROOT, 'candles'), '_4H.json').filter((s) => s.sym.startsWith('spot_')),
    rules: [
      { id: 'SPOT_4H_PULLBACK_CANDIDATE', direction: 'LONG', variant: 'split50', fn: (x) => (x.e20 > x.e60 && x.close <= x.e20 && x.rsi >= 40 && x.rsi <= 55 && x.atrPct > 4 && x.vr >= 0.5 && x.closePos >= 0.3) ? 'LONG' : null },
      { id: 'SPOT_4H_BEAR_SHORT_CANDIDATE', direction: 'SHORT', variant: 'split50', fn: (x) => (x.e20 < x.e60 && x.e60 < x.e120 && x.vr >= 1.2 && x.rsi >= 40 && x.extBelow < 1.5 && x.barRet <= 2) ? 'SHORT' : null },
    ],
  },
];

function main() {
  const generatedAt = new Date().toISOString();
  const output = { generatedAt, researchOnly: true, executionAuthority: 'NONE', gates: GATES, costBps: COST_BPS, lanes: {}, candidates: [], rejected: [] };
  for (const lane of LANES) {
    let sets = [];
    try { sets = lane.sets(); } catch { sets = []; }
    const laneOut = { timeframe: lane.timeframe, horizonBars: lane.horizonBars, horizonHours: lane.horizonHours, symbols: sets.length, costBps: COST_BPS[lane.lane], rules: [] };
    if (!sets.length) {
      laneOut.status = 'DATA_UNAVAILABLE';
      output.lanes[lane.lane] = laneOut;
      console.log(`[auto-quant] ${lane.lane} DATA_UNAVAILABLE`);
      continue;
    }
    laneOut.status = 'EVALUATED';
    for (const rule of lane.rules) {
      const tr = evaluateRule(sets, rule.fn, rule.direction, lane.horizonBars, COST_BPS[lane.lane], rule.variant);
      const g = evaluateAndGate(tr);
      const row = { lane: lane.lane, timeframe: lane.timeframe, ruleId: rule.id, direction: rule.direction, exitRule: rule.variant,
        horizonHours: lane.horizonHours, costBps: COST_BPS[lane.lane], ...g };
      laneOut.rules.push(row);
      if (g.pass) output.candidates.push(row); else output.rejected.push(row);
      console.log(`[auto-quant] ${row.ruleId} ${g.pass ? 'CANDIDATE' : 'REJECT'} n=${g.n} net=${g.meanNetPct}% t=${g.t} LODO=${g.lodoPct} H1=${g.h1MeanPct} H2=${g.h2MeanPct} ${g.rejectReasons.join(',')}`);
    }
    output.lanes[lane.lane] = laneOut;
  }
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(output, null, 2) + '\n');
  console.log(`[auto-quant] wrote ${OUT} candidates=${output.candidates.length} rejected=${output.rejected.length}`);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
