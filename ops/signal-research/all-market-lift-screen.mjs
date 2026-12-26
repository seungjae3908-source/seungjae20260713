#!/usr/bin/env node
// 전 종목 라벨 역산(lift) 스크리닝 — 파이프라인 1단계 (연구 전용 · executionAuthority NONE)
// ① 급등/급락 라벨 먼저 정의: 진입 i+1 시가, 지평(1D 5봉·60m/4H 6봉) 내 최대 유리 이탈
//    MFE ≥ +3/+5/+10% (숏은 -3/-5/-8%) → "그때 크게 움직인 봉"을 먼저 표시
// ② 표본 종목에서 모든 원자(기간·설정 스윕 + 문턱값 스윕)의 lift를 계산 → 원자 숏리스트·쌍·삼중 후보 선정
// ③ 전 종목에서 비트셋으로 단일/쌍/삼중의 적중 수·라벨 일치를 train / OOS로 집계
// 사용: node all-market-lift-screen.mjs --lane=KR --tf=1D --side=LONG [--sample=240] [--shortlist=40]
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { computeParamFeatures, PARAM_ATOMS } from './indicator-param-study.mjs';
import { buildThresholdAtoms } from './indicator-threshold-atoms.mjs';

const ROOT = '/root/seungjae20260713';
const CANDLES = '/opt/stock-app/data/ml/indicator-research/candles-all';
const UNIVERSE = path.join(ROOT, 'data/all-market-research/universe.json');
const COST_PATH = path.join(ROOT, 'market-prediction-lab/docs/research-loop/costs.json');
const OUT_DIR = path.join(ROOT, 'data/all-market-research');

const args = process.argv.slice(2);
const arg = (name, def) => { const a = args.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : def; };
const LANE = arg('lane'); const TF = arg('tf'); const SIDE = arg('side', 'LONG');
const SAMPLE_TARGET = Number(arg('sample', 240));
const SHORTLIST = Number(arg('shortlist', 40));
const PAIR_KEEP = Number(arg('pairs', 80));
const PAIR_SAMPLE_TOP = Number(arg('pairTop', 40));
const TRIPLE_CAP = Number(arg('triples', 2000));
const PLAN_OUT = arg('planOut', null);
const PLAN_IN = arg('plan', null);
const SHARD = arg('shard', null); // "i/n"
const OUT_OVERRIDE = arg('out', null);
const HORIZON = { '1D': 5, '60m': 6, '4H': 6 };
const START_BAR = 210;
const TRAIN_FRAC = 0.6;
const finite = Number.isFinite;
const LABELS = SIDE === 'LONG' ? [3, 5, 10] : [3, 5, 8];

/* ── 비용표 ───────────────────────────────────────────── */
const costTable = JSON.parse(readFileSync(COST_PATH, 'utf8'));
const COST_KEY = { 'FUTURES:4H': 'crypto-futures-1h', 'FUTURES:60m': 'crypto-futures-1h', 'SPOT:4H': 'spot-upbit-4h', 'SPOT:60m': 'spot-upbit-4h', 'KR:1D': 'kr-stock-1d', 'KR:60m': 'kr-stock-1h', 'US:1D': 'us-stock-1d', 'US:60m': 'us-stock-1h' };
const costBps = costTable?.markets?.[COST_KEY[`${LANE}:${TF}`]]?.roundTripBps;
if (!finite(costBps)) throw new Error(`COST_MISSING:${LANE}:${TF}`);

/* ── 원자 카탈로그 ────────────────────────────────────── */
const allAtoms = [...PARAM_ATOMS, ...buildThresholdAtoms()].filter((a) => a.side === SIDE);
const seen = new Set(); const atoms = [];
for (const a of allAtoms) { if (seen.has(a.id)) continue; seen.add(a.id); atoms.push(a); }
const atomIdx = new Map(atoms.map((a, i) => [a.id, i]));
console.log(`[lift] ${LANE}:${TF}:${SIDE} atoms=${atoms.length} labels=${LABELS.join('/')} cost=${costBps}bp horizon=${HORIZON[TF]}`);

/* ── 유니버스 ─────────────────────────────────────────── */
const universe = JSON.parse(readFileSync(UNIVERSE, 'utf8'));
const laneRows = universe.lanes[LANE].symbols.filter((s) => existsSync(path.join(CANDLES, LANE, `${s.symbol}_${TF}.json`)));
if (!laneRows.length) throw new Error(`NO_CANDLES:${LANE}:${TF}`);
const symbols = laneRows.map((s) => s.symbol);
console.log(`[lift] universe symbols=${symbols.length}`);

