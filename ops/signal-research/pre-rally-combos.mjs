#!/usr/bin/env node
/**
 * MARKET-WIDE PRE-RALLY DISCOVERY — 보고서 B: 특징 조합(2개·3개) + 다중검정 보정 + 시장 국면 분해
 *
 * 원칙:
 *  - pre-rally-events.mjs 의 지표·마스크·분할 로직을 그대로 재사용한다(중복 계산 로직 없음).
 *  - 조합 후보는 "사전에 전수 열거"한다(핵심 원자 16개 중 2개: 120, 3개: 560 = 680개). 사후에 고른 조합이 아니다.
 *  - 순위는 TRAIN lift 로만 매기고 VAL/OOS 는 검증 전용. 표본 부족은 INSUFFICIENT_DATA.
 *  - 다중검정: 시장×정의별 가족(원자 16~20 + 조합 680) 전체에 대해 Bonferroni 와 BH-FDR q값을 계산한다.
 *  - 국면 분해: 날짜별 시장 중위수 20봉 수익률로 UP(>+2%) / FLAT / DOWN(<-2%) 을 나눠 조건 성과를 기록한다.
 *  - 실행권한 없음. 읽기 전용.
 *
 * 실행: node ops/signal-research/pre-rally-combos.mjs [--market=KR|US|SPOT|FUTURES]
 * 출력: data/pre-rally-study/combos-<MARKET>.json
 */
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { MARKETS, ATOMS, loadCosts, buildIndicators, pass1, computeMask, rollingMax, rollingMin, finite } from './pre-rally-events.mjs';

const ROOT = '/root/seungjae20260713';
const IN_DIR = path.join(ROOT, 'data/pre-rally-study');
const FUNDING_DIR = '/opt/stock-app/data/ml/bybit-deriv/funding-long';

/* ── 조합 목록(핵심 원자 16개 중 2개·3개 전수) ─────────────── */
const CORE = 16;
const PAIRS = [], TRIPLES = [];
for (let a = 0; a < CORE; a++) for (let b = a + 1; b < CORE; b++) PAIRS.push([a, b]);
for (let a = 0; a < CORE; a++) for (let b = a + 1; b < CORE; b++) for (let c = b + 1; c < CORE; c++) TRIPLES.push([a, b, c]);
const COMBOS = [...PAIRS, ...TRIPLES].map((idxs, i) => ({
  id: i, kind: idxs.length === 2 ? 'pair' : 'triple', idxs, name: idxs.map((x) => ATOMS[x].name).join('+'),
}));
const NC = COMBOS.length; // 680
const comboIdByKey = new Map(COMBOS.map((c) => [c.idxs.join('|'), c.id]));
// 마스크(16비트) → 조합 id 목록 캐시
const maskComboCache = new Map();
function combosOfMask(m) {
  let c = maskComboCache.get(m);
  if (c) return c;
  const bits = [];
  let x = m;
  while (x) { const lb = x & -x; bits.push(31 - Math.clz32(lb)); x ^= lb; }
  const out = [];
  for (let i = 0; i < bits.length; i++) {
    for (let j = i + 1; j < bits.length; j++) {
      out.push(comboIdByKey.get(`${bits[i]}|${bits[j]}`));
      for (let k = j + 1; k < bits.length; k++) out.push(comboIdByKey.get(`${bits[i]}|${bits[j]}|${bits[k]}`));
    }
  }
  const arr = Int32Array.from(out.filter((v) => v !== undefined));
  maskComboCache.set(m, arr);
  return arr;
}

/* ── 정규분포 CDF(양측 p값용) ─────────────────────────────── */
function normCdf(x) {
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989422804014327 * Math.exp(-x * x / 2);
  const p = d * t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x >= 0 ? 1 - p : p;
}
const pOfT = (t) => (t == null ? null : Math.max(1e-300, 2 * (1 - normCdf(Math.abs(t)))));
function bhFdr(pvals) {
  const m = pvals.length;
  const idx = pvals.map((p, i) => ({ p, i })).filter((x) => x.p != null).sort((a, b) => a.p - b.p);
  const q = new Array(m).fill(null);
  let prev = 1;
  for (let k = idx.length - 1; k >= 0; k--) {
    const val = Math.min(prev, idx[k].p * m / (k + 1));
    prev = val; q[idx[k].i] = val;
  }
  return q;
}

