#!/usr/bin/env node
// 라벨 역산 샤드 병합: all-market-lift-screen.mjs --shard=i/n 결과를 합쳐 최종 JSON을 만든다.
// 사용: node all-market-lift-merge.mjs --plan=plan.json --parts=p0,p1,p2,p3 --out=lift-...json
import { readFileSync, writeFileSync } from 'node:fs';
import { PARAM_ATOMS } from './indicator-param-study.mjs';
import { buildThresholdAtoms } from './indicator-threshold-atoms.mjs';

const arg = (name, def) => { const a = process.argv.slice(2).find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : def; };
const ONLY = arg('only', null);
const planPath = arg('plan'); const partsPath = arg('parts'); const outPath = arg('out');
const plan = JSON.parse(readFileSync(planPath, 'utf8'));
const side = plan.side;
const atoms = [...PARAM_ATOMS, ...buildThresholdAtoms()].filter((a) => a.side === side);
const byId = new Map(); for (const a of atoms) { if (!byId.has(a.id)) byId.set(a.id, a); }
const parts = partsPath.split(',').map((p) => JSON.parse(readFileSync(p, 'utf8')));
const N = plan.combos.length;
const CAT = plan.labels ?? (side === 'LONG' ? [3, 5, 10] : [3, 5, 8]);
const acc = Array.from({ length: N }, () => ({ n: 0, nTr: 0, nOos: 0, hitTr: CAT.map(() => 0), hitOos: CAT.map(() => 0) }));
let totalTr = 0, totalOos = 0; const baseHitTr = CAT.map(() => 0); const baseHitOos = CAT.map(() => 0);
for (const p of parts) {
  totalTr += p.totalTr; totalOos += p.totalOos;
  for (let l = 0; l < CAT.length; l += 1) { baseHitTr[l] += p.baseHitTr[l]; baseHitOos[l] += p.baseHitOos[l]; }
  for (let i = 0; i < N; i += 1) {
    const a = p.acc[i]; const t = acc[i];
    t.n += a.n; t.nTr += a.nTr; t.nOos += a.nOos;
    for (let l = 0; l < CAT.length; l += 1) { t.hitTr[l] += a.hitTr[l]; t.hitOos[l] += a.hitOos[l]; }
  }
}
const baseTr = CAT.map((_, l) => (totalTr ? baseHitTr[l] / totalTr : 0));
const baseOos = CAT.map((_, l) => (totalOos ? baseHitOos[l] / totalOos : 0));
const rowsOut = plan.combos.map((ids, ci) => {
  const a = acc[ci];
  const meta = ids.map((id) => { const x = byId.get(id); return { id, family: x?.family ?? '?', setting: x?.setting ?? '', desc: x?.desc ?? id }; });
  const liftsTr = CAT.map((_, l) => (a.nTr > 0 && baseTr[l] > 0 ? (a.hitTr[l] / a.nTr) / baseTr[l] : 0));
  const liftsOos = CAT.map((_, l) => (a.nOos > 0 && baseOos[l] > 0 ? (a.hitOos[l] / a.nOos) / baseOos[l] : 0));
  const liftsAll = CAT.map((_, l) => {
    const baseAll = (baseTr[l] * totalTr + baseOos[l] * totalOos) / (totalTr + totalOos);
    return a.n > 0 && baseAll > 0 ? ((a.hitTr[l] + a.hitOos[l]) / a.n) / baseAll : 0;
  });
  return {
    ids, size: ids.length, conditions: meta.map((m) => m.desc), families: [...new Set(meta.map((m) => m.family))],
    n: a.n, nTr: a.nTr, nOos: a.nOos,
    rates: CAT.map((_, l) => (a.n ? (a.hitTr[l] + a.hitOos[l]) / a.n : 0)),
    liftsAll, liftsTrain: liftsTr, liftsOos,
    maxLift: Math.max(...liftsAll),
  };
});
rowsOut.sort((x, y) => y.maxLift - x.maxLift);
const out = {
  schemaVersion: 'all-market-lift-screen-v1',
  generatedAt: new Date().toISOString(),
  lane: plan.lane, timeframe: plan.timeframe, side, horizonBars: plan.horizonBars, labels: { thresholdsPct: CAT, definition: `진입 i+1 시가 대비 지평 ${plan.horizonBars}봉 내 최대 유리 이탈(MFE) ≥ 임계` },
  splitAt: plan.splitT,
  universe: { symbols: parts.reduce((s, p) => s + (p.symbols ?? 0), 0), shards: parts.length, barsTrain: totalTr, barsOos: totalOos, baseRateTrain: baseTr, baseRateOos: baseOos },
  atomCatalog: { total: atoms.length, shortlist: plan.shortIds.map((id) => { const x = byId.get(id); return { id, family: x?.family, setting: x?.setting, desc: x?.desc }; }) },
  comboCount: rowsOut.length,
  combos: rowsOut.slice(0, 600),
  executionAuthority: 'NONE', profitabilityClaimAllowed: false,
};
writeFileSync(outPath, JSON.stringify(out, null, 1));
console.log(`[lift-merge] ${plan.lane}:${plan.timeframe}:${side} combos=${rowsOut.length} symbols=${out.universe.symbols} -> ${outPath}`);
console.log(`[lift-merge] base train=${baseTr.map((v) => (v * 100).toFixed(1)).join('/')} oos=${baseOos.map((v) => (v * 100).toFixed(1)).join('/')}`);
