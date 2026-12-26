import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { computeParamFeatures, PARAM_ATOMS } from '/root/seungjae20260713/ops/signal-research/indicator-param-study.mjs';
const finite = Number.isFinite;
const A = new Map(PARAM_ATOMS.map((a) => [`${a.side}|${a.id}`, a]));
const dir = '/opt/stock-app/data/ml/indicator-research/candles-stocks/KR';
const series = [];
for (const f of readdirSync(dir)) {
  if (!f.endsWith('.json')) continue;
  const j = JSON.parse(readFileSync(path.join(dir, f), 'utf8'));
  const tf = j.timeframe ?? (f.includes('_1D') ? '1D' : f.includes('_60m') ? '60m' : null);
  if (String(tf) !== '1D') continue;
  const rows = (j.rows ?? j.candles).map((r) => ({ time: Number(r.time), open: Number(r.open), high: Number(r.high), low: Number(r.low), close: Number(r.close), volume: Number(r.volume ?? 0) })).sort((a, b) => a.time - b.time);
  if (rows.length < 320) continue;
  series.push({ symbol: String(j.symbol ?? f), rows, feats: computeParamFeatures(rows) });
}
const COMBOS = {
  keltnerATR: ['kc20_2_lower', 'atr14_high'],
  bb30ATR: ['bb30_lower', 'atr14_high'],
  bb20EOM: ['bb20_lower', 'eom14_neg'],
};
const res = {};
const sigSets = {};
const costBps = 33;
for (const [name, ids] of Object.entries(COMBOS)) {
  const atoms = ids.map((id) => A.get(`LONG|${id}`));
  const trades = []; const sig = new Set();
  for (const s of series) {
    const rows = s.rows, feats = s.feats;
    const lastI = rows.length - 1 - 6;
    for (let i = 210; i <= lastI; i += 1) {
      let ok = true; for (const a of atoms) if (!a.test(feats, i)) { ok = false; break; }
      if (!ok) continue;
      const entry = rows[i + 1].open; if (!(entry > 0)) continue;
      sig.add(`${s.symbol}|${Math.floor(rows[i + 1].time / 86400000)}`);
      const ar = feats.atrPct14?.[i]; const atr = finite(ar) ? ar * rows[i].close : NaN;
      const risk = finite(atr) && atr > 0 ? Math.max(atr * 1.25, entry * 0.008) : entry * 0.02;
      const stop0 = entry - risk, t1 = entry + risk * 1.5, t2 = entry + risk * 2.2;
      const end = Math.min(rows.length - 1, i + 1 + 5);
      let exitPx = rows[end].close, half = false, stop = stop0;
      for (let b = i + 1; b <= end; b += 1) {
        const bar = rows[b];
        if (!half) {
          if (bar.low <= stop) { exitPx = stop; break; }
          if (bar.high >= t1) { half = true; stop = entry; continue; }
        } else {
          if (bar.low <= stop) { exitPx = stop; break; }
          if (bar.high >= t2) { exitPx = t2; break; }
        }
      }
      const gross = half ? 0.5 * (t1 - entry) / entry + 0.5 * (exitPx - entry) / entry : (exitPx - entry) / entry;
      trades.push({ symbol: s.symbol, t: rows[i].time, net: gross * 100 - costBps / 100 });
      i = end;
    }
  }
  trades.sort((a, b) => a.t - b.t);
  const splitT = trades[Math.floor(trades.length * 0.4)]?.t ?? 0; // 60/40 분할 재현(전체의 40% 지점이 OOS 시작)
  const oos = trades.filter((x) => x.t >= splitT);
  const half = oos.length >> 1; const o1 = oos.slice(0, half), o2 = oos.slice(half);
  const st = (xs) => { if (!xs.length) return 'n=0'; const nets = xs.map((x) => x.net); const m = nets.reduce((s, v) => s + v, 0) / nets.length; const sd = Math.sqrt(nets.reduce((s, v) => s + (v - m) ** 2, 0) / Math.max(1, nets.length - 1)); return `n=${xs.length} mean=${m.toFixed(2)}% t=${(m / (sd / Math.sqrt(nets.length))).toFixed(2)}`; };
  res[name] = { all: st(trades), oos: st(oos), oosH1: st(o1), oosH2: st(o2) };
  sigSets[name] = sig;
}
console.log(JSON.stringify(res, null, 1));
const keys = Object.keys(sigSets);
for (let a = 0; a < keys.length; a += 1) for (let b = a + 1; b < keys.length; b += 1) {
  const s1 = sigSets[keys[a]], s2 = sigSets[keys[b]];
  let inter = 0; for (const v of s1) if (s2.has(v)) inter += 1;
  console.log(`overlap ${keys[a]}∩${keys[b]} = ${inter} / ${s1.size}·${s2.size} (jaccard ${(inter / (s1.size + s2.size - inter)).toFixed(2)})`);
}