function loadFunding() {
  const map = new Map();
  try {
    for (const ff of readdirSync(FUNDING_DIR)) {
      if (!ff.endsWith('.json')) continue;
      const j = JSON.parse(readFileSync(path.join(FUNDING_DIR, ff), 'utf8'));
      const rowsF = Array.isArray(j.rows) ? j.rows.filter((r) => Array.isArray(r) && finite(+r[0]) && finite(+r[1])) : [];
      if (rowsF.length < 200) continue;
      const ts = new Float64Array(rowsF.length), rt = new Float64Array(rowsF.length);
      const ps = new Float64Array(rowsF.length + 1), ps2 = new Float64Array(rowsF.length + 1);
      for (let k = 0; k < rowsF.length; k++) { ts[k] = +rowsF[k][0]; rt[k] = +rowsF[k][1]; ps[k + 1] = ps[k] + rt[k]; ps2[k + 1] = ps2[k] + rt[k] * rt[k]; }
      map.set(j.symbol || ff.replace(/\.json$/, ''), { n: rowsF.length, ts, rt, ps, ps2 });
    }
  } catch { return null; }
  return map;
}

const r2 = (x) => (finite(x) ? Math.round(x * 1e4) / 1e4 : null);
const r4 = (x) => (finite(x) ? Math.round(x * 1e5) / 1e5 : null);
const REGIMES = ['DOWN', 'FLAT', 'UP'];

