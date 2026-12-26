// 지표 기간·설정 스윕(param-result)에서 게이트를 통과한 설정 조합을
// 실제 캔들로 손절/익절/시간청산 재검증한다. (연구 전용 · executionAuthority NONE)
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { computeParamFeatures, PARAM_ATOMS, setAtomCatalog } from './indicator-param-study.mjs';

const argOf = (name) => { const a = process.argv.find((x) => x.startsWith(`--${name}=`)); return a ? a.slice(name.length + 3) : null; };
const atomsPath = argOf('atoms');
if (atomsPath) { const mod = await import(pathToFileURL(atomsPath).href); setAtomCatalog(mod.buildThresholdAtoms()); }

const ROOT = '/root/seungjae20260713';
const RESULT = argOf('result') ?? path.join(ROOT, 'data/indicator-combo-study/param-result.json');
const OUT_JSON = argOf('out') ?? path.join(ROOT, 'data/indicator-combo-study/param-top-candidates.json');
const MD_OUT = argOf('md') ?? path.join(ROOT, 'docs/reports/indicator-param-validate-2026-12-26.md');
const CANDLE_DIR = '/opt/stock-app/data/ml/indicator-research/candles';
const STOCKS_DIR = '/opt/stock-app/data/ml/indicator-research/candles-stocks';
const COST_PATH = path.join(ROOT, 'market-prediction-lab/docs/research-loop/costs.json');
const APPROVAL_PATH = path.join(ROOT, 'market-prediction-lab/docs/research-loop/cost-table-approvals.jsonl');

const START_BAR = 210;
const HORIZON = { '4H': 6, '60m': 6, '1D': 5 };
const COST_KEY = { 'FUTURES:4H': 'crypto-futures-1h', 'FUTURES:60m': 'crypto-futures-1h', 'SPOT:4H': 'spot-upbit-4h', 'SPOT:60m': 'spot-upbit-4h', 'US:1D': 'us-stock-1d', 'US:60m': 'us-stock-1h', 'KR:1D': 'kr-stock-1d', 'KR:60m': 'kr-stock-1h' };

const finite = Number.isFinite;
const f3 = (v, d = 3) => (finite(v) ? Number(v).toFixed(d) : '-');
const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : NaN);

/* ── 비용표 승인 확인 ─────────────────────────────────── */
const rawCost = readFileSync(COST_PATH);
const sha = createHash('sha256').update(rawCost).digest('hex');
const approvals = readFileSync(APPROVAL_PATH, 'utf8').split('\n').filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
if (!approvals.some((a) => a.sha256 === sha)) throw new Error(`COST_TABLE_NOT_APPROVED:${sha}`);
const costTable = JSON.parse(rawCost.toString('utf8'));
const costBpsOf = (lane, tf) => costTable?.markets?.[COST_KEY[`${lane}:${tf}`]]?.roundTripBps ?? NaN;

/* ── 원자 조회(side 포함) ──────────────────────────────── */
const ATOM_BY_SIDE_ID = new Map(PARAM_ATOMS.map((a) => [`${a.side}|${a.id}`, a]));

/* ── 캔들 로더 ────────────────────────────────────────── */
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

/* ── 대상 후보 수집 ───────────────────────────────────── */
const result = JSON.parse(readFileSync(RESULT, 'utf8'));
const selected = [];
for (const r of result.results) {
  if (r.note || !r.passedCount) continue;
  const seen = new Set();
  const splitT = Date.parse(`${r.splitAt}T00:00:00Z`);
  for (const c of r.passed ?? []) {
    const key = [...c.atomIds].sort().join('+');
    if (seen.has(key)) continue;
    seen.add(key);
    selected.push({
      lane: r.lane, tf: r.timeframe, side: r.side, executable: r.lane === 'FUTURES' || r.side === 'LONG',
      cand: { ...c, key, splitT }, costBps: costBpsOf(r.lane, r.timeframe), fixed: { train: c.train, oos: c.oos, pAdj: c.pAdj },
    });
  }
}

