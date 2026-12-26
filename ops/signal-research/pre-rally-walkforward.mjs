#!/usr/bin/env node
/**
 * MARKET-WIDE PRE-RALLY DISCOVERY — 조합 Walk-Forward 5fold 재선택
 *
 * 규칙:
 *  - 날짜 기준 5등분. fold k 평가는 "fold < k 데이터만"으로 고른 조합만 사용한다(미래 정보 금지).
 *  - 선택 규칙: 직전 누적 lift 최대, 단 직전 누적 표본 n>=300 인 조합만 후보.
 *  - fold k 성과: lift, 평균 미래수익(비용 전), 비용 차감 후, 표본.
 *  - 대조군(poolAvg): 같은 fold에서 "직전 누적 n>=300 인 모든 조합"의 평균 lift — 선택이 무작위 대비 나은지 확인.
 *  - 실행권한 없음. 읽기 전용.
 *
 * 실행: node ops/signal-research/pre-rally-walkforward.mjs [--market=KR]
 * 출력: data/pre-rally-study/wf-<MARKET>.json, docs/reports/market-wide-pre-rally-walkforward-2026-12-26.md
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { MARKETS, ATOMS, loadCosts, buildIndicators, pass1, computeMask, rollingMax, rollingMin, finite } from './pre-rally-events.mjs';

const ROOT = '/root/seungjae20260713';
const IN_DIR = path.join(ROOT, 'data/pre-rally-study');
const OUT_MD = path.join(ROOT, 'docs/reports/market-wide-pre-rally-walkforward-2026-12-26.md');
const PRIMARY = { KR: '5d_10', US: '5d_10', SPOT: '1d_10', FUTURES: '24h_10' };
const CORE = 16;
const COMBOS = [];
for (let a = 0; a < CORE; a++) for (let b = a + 1; b < CORE; b++) { COMBOS.push([a, b]); for (let c = b + 1; c < CORE; c++) COMBOS.push([a, b, c]); }
const NC = COMBOS.length; // 680
const NAMES = COMBOS.map((x) => x.map((i) => ATOMS[i].name).join('+'));
const keyToId = new Map(COMBOS.map((c, i) => [c.join('|'), i]));
const cache = new Map();
function combosOfMask(m) {
  let c = cache.get(m); if (c) return c;
  const bits = []; let x = m; while (x) { const lb = x & -x; bits.push(31 - Math.clz32(lb)); x ^= lb; }
  const out = [];
  for (let i = 0; i < bits.length; i++) for (let j = i + 1; j < bits.length; j++) {
    out.push(keyToId.get(`${bits[i]}|${bits[j]}`));
    for (let k = j + 1; k < bits.length; k++) out.push(keyToId.get(`${bits[i]}|${bits[j]}|${bits[k]}`));
  }
  c = Int32Array.from(out); cache.set(m, c); return c;
}
const r2 = (x) => (finite(x) ? Math.round(x * 1e4) / 1e4 : null);

function run(name) {
  const mkt = MARKETS[name];
  const def = mkt.defs.find((d) => d.name === PRIMARY[name]);
  const costs = loadCosts();
  const bps = costs.table?.markets?.[mkt.costKey]?.roundTripBps;
  const meta = pass1(mkt);
  const numDates = meta.dates.length;
  const foldEdges = Array.from({ length: 6 }, (_, k) => Math.floor((numDates * k) / 5));
  const foldOf = (di) => { for (let k = 0; k < 5; k++) if (di >= foldEdges[k] && di < foldEdges[k + 1]) return k; return 4; };

  const n = new Float64Array(NC * 5), hits = new Float64Array(NC * 5), sumRet = new Float64Array(NC * 5);
  const bN = new Float64Array(5), bH = new Float64Array(5);

  for (const f of meta.files) {
    let rows;
    try { rows = JSON.parse(readFileSync(path.join(mkt.dir, f), 'utf8')).rows; } catch { continue; }
    if (!Array.isArray(rows) || rows.length < 150) continue;
    const ind = buildIndicators(rows);
    const nn = ind.n, h = def.h;
    const mask = computeMask(ind, meta.med, null);
    const fmax = rollingMax(ind.h, h), fmin = rollingMin(ind.l, h);
    for (let i = 61; i + h < nn; i++) {
      const di = meta.dateIndex.get(Math.floor(ind.t[i] / 86400000));
      if (di === undefined) continue;
      const entry = ind.o[i + 1], exit = ind.c[i + h];
      if (!(entry > 0) || !(exit > 0)) continue;
      const ret = exit / entry - 1, y = ret >= def.thr ? 1 : 0;
      const fo = foldOf(di);
      bN[fo]++; bH[fo] += y;
      const m16 = mask[i] & 0xffff;
      if (!m16) continue;
      const cs = combosOfMask(m16);
      for (let k = 0; k < cs.length; k++) {
        const c = cs[k]; const off = c * 5 + fo;
        n[off]++; hits[off] += y; sumRet[off] += ret;
      }
    }
  }

  const folds = [];
  for (let k = 1; k < 5; k++) {
    let best = -1, bestLift = -1;
    const poolLifts = [];
    for (let c = 0; c < NC; c++) {
      let nb = 0, hb = 0, nk = 0, hk = 0, rk = 0;
      for (let j = 0; j < k; j++) { nb += n[c * 5 + j]; hb += hits[c * 5 + j]; }
      nk = n[c * 5 + k]; hk = hits[c * 5 + k]; rk = sumRet[c * 5 + k];
      if (nb < 300) continue;
      let bNb = 0, bHb = 0;
      for (let j = 0; j < k; j++) { bNb += bN[j]; bHb += bH[j]; }
      const liftBefore = (hb / nb) / (bHb / bNb);
      if (liftBefore > bestLift) { bestLift = liftBefore; best = c; }
      if (nk >= 30) poolLifts.push((hk / nk) / (bH[k] / bN[k]));
    }
    if (best < 0) { folds.push({ fold: k, selected: null }); continue; }
    const c = best;
    const nk = n[c * 5 + k], hk = hits[c * 5 + k], rk = sumRet[c * 5 + k];
    folds.push({
      fold: k, dateRangeIdx: [foldEdges[k], foldEdges[k + 1]],
      selected: NAMES[c], priorLift: r2(bestLift),
      n: nk, lift: nk ? r2((hk / nk) / (bH[k] / bN[k])) : null,
      meanRetPct: nk ? r2((rk / nk) * 100) : null,
      netAfterCostPct: nk ? r2((rk / nk) * 100 - bps / 100) : null,
      poolAvgLift: poolLifts.length ? r2(poolLifts.reduce((a, b) => a + b, 0) / poolLifts.length) : null,
    });
  }
  const ev = folds.filter((f) => f.selected && f.n > 0);
  const out = {
    schemaVersion: 'pre-rally-walkforward-v1', market: name, definition: def.name, h: def.h, thr: def.thr,
    generatedAt: new Date().toISOString(), executionAuthority: 'NONE',
    cost: { key: mkt.costKey, bps, proxy: mkt.costProxy, sha256: costs.sha256 },
    folds,
    summary: {
      evaluatedFolds: ev.length,
      meanLift: ev.length ? r2(ev.reduce((s, x) => s + (x.lift ?? 0), 0) / ev.length) : null,
      meanNetAfterCostPct: ev.length ? r2(ev.reduce((s, x) => s + (x.netAfterCostPct ?? 0), 0) / ev.length) : null,
      foldsPositive: ev.filter((x) => (x.netAfterCostPct ?? 0) > 0).length,
      meanPoolAvgLift: ev.length ? r2(ev.reduce((s, x) => s + (x.poolAvgLift ?? 0), 0) / ev.length) : null,
    },
  };
  writeFileSync(path.join(IN_DIR, `wf-${name}.json`), JSON.stringify(out));
  console.log(`[${name}] ${JSON.stringify(out.summary)}`);
  for (const f of folds) console.log(`  fold${f.fold} ${f.selected ?? '-'} priorLift=${f.priorLift} n=${f.n} lift=${f.lift} net=${f.netAfterCostPct} poolAvg=${f.poolAvgLift}`);
}

const req = (process.argv.find((a) => a.startsWith('--market=')) || '').split('=')[1];
for (const m of (req ? [req] : Object.keys(PRIMARY))) run(m);