const loadRows = (symbol) => JSON.parse(readFileSync(path.join(CANDLES, LANE, `${symbol}_${TF}.json`), 'utf8')).rows;
function bitCount(x) { x -= (x >> 1) & 0x55555555; x = (x & 0x33333333) + ((x >> 2) & 0x33333333); x = (x + (x >> 4)) & 0x0f0f0f0f; return (x * 0x01010101) >> 24; }
function labelsOf(rows) {
  const h = HORIZON[TF]; const lastI = rows.length - 1 - h - 1; const bars = [];
  for (let i = START_BAR; i <= lastI; i += 1) {
    const entry = rows[i + 1].open; if (!(entry > 0)) continue;
    let best = -Infinity;
    for (let b = i + 1; b <= i + h; b += 1) {
      const mfe = SIDE === 'LONG' ? (rows[b].high / entry - 1) * 100 : (1 - rows[b].low / entry) * 100;
      if (mfe > best) best = mfe;
    }
    bars.push({ i, time: rows[i].time, mfe: best });
  }
  return bars;
}
function stratifiedSample(n) {
  const sorted = [...laneRows].sort((a, b) => b.medianDailyValue - a.medianDailyValue);
  const third = Math.max(1, Math.ceil(sorted.length / 3));
  const tiers = [sorted.slice(0, third), sorted.slice(third, 2 * third), sorted.slice(2 * third)];
  const per = Math.max(1, Math.round(n / 3)); const out = [];
  for (const tier of tiers) for (let k = 0; k < Math.min(per, tier.length); k += 1) out.push(tier[Math.floor((k * tier.length) / Math.min(per, tier.length))].symbol);
  return [...new Set(out)];
}