/* ── 현실 청산 시뮬레이션 ─────────────────────────────── */
function simulate(item, series) {
  const tf = item.tf; const horizonBars = HORIZON[tf];
  const side = item.side; const sgn = side === 'LONG' ? 1 : -1;
  const atoms = item.cand.atomIds.map((id) => ATOM_BY_SIDE_ID.get(`${side}|${id}`));
  if (atoms.some((a) => !a)) return { error: `ATOM_MISSING:${item.cand.atomIds.join(',')}` };
  const costBps = item.costBps;
  const trades = { base: [], split50: [] };
  for (const s of series) {
    const rows = s.rows; const feats = s.feats;
    if (rows.length < START_BAR + horizonBars + 3) continue;
    const lastI = rows.length - 1 - (horizonBars + 1);
    for (let i = START_BAR; i <= lastI; i += 1) {
      let fired = true;
      for (const atom of atoms) { if (!atom.test(feats, i)) { fired = false; break; } }
      if (!fired) continue;
      const entry = rows[i + 1].open; if (!(entry > 0)) continue;
      const atrRatio = feats.atrPct14?.[i];
      const atr = finite(atrRatio) && atrRatio > 0 ? atrRatio * rows[i].close : NaN;
      const risk = finite(atr) && atr > 0 ? Math.max(atr * 1.25, entry * 0.008) : entry * 0.02;
      const stop0 = entry - sgn * risk;
      const t1 = entry + sgn * risk * 1.5;
      const t2 = entry + sgn * risk * 2.2;
      const end = Math.min(rows.length - 1, i + 1 + horizonBars);
      {
        let exitPx = rows[end].close, kind = 'TIME';
        for (let b = i + 1; b <= end; b += 1) {
          const bar = rows[b];
          const hitStop = sgn === 1 ? bar.low <= stop0 : bar.high >= stop0;
          const hitT1 = sgn === 1 ? bar.high >= t1 : bar.low <= t1;
          if (hitStop) { exitPx = stop0; kind = 'STOP'; break; }
          if (hitT1) { exitPx = t1; kind = 'T1'; break; }
        }
        trades.base.push({ symbol: s.symbol, t: rows[i].time, kind, netPct: ((sgn * (exitPx - entry) / entry) * 100) - costBps / 100 });
      }
      {
        let exitPx = rows[end].close, kind = 'TIME', half = false, stop = stop0;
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
        const gross = half ? 0.5 * (sgn * (t1 - entry) / entry) + 0.5 * (sgn * (exitPx - entry) / entry) : sgn * (exitPx - entry) / entry;
        trades.split50.push({ symbol: s.symbol, t: rows[i].time, kind, netPct: (gross * 100) - costBps / 100 });
      }
      i = end; // 청산까지 재진입 금지
    }
  }
  const stat = (xs) => {
    if (!xs.length) return { n: 0 };
    const nets = xs.map((x) => x.netPct); const m = mean(nets);
    const sd = nets.length > 1 ? Math.sqrt(nets.reduce((s, v) => s + (v - m) ** 2, 0) / (nets.length - 1)) : 0;
    const wins = nets.filter((v) => v > 0); const losses = nets.filter((v) => v <= 0);
    const gw = wins.reduce((s, v) => s + v, 0); const gl = Math.abs(losses.reduce((s, v) => s + v, 0));
    const byDay = new Map();
    for (const x of xs) { const d = Math.floor((x.t + 9 * 3600 * 1000) / 86400_000); const g = byDay.get(d) || { s: 0, n: 0 }; g.s += x.netPct; g.n += 1; byDay.set(d, g); }
    const dayMeans = [...byDay.values()].map((g) => g.s / g.n);
    const symAgg = new Map();
    for (const x of xs) { const g = symAgg.get(x.symbol) || { s: 0, n: 0 }; g.s += x.netPct; g.n += 1; symAgg.set(x.symbol, g); }
    return {
      n: xs.length, winRatePct: 100 * wins.length / xs.length, meanNetPct: m,
      t: sd > 0 ? m / (sd / Math.sqrt(xs.length)) : NaN,
      profitFactor: gl > 0 ? gw / gl : NaN,
      symbols: symAgg.size,
      posSymbolRatio: symAgg.size ? [...symAgg.values()].filter((g) => g.s / g.n > 0).length / symAgg.size : NaN,
      posDayShare: dayMeans.length ? dayMeans.filter((v) => v > 0).length / dayMeans.length : NaN,
      exitKinds: xs.reduce((a, x) => { a[x.kind] = (a[x.kind] || 0) + 1; return a; }, {}),
    };
  };
  const splitT = item.cand.splitT;
  const pack = (arr) => ({ all: stat(arr), train: stat(arr.filter((x) => x.t < splitT)), oos: stat(arr.filter((x) => x.t >= splitT)) });
  return { base: pack(trades.base), split50: pack(trades.split50) };
}