function runMarket(name) {
  const mkt = MARKETS[name];
  const costs = loadCosts();
  const bps = costs.table?.markets?.[mkt.costKey]?.roundTripBps;
  if (!finite(bps)) throw new Error(`COST_MISSING:${mkt.costKey}`);
  const meta = pass1(mkt);
  const numDates = meta.dates.length;
  const funding = name === 'FUTURES' ? loadFunding() : null;

  // 날짜별 국면(시장 중위수 20봉 수익률 기준)
  const regimeOfDate = new Uint8Array(numDates);
  meta.dates.forEach((d, i) => {
    const m = meta.med.get(d) ?? 0;
    regimeOfDate[i] = m > 0.02 ? 2 : m < -0.02 ? 0 : 1;
  });

  // 누적기
  const mkAcc = () => ({
    cN: [0, 1, 2].map(() => new Float64Array(NC)),
    cH: [0, 1, 2].map(() => new Float64Array(NC)),
    cRet: [0, 1, 2].map(() => new Float64Array(NC)),
    cMfe: [0, 1, 2].map(() => new Float64Array(NC)),
    cMae: [0, 1, 2].map(() => new Float64Array(NC)),
    dc: [0, 1, 2].map(() => new Int32Array(numDates * NC)),
    dch: [0, 1, 2].map(() => new Int32Array(numDates * NC)),
    base: [0, 1, 2].map(() => ({ n: 0, hits: 0, sumRet: 0 })),
    db: [0, 1, 2].map(() => new Int32Array(numDates * 2)),
    // 국면별: 원자 16 + 조합 680
    regBase: Array.from({ length: 3 }, () => [0, 1, 2].map(() => ({ n: 0, hits: 0, sumRet: 0 }))),
    regAtom: Array.from({ length: CORE }, () => Array.from({ length: 3 }, () => [0, 1, 2].map(() => ({ n: 0, hits: 0, sumRet: 0 })))),
    regCombo: Array.from({ length: NC }, () => Array.from({ length: 3 }, () => [0, 1, 2].map(() => ({ n: 0, hits: 0, sumRet: 0 })))),
  });
  const accs = {};
  for (const d of mkt.defs) accs[d.name] = mkAcc();

  let processed = 0;
  for (const f of meta.files) {
    let rows;
    try { rows = JSON.parse(readFileSync(path.join(mkt.dir, f), 'utf8')).rows; } catch { continue; }
    if (!Array.isArray(rows) || rows.length < 150) continue;
    const ind = buildIndicators(rows);
    const n = ind.n;
    const fund = funding ? funding.get(f.replace(mkt.suffix, '')) : null;
    const mask = computeMask(ind, meta.med, fund);
    const dIdx = new Int32Array(n).fill(-1);
    const segArr = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const di = meta.dateIndex.get(Math.floor(ind.t[i] / 86400000));
      if (di === undefined) continue;
      dIdx[i] = di; segArr[i] = meta.segOf[di];
    }
    for (const def of mkt.defs) {
      const acc = accs[def.name];
      const h = def.h;
      const fmax = rollingMax(ind.h, h), fmin = rollingMin(ind.l, h);
      for (let i = 61; i + h < n; i++) {
        if (dIdx[i] < 0) continue;
        const entry = ind.o[i + 1], exit = ind.c[i + h];
        if (!(entry > 0) || !(exit > 0)) continue;
        const ret = exit / entry - 1;
        const y = ret >= def.thr ? 1 : 0;
        const mfe = fmax[i + h] / entry - 1, mae = fmin[i + h] / entry - 1;
        const seg = segArr[i], di = dIdx[i], reg = regimeOfDate[di];
        const b = acc.base[seg]; b.n++; b.hits += y; b.sumRet += ret;
        acc.db[seg][di * 2]++; acc.db[seg][di * 2 + 1] += y;
        const rb = acc.regBase[reg][seg]; rb.n++; rb.hits += y; rb.sumRet += ret;
        const m16 = mask[i] & 0xffff;
        let mm = m16;
        while (mm) {
          const lb = mm & -mm; const a = 31 - Math.clz32(lb);
          const ra = acc.regAtom[a][reg][seg]; ra.n++; ra.hits += y; ra.sumRet += ret;
          mm ^= lb;
        }
        if (!m16) continue;
        const cs = combosOfMask(m16);
        for (let k = 0; k < cs.length; k++) {
          const c = cs[k];
          acc.cN[seg][c]++; acc.cH[seg][c] += y; acc.cRet[seg][c] += ret; acc.cMfe[seg][c] += mfe; acc.cMae[seg][c] += mae;
          acc.dc[seg][di * NC + c]++; acc.dch[seg][di * NC + c] += y;
          const rc = acc.regCombo[c][reg][seg]; rc.n++; rc.hits += y; rc.sumRet += ret;
        }
      }
    }
    processed++;
  }

  // 원자 결과(기존 events JSON)와 합쳐 다중검정 가족 구성
  const eventsPath = path.join(IN_DIR, `events-${name}.json`);
  const ev = JSON.parse(readFileSync(eventsPath, 'utf8'));
  const segNames = ['TRAIN', 'VAL', 'OOS'];
  const segDates = [[], [], []];
  meta.dates.forEach((d, i) => segDates[meta.segOf[i]].push(i));

  function clusterT(acc, seg, key, minPerDay) {
    // key: {type:'combo', id} 만 사용(원자는 events JSON 값 재사용)
    const { id } = key;
    let sum = 0, sum2 = 0, k = 0;
    for (const di of segDates[seg]) {
      const n = acc.dc[seg][di * NC + id]; if (n < minPerDay) continue;
      const N = acc.db[seg][di * 2]; if (N < 5) continue;
      const diff = acc.dch[seg][di * NC + id] / n - acc.db[seg][di * 2 + 1] / N;
      sum += diff; sum2 += diff * diff; k++;
    }
    if (k < 5) return { t: null, days: k };
    const mean = sum / k;
    const sd = Math.sqrt(Math.max(0, (sum2 - sum * sum / k) / (k - 1)));
    if (!(sd > 0)) return { t: null, days: k };
    return { t: r2(mean / (sd / Math.sqrt(k))), days: k, diffPp: r2(mean * 100) };
  }

  const out = {
    schemaVersion: 'pre-rally-combos-v1', market: name, generatedAt: new Date().toISOString(), executionAuthority: 'NONE',
    data: { symbols: processed, dates: numDates, costBps: bps, costKey: mkt.costKey, costProxy: mkt.costProxy, costSha256: costs.sha256,
      comboSpace: { pairs: PAIRS.length, triples: TRIPLES.length, total: NC },
      familySize: { perDefinition: NC + (name === 'FUTURES' ? 20 : 16), note: '원자(16 또는 20) + 조합 680' },
      regimeRule: '날짜별 시장 중위수 20봉 수익률: > +2% UP / < -2% DOWN / 그 외 FLAT',
      survivorshipBias: '유니버스가 현재 상장 종목 기준(상장폐지 미포함)' },
    definitions: {},
  };

  for (const def of mkt.defs) {
    const acc = accs[def.name];
    const baseRate = [0, 1, 2].map((s) => (acc.base[s].n > 0 ? acc.base[s].hits / acc.base[s].n : null));
    const rowsC = [];
    for (let c = 0; c < NC; c++) {
      const per = {};
      for (let s = 0; s < 3; s++) {
        const n = acc.cN[s][c], hits = acc.cH[s][c];
        const rate = n > 0 ? hits / n : null;
        const ct = clusterT(acc, s, { type: 'combo', id: c }, 3);
        per[segNames[s]] = {
          n, hits, rate: r2(rate), lift: rate != null && baseRate[s] ? r2(rate / baseRate[s]) : null,
          recall: n > 0 && acc.base[s].hits > 0 ? r2(hits / acc.base[s].hits) : null,
          meanRetPct: n > 0 ? r2((acc.cRet[s][c] / n) * 100) : null,
          meanMfePct: n > 0 ? r2((acc.cMfe[s][c] / n) * 100) : null,
          meanMaePct: n > 0 ? r2((acc.cMae[s][c] / n) * 100) : null,
          netAfterCostPct: n > 0 ? r2((acc.cRet[s][c] / n) * 100 - bps / 100) : null,
          clusterT: ct.t, clusterDays: ct.days,
        };
      }
      rowsC.push({ id: c, name: COMBOS[c].name, kind: COMBOS[c].kind, atoms: COMBOS[c].idxs.map((x) => ATOMS[x].name), ...per });
    }

    // 판정 + FDR 가족(원자 + 조합)
    const verdict = (r) => {
      if (r.TRAIN.n < 300) return 'INSUFFICIENT_DATA';
      const trainOk = r.TRAIN.lift >= 1.15 && r.TRAIN.clusterT >= 2;
      const valOk = r.VAL.lift != null && r.VAL.lift >= 1.05;
      const oosOk = r.OOS.lift >= 1.10 && r.OOS.clusterT >= 2;
      if (trainOk && valOk && oosOk) return 'CONSISTENT';
      if (trainOk && !oosOk) return 'TRAIN_ONLY(기각)';
      if (!trainOk) return 'NO_EDGE';
      return 'PARTIAL';
    };
    const evDef = ev.definitions[def.name];
    const family = [
      ...evDef.atoms.map((a) => ({ type: 'atom', name: a.name, TRAIN: a.TRAIN, VAL: a.VAL, OOS: a.OOS, extra: a })),
      ...rowsC.map((c) => ({ type: 'combo', name: c.name, TRAIN: c.TRAIN, VAL: c.VAL, OOS: c.OOS, extra: c })),
    ];
    const pTrain = family.map((x) => pOfT(x.TRAIN.clusterT));
    const qTrain = bhFdr(pTrain);
    family.forEach((x, i) => {
      x.pTrain = r4(pTrain[i]); x.qTrain = r4(qTrain[i]);
      x.bonferroniTrain = pTrain[i] == null ? null : r4(Math.min(1, pTrain[i] * family.length));
      x.verdict = verdict(x);
    });
    // 조합에 판정/FDR 붙이기
    const famByComboName = new Map(family.filter((x) => x.type === 'combo').map((x) => [x.name, x]));
    for (const c of rowsC) {
      const f = famByComboName.get(c.name);
      c.verdict = f.verdict; c.pTrain = f.pTrain; c.qTrain = f.qTrain; c.bonferroniTrain = f.bonferroniTrain;
    }
    rowsC.sort((a, b) => (b.TRAIN.lift ?? 0) - (a.TRAIN.lift ?? 0));

    const consistent = rowsC.filter((c) => c.verdict === 'CONSISTENT');
    const consistentFdr = consistent.filter((c) => c.qTrain != null && c.qTrain < 0.05);
    const top = rowsC.filter((c) => c.TRAIN.n >= 100).slice(0, 40);

    // 국면 분해(원자 16 + CONSISTENT 조합)
    const regimeStats = (fn) => Object.fromEntries(REGIMES.map((rn, ri) => {
      const segObj = {};
      for (let s = 0; s < 3; s++) {
        const st = fn(ri, s);
        const b = acc.regBase[ri][s];
        const nr = b.n > 0 ? b.hits / b.n : null;
        segObj[segNames[s]] = { n: st.n, rate: r2(st.n > 0 ? st.hits / st.n : null),
          baseRate: r2(nr), lift: st.n > 0 && nr ? r2((st.hits / st.n) / nr) : null,
          meanRetPct: st.n > 0 ? r2((st.sumRet / st.n) * 100) : null };
      }
      return [rn, segObj];
    }));
    const regimeAtoms = ATOMS.slice(0, CORE).map((a) => ({ name: a.name, byRegime: regimeStats((ri, s) => acc.regAtom[a.id][ri][s]) }));
    const regimeCombos = consistent.slice(0, 25).map((c) => ({ name: c.name, byRegime: regimeStats((ri, s) => acc.regCombo[c.id][ri][s]) }));

    out.definitions[def.name] = {
      h: def.h, thr: def.thr, costBps: bps,
      base: Object.fromEntries(segNames.map((sn, s) => [sn, { n: acc.base[s].n, hits: acc.base[s].hits, baseRate: r2(baseRate[s]),
        meanRetPct: acc.base[s].n > 0 ? r2((acc.base[s].sumRet / acc.base[s].n) * 100) : null }])),
      testedCombos: NC,
      verdictCounts: rowsC.reduce((m, c) => { m[c.verdict] = (m[c.verdict] ?? 0) + 1; return m; }, {}),
      consistentCount: consistent.length,
      consistentFdrCount: consistentFdr.length,
      topCombos: top,
      consistentCombos: consistent.slice(0, 30),
      fdrExamples: family.filter((x) => x.verdict === 'CONSISTENT').slice(0, 20).map((x) => ({ type: x.type, name: x.name, pTrain: x.pTrain, qTrain: x.qTrain, bonferroniTrain: x.bonferroniTrain })),
      regimeBase: Object.fromEntries(REGIMES.map((rn, ri) => [rn, Object.fromEntries(segNames.map((sn, s) => [sn, { n: acc.regBase[ri][s].n, baseRate: r2(acc.regBase[ri][s].n > 0 ? acc.regBase[ri][s].hits / acc.regBase[ri][s].n : null) }]))])),
      regimeAtoms, regimeCombos,
    };
    console.log(`[${name}/${def.name}] combos CONSISTENT=${consistent.length} (FDR<0.05: ${consistentFdr.length}) verdicts=${JSON.stringify(out.definitions[def.name].verdictCounts)}`);
  }

  mkdirSync(IN_DIR, { recursive: true });
  writeFileSync(path.join(IN_DIR, `combos-${name}.json`), JSON.stringify(out));
  console.log(`[${name}] saved combos-${name}.json (${processed} symbols)`);
}

const arg = process.argv.find((a) => a.startsWith('--market='));
const targets = arg ? [arg.split('=')[1]] : Object.keys(MARKETS);
for (const m of targets) {
  if (!MARKETS[m]) throw new Error(`UNKNOWN_MARKET:${m}`);
  const t0 = Date.now();
  runMarket(m);
  console.log(`[${m}] elapsed ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}