/* ── 1단계: 표본에서 원자별 lift + 비트셋 저장 ────────── */
let shortIdx = [];
let combos = [];
let sampleSymbols = [];
if (!PLAN_IN) {
sampleSymbols = stratifiedSample(Math.min(SAMPLE_TARGET, symbols.length));
console.log(`[lift] sample symbols=${sampleSymbols.length}`);
const sample = []; // { words, atomBits:[Uint32Array], labBits:[Uint32Array] }
const sN = atoms.map(() => 0);
const sHit = atoms.map(() => LABELS.map(() => 0));
let sBars = 0; const sLab = LABELS.map(() => 0);
{
  const t0 = Date.now();
  for (let si = 0; si < sampleSymbols.length; si += 1) {
    let rows; try { rows = loadRows(sampleSymbols[si]); } catch { continue; }
    if (rows.length < START_BAR + HORIZON[TF] + 3) continue;
    const feats = computeParamFeatures(rows);
    const bars = labelsOf(rows);
    const nb = bars.length; if (nb < 50) continue;
    const words = Math.ceil(nb / 32);
    const labBits = Array.from({ length: LABELS.length }, () => new Uint32Array(words));
    for (let k = 0; k < nb; k += 1) {
      for (let l = 0; l < LABELS.length; l += 1) if (bars[k].mfe >= LABELS[l]) { labBits[l][k >> 5] |= (1 << (k & 31)); sLab[l] += 1; }
    }
    sBars += nb;
    const atomBits = new Array(atoms.length);
    for (let a = 0; a < atoms.length; a += 1) {
      const atom = atoms[a]; const bits = new Uint32Array(words);
      for (let k = 0; k < nb; k += 1) { let ok = false; try { ok = atom.test(feats, bars[k].i); } catch { ok = false; } if (ok) { bits[k >> 5] |= (1 << (k & 31)); sN[a] += 1; for (let l = 0; l < LABELS.length; l += 1) { if ((labBits[l][k >> 5] >> (k & 31)) & 1) sHit[a][l] += 1; } } }
      atomBits[a] = bits;
    }
    sample.push({ words, atomBits, labBits });
    if ((si + 1) % 40 === 0) console.log(`[lift] sample ${si + 1}/${sampleSymbols.length} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
  }
}
const base = LABELS.map((_, l) => (sBars ? sLab[l] / sBars : 0));
const singles = atoms.map((a, i) => ({ id: a.id, family: a.family, setting: a.setting, desc: a.desc, sampleN: sN[i], share: sBars ? sN[i] / sBars : 0, lifts: LABELS.map((_, l) => (sN[i] > 0 && base[l] > 0 ? (sHit[i][l] / sN[i]) / base[l] : 0)) }));
const minSupport = Math.max(150, sBars * 0.002);
const shortlist = [...singles].filter((s) => s.sampleN >= minSupport).sort((x, y) => Math.max(...y.lifts) - Math.max(...x.lifts)).slice(0, SHORTLIST);
console.log(`[lift] sampleBars=${sBars} base=${base.map((v) => (v * 100).toFixed(1) + '%').join('/')} shortlist=${shortlist.length} (minSupport=${Math.round(minSupport)})`);

/* ── 표본에서 쌍·삼중 후보 선정 ────────────────────────── */
  shortIdx = shortlist.map((s) => atomIdx.get(s.id));
const pairCands = [];
for (let a = 0; a < shortIdx.length; a += 1) {
  for (let b = a + 1; b < shortIdx.length; b += 1) {
    let n = 0; const hits = LABELS.map(() => 0);
    for (const s of sample) {
      const A = s.atomBits[shortIdx[a]]; const B = s.atomBits[shortIdx[b]];
      for (let w = 0; w < s.words; w += 1) {
        const m = A[w] & B[w]; if (!m) continue;
        n += bitCount(m);
        for (let l = 0; l < LABELS.length; l += 1) hits[l] += bitCount(m & s.labBits[l][w]);
      }
    }
    if (n < 80) continue;
    pairCands.push({ a, b, n, lifts: LABELS.map((_, l) => (base[l] > 0 ? (hits[l] / n) / base[l] : 0)) });
  }
}
pairCands.sort((x, y) => Math.max(...y.lifts) - Math.max(...x.lifts));
const pairKeep = pairCands.slice(0, PAIR_KEEP);
const tripleCands = [];
for (const p of pairCands.slice(0, PAIR_SAMPLE_TOP)) {
  for (let c = 0; c < shortIdx.length; c += 1) {
    if (c === p.a || c === p.b) continue;
    let n = 0; const hits = LABELS.map(() => 0);
    for (const s of sample) {
      const A = s.atomBits[shortIdx[p.a]]; const B = s.atomBits[shortIdx[p.b]]; const C = s.atomBits[shortIdx[c]];
      for (let w = 0; w < s.words; w += 1) {
        const m = A[w] & B[w] & C[w]; if (!m) continue;
        n += bitCount(m);
        for (let l = 0; l < LABELS.length; l += 1) hits[l] += bitCount(m & s.labBits[l][w]);
      }
    }
    if (n < 60) continue;
    tripleCands.push({ a: p.a, b: p.b, c, n, lifts: LABELS.map((_, l) => (base[l] > 0 ? (hits[l] / n) / base[l] : 0)) });
  }
}
tripleCands.sort((x, y) => Math.max(...y.lifts) - Math.max(...x.lifts));
console.log(`[lift] pairCands=${pairCands.length} keep=${pairKeep.length} tripleCands=${tripleCands.length} keep=${Math.min(tripleCands.length, TRIPLE_CAP)}`);
sample.length = 0; // 메모리 해제

{
  const dedupe = new Set();
  const push = (idxList) => {
    const ids = idxList.map((i) => atoms[shortIdx[i]].id).sort();
    const key = ids.join('+'); if (dedupe.has(key)) return; dedupe.add(key);
    combos.push({ ids, idxs: idxList.map((i) => shortIdx[i]) });
  };
  for (let i = 0; i < shortIdx.length; i += 1) push([i]);
  for (const p of pairKeep) push([p.a, p.b]);
  for (const t of tripleCands.slice(0, TRIPLE_CAP)) push([t.a, t.b, t.c]);
}
console.log(`[lift] unique combos=${combos.length}`);
} // end !PLAN_IN
if (PLAN_IN) {
  const plan = JSON.parse(readFileSync(PLAN_IN, 'utf8'));
  shortIdx = plan.shortIds.map((id) => atomIdx.get(id));
  combos = plan.combos.map((ids) => ({ ids, idxs: ids.map((id) => atomIdx.get(id)) }));
  console.log(`[lift] plan loaded shortlist=${shortIdx.length} combos=${combos.length} from ${path.basename(PLAN_IN)}`);
}

/* ── 2단계: 전 종목 비트셋 집계 ────────────────────────── */
const splitT = PLAN_IN ? JSON.parse(readFileSync(PLAN_IN, 'utf8')).splitT : (() => {
  const times = [];
  for (const symbol of symbols) {
    let rows; try { rows = loadRows(symbol); } catch { continue; }
    for (let i = START_BAR; i < rows.length; i += 20) times.push(rows[i].time);
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(times.length * TRAIN_FRAC)];
})();
console.log(`[lift] splitAt=${new Date(splitT).toISOString()}`);

if (PLAN_OUT) {
  const plan = { lane: LANE, timeframe: TF, side: SIDE, labels: LABELS, horizonBars: HORIZON[TF], splitT,
    shortIds: shortIdx.map((i) => atoms[i].id), combos: combos.map((c) => c.ids) };
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(PLAN_OUT, JSON.stringify(plan));
  console.log(`[lift] plan -> ${PLAN_OUT} shortlist=${shortIdx.length} combos=${combos.length}`);
  process.exit(0);
}
const NC = combos.length;
const acc = combos.map(() => ({ n: 0, nTr: 0, nOos: 0, hitTr: LABELS.map(() => 0), hitOos: LABELS.map(() => 0) }));
let totalTr = 0, totalOos = 0; const baseHitTr = LABELS.map(() => 0); const baseHitOos = LABELS.map(() => 0);
const shardFilter = (() => { if (!SHARD) return null; const [i, n] = SHARD.split('/').map(Number); return { i, n }; })();
const runSymbols = shardFilter ? symbols.filter((_, idx) => idx % shardFilter.n === shardFilter.i) : symbols;
const shortPos = new Map(shortIdx.map((ai, k) => [ai, k]));
const comboShort = combos.map((c) => c.idxs.map((i) => shortPos.get(i)));
{
  const t0 = Date.now();
  for (let si = 0; si < runSymbols.length; si += 1) {
    let rows; try { rows = loadRows(runSymbols[si]); } catch { continue; }
    const h = HORIZON[TF];
    if (rows.length < START_BAR + h + 3) continue;
    const feats = computeParamFeatures(rows);
    const bars = labelsOf(rows);
    const nb = bars.length; if (nb < 50) continue;
    const words = Math.ceil(nb / 32);
    const trBits = new Uint32Array(words);
    const labTr = LABELS.map(() => new Uint32Array(words));
    const labOos = LABELS.map(() => new Uint32Array(words));
    let trN = 0, oosN = 0;
    for (let k = 0; k < nb; k += 1) {
      const isTr = bars[k].time < splitT;
      if (isTr) { trBits[k >> 5] |= (1 << (k & 31)); trN += 1; } else oosN += 1;
      for (let l = 0; l < LABELS.length; l += 1) {
        if (bars[k].mfe < LABELS[l]) continue;
        if (isTr) { labTr[l][k >> 5] |= (1 << (k & 31)); baseHitTr[l] += 1; } else { labOos[l][k >> 5] |= (1 << (k & 31)); baseHitOos[l] += 1; }
      }
    }
    totalTr += trN; totalOos += oosN;
    const shortBits = shortIdx.map((ai) => {
      const atom = atoms[ai]; const bits = new Uint32Array(words);
      for (let k = 0; k < nb; k += 1) { let ok = false; try { ok = atom.test(feats, bars[k].i); } catch { ok = false; } if (ok) bits[k >> 5] |= (1 << (k & 31)); }
      return bits;
    });
    for (let ci = 0; ci < NC; ci += 1) {
      const setIdx = comboShort[ci];
      const sets = setIdx.map((k) => shortBits[k]);
      const a = acc[ci];
      for (let w = 0; w < words; w += 1) {
        let m = sets[0][w];
        if (!m) continue;
        for (let s = 1; s < sets.length; s += 1) { m &= sets[s][w]; if (!m) break; }
        if (!m) continue;
        a.n += bitCount(m);
        a.nTr += bitCount(m & trBits[w]);
        a.nOos += bitCount(m & ~trBits[w]);
        for (let l = 0; l < LABELS.length; l += 1) { a.hitTr[l] += bitCount(m & labTr[l][w]); a.hitOos[l] += bitCount(m & labOos[l][w]); }
      }
    }
    if ((si + 1) % 200 === 0) console.log(`[lift] full ${si + 1}/${runSymbols.length} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
  }
}

if (SHARD) {
  const partOut = {
    lane: LANE, timeframe: TF, side: SIDE, shard: SHARD, symbols: runSymbols.length,
    shortIds: shortIdx.map((i) => atoms[i].id), comboIds: combos.map((c) => c.ids),
    totalTr, totalOos, baseHitTr, baseHitOos,
    acc: acc.map((a) => ({ n: a.n, nTr: a.nTr, nOos: a.nOos, hitTr: a.hitTr, hitOos: a.hitOos })),
  };
  const p = OUT_OVERRIDE ?? path.join(OUT_DIR, `lift-part-${LANE}-${TF}-${SIDE}-${SHARD.replace('/', 'of')}.json`);
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(p, JSON.stringify(partOut));
  console.log(`[lift] shard ${SHARD} done -> ${p} (combos=${combos.length}, symbols=${runSymbols.length})`);
  process.exit(0);
}

/* ── 결과 정리 ────────────────────────────────────────── */
const baseTr = LABELS.map((_, l) => (totalTr ? baseHitTr[l] / totalTr : 0));
const baseOos = LABELS.map((_, l) => (totalOos ? baseHitOos[l] / totalOos : 0));
const rowsOut = combos.map((c, ci) => {
  const a = acc[ci];
  const meta = c.ids.map((id) => { const x = atoms[atomIdx.get(id)]; return { id, family: x.family, setting: x.setting, desc: x.desc }; });
  const liftsTr = LABELS.map((_, l) => (a.nTr > 0 && baseTr[l] > 0 ? (a.hitTr[l] / a.nTr) / baseTr[l] : 0));
  const liftsOos = LABELS.map((_, l) => (a.nOos > 0 && baseOos[l] > 0 ? (a.hitOos[l] / a.nOos) / baseOos[l] : 0));
  // 표본 단위 lift(전체 구간)
  const liftsAll = LABELS.map((_, l) => (a.n > 0 && (baseTr[l] + baseOos[l]) > 0 ? ((a.hitTr[l] + a.hitOos[l]) / a.n) / ((baseTr[l] * totalTr + baseOos[l] * totalOos) / (totalTr + totalOos)) : 0));
  return {
    ids: c.ids, size: c.ids.length, conditions: meta.map((m) => m.desc),
    families: [...new Set(meta.map((m) => m.family))],
    n: a.n, nTr: a.nTr, nOos: a.nOos,
    rates: LABELS.map((_, l) => (a.n ? (a.hitTr[l] + a.hitOos[l]) / a.n : 0)),
    liftsAll, liftsTrain: liftsTr, liftsOos,
    minLiftOos: Math.min(...liftsOos.filter((v, idx) => LABELS[idx] <= 5)),
    maxLift: Math.max(...liftsAll),
  };
});
rowsOut.sort((x, y) => y.maxLift - x.maxLift);

const out = {
  schemaVersion: 'all-market-lift-screen-v1',
  generatedAt: new Date().toISOString(),
  lane: LANE, timeframe: TF, side: SIDE, horizonBars: HORIZON[TF], costBps,
  labels: { thresholdsPct: LABELS, definition: `진입 i+1 시가 대비 지평 ${HORIZON[TF]}봉 내 최대 유리 이탈(MFE) ≥ 임계` },
  splitAt: new Date(splitT).toISOString(),
  universe: { symbols: symbols.length, sampleSymbols: sampleSymbols.length, barsTrain: totalTr, barsOos: totalOos, baseRateTrain: baseTr, baseRateOos: baseOos },
  atomCatalog: { total: atoms.length, shortlist: shortIdx.map((i) => { const a = atoms[i]; return { id: a.id, family: a.family, setting: a.setting, desc: a.desc }; }) },
  comboCount: rowsOut.length,
  combos: rowsOut.slice(0, 600),
  executionAuthority: 'NONE', profitabilityClaimAllowed: false,
};
mkdirSync(OUT_DIR, { recursive: true });
const outPath = path.join(OUT_DIR, `lift-${LANE}-${TF}-${SIDE}.json`);
writeFileSync(outPath, JSON.stringify(out, null, 1));
console.log(`[lift] done -> ${outPath} combos=${rowsOut.length} baseTr=${baseTr.map((v) => (v * 100).toFixed(1)).join('/')} baseOos=${baseOos.map((v) => (v * 100).toFixed(1)).join('/')}`);