/* ── 레인별 처리(메모리 절약: 로드→시뮬→해제) ────────── */
const groups = new Map();
for (const item of selected) {
  const k = `${item.lane}:${item.tf}`;
  if (!groups.has(k)) groups.set(k, []);
  groups.get(k).push(item);
}
const out = [];
for (const [laneKey, items] of groups.entries()) {
  console.log(`[validate] features ${laneKey} (${items.length} combos) ...`);
  const series = loadSeries(items[0].lane, items[0].tf);
  const usable = items.filter((it) => {
    const miss = it.cand.atomIds.filter((id) => !ATOM_BY_SIDE_ID.get(`${it.side}|${id}`));
    if (miss.length) console.log(`[validate] ${laneKey} ${it.side} SKIP(atom missing: ${miss.join(',')}) :: ${it.cand.id}`);
    return miss.length === 0;
  });
  if (!usable.length) { console.log(`[validate] ${laneKey} no usable combos`); continue; }
  for (const s of series) s.feats = computeParamFeatures(s.rows);
  for (const item of usable) {
    const sim = simulate(item, series);
    if (sim.error) { console.log(`[validate] ${laneKey} ${item.side} ERROR ${sim.error}`); continue; }
    const o = sim.split50.oos, tr = sim.split50.train;
    const hardGates = {
      oosN: o.n >= 30, oosNet: o.meanNetPct > 0, oosT: o.t >= 1.0, oosPf: o.profitFactor >= 1.2,
      trainNet: tr.n > 0 && tr.meanNetPct > 0, oosPosDay: o.posDayShare >= 0.5,
      oosSymbols: o.symbols >= 5, oosPosSymbol: o.posSymbolRatio >= 0.4,
    };
    const allPass = Object.values(hardGates).every(Boolean);
    out.push({
      lane: item.lane, timeframe: item.tf, side: item.side, executable: item.executable,
      id: item.cand.id, conditions: item.cand.conditions, atomIds: item.cand.atomIds, families: item.cand.families,
      fixed: item.fixed, exitSim: sim, hardGates, grade: allPass ? 'A' : (o.meanNetPct > 0 && sim.split50.train.meanNetPct > 0 ? 'B' : 'C'),
    });
    console.log(`[validate] ${laneKey} ${item.side} ${allPass ? 'A' : '-'} :: ${item.cand.conditions.join(' + ')} -> split50 OOS n=${o.n} net=${f3(o.meanNetPct)}% t=${f3(o.t, 2)} PF=${f3(o.profitFactor, 2)}`);
  }
  for (const s of series) s.feats = null;
  series.length = 0;
}

out.sort((a, b) => (b.exitSim.split50.oos.t ?? -9) - (a.exitSim.split50.oos.t ?? -9));
const byLaneSide = new Map();
for (const c of out) {
  const k = `${c.lane}:${c.timeframe}:${c.side}`;
  if (!byLaneSide.has(k)) byLaneSide.set(k, 0);
  byLaneSide.set(k, byLaneSide.get(k) + 1);
  c.rank = byLaneSide.get(k);
}

const payload = {
  schemaVersion: 'indicator-param-top-candidates-v1',
  generatedAt: new Date().toISOString(),
  executionAuthority: 'NONE', profitabilityClaimAllowed: false,
  costTable: { path: COST_PATH, sha256: sha, approved: true },
  exitModel: '손절 1.25ATR(최소 0.8%) / TP1 1.5R 절반청산 후 본전스톱 / TP2 2.2R / 지평 종가청산 / 비용 차감 / 청산까지 재진입 금지',
  grades: { A: '청산 시뮬 OOS 8개 하드게이트 전부 통과', B: '청산 시뮬 train·OOS 모두 양수지만 일부 게이트 미달', C: '청산 시뮬 OOS 또는 train 음수' },
  summary: { total: out.length, gradeA: out.filter((c) => c.grade === 'A').length, gradeB: out.filter((c) => c.grade === 'B').length, gradeC: out.filter((c) => c.grade === 'C').length },
  candidates: out,
};
writeFileSync(OUT_JSON, JSON.stringify(payload, null, 1));

/* ── 보고서 ───────────────────────────────────────────── */
const L = [];
L.push(atomsPath ? '# 시장별 임계값 스윕 통과 조합 — 현실 청산 재검증 (2026-12-26)' : '# 지표 기간·설정 스윕 통과 조합 — 현실 청산 재검증 (2026-12-26)');
if (atomsPath) L.push(`- 원자 카탈로그: \`${path.basename(atomsPath)}\` (기간 고정·문턱값 스윕).`);
L.push('');
L.push(`- 대상: param-result.json의 게이트 통과 조합 ${out.length}개(레인별 상위 저장분).`);
L.push(`- 비용표 sha256 \`${sha}\` 승인확인=true. 진입 i+1 시가, 청산 ${'손절 1.25ATR / TP1 1.5R 절반 / TP2 2.2R / 지평 종가'}.`);
L.push(`- 등급: A ${payload.summary.gradeA}개(청산 OOS 하드게이트 전부 통과), B ${payload.summary.gradeB}개, C ${payload.summary.gradeC}개.`);
L.push('- 자동 채택 없음(executionAuthority=NONE). 등급 A도 관찰·모의 단계 후보일 뿐이다.');
L.push('');
L.push('## 등급 A 후보 (청산 시뮬 OOS 기준 정렬)');
L.push('| 레인 | TF | 방향 | 조건 | 고정 train net%/t | 고정 OOS net%/t | 청산 train n/net%/t | 청산 OOS n/net%/t | PF | 승률% | 양수종목/양수일 |');
L.push('|---|---|---|---|---|---|---|---|---|---|---|');
for (const c of out.filter((x) => x.grade === 'A')) {
  const s = c.exitSim.split50;
  L.push(`| ${c.lane} | ${c.timeframe} | ${c.side} | ${c.conditions.join(' + ')} | ${f3(c.fixed.train.mean * 100, 2)}/${f3(c.fixed.train.t, 2)} | ${f3(c.fixed.oos.mean * 100, 2)}/${f3(c.fixed.oos.t, 2)} | ${s.train.n}/${f3(s.train.meanNetPct, 2)}/${f3(s.train.t, 2)} | ${s.oos.n}/${f3(s.oos.meanNetPct, 2)}/${f3(s.oos.t, 2)} | ${f3(s.oos.profitFactor, 2)} | ${f3(s.oos.winRatePct, 1)} | ${f3(s.oos.posSymbolRatio, 2)}/${f3(s.oos.posDayShare, 2)} |`);
}
L.push('');
L.push('## 등급 B 후보');
L.push('| 레인 | TF | 방향 | 조건 | 고정 OOS net%/t | 청산 OOS n/net%/t | PF | 미달 |');
L.push('|---|---|---|---|---|---|---|---|');
for (const c of out.filter((x) => x.grade === 'B')) {
  const s = c.exitSim.split50;
  const failed = Object.entries(c.hardGates).filter(([, v]) => !v).map(([k]) => k).join(',');
  L.push(`| ${c.lane} | ${c.timeframe} | ${c.side} | ${c.conditions.join(' + ')} | ${f3(c.fixed.oos.mean * 100, 2)}/${f3(c.fixed.oos.t, 2)} | ${s.oos.n}/${f3(s.oos.meanNetPct, 2)}/${f3(s.oos.t, 2)} | ${f3(s.oos.profitFactor, 2)} | ${failed} |`);
}
L.push('');
L.push('## 등급 C (청산 기준 탈락)');
L.push('| 레인 | TF | 방향 | 조건 | 청산 train net% | 청산 OOS n/net%/t |');
L.push('|---|---|---|---|---|---|');
for (const c of out.filter((x) => x.grade === 'C').slice(0, 20)) {
  const s = c.exitSim.split50;
  L.push(`| ${c.lane} | ${c.timeframe} | ${c.side} | ${c.conditions.join(' + ')} | ${f3(s.train.meanNetPct, 2)} | ${s.oos.n}/${f3(s.oos.meanNetPct, 2)}/${f3(s.oos.t, 2)} |`);
}
L.push('');
L.push('## 한계');
L.push('- 캐시 유니버스 생존편향, 재구현 지표 근사치, 비용은 승인표 기준 고정 가정.');
L.push('- 등급 A는 모의·관찰 단계 검증 대상이며 실주문 권한 없음.');
L.push('');
writeFileSync(MD_OUT, L.join('\n'));
console.log(`[validate] done -> ${OUT_JSON} / ${MD_OUT} (A=${payload.summary.gradeA} B=${payload.summary.gradeB} C=${payload.summary.gradeC})`);
