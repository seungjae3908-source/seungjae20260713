#!/usr/bin/env node
/**
 * MARKET-WIDE PRE-RALLY DISCOVERY — KR 수급(C 항목) 원자 검증
 *
 * 목적: 키움 ka10045로 백필한 기관·외국인 일별 순매매가 상승 이벤트 직전에 다른지 검증한다.
 *
 * 원칙:
 *  - 읽기 전용. 캔들·수급 파일만 읽는다. 주문·배포 없음.
 *  - 룩어헤드 금지: i봉 종가 시점에 알 수 있는 수급은 "i봉 날짜 이전 영업일"까지다(당일 수급은 장 마감 후 공개).
 *  - 수급 파일이 있는 종목만 평가한다 → 표본이 KR 유니버스 전체가 아니라 "수급 이력 보유 종목" 부분집합임을 명시한다.
 *  - 분할·비용·판정 기준은 pre-rally-events.mjs 와 동일하게 재사용한다.
 *
 * 실행: node ops/signal-research/pre-rally-kr-flows.mjs [--min-rows=500]
 * 출력: data/pre-rally-study/krflows.json, docs/reports/market-wide-pre-rally-kr-flows-2026-12-26.md
 */
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { MARKETS, loadCosts, buildIndicators, pass1, rollingMax, rollingMin, finite } from './pre-rally-events.mjs';

const ROOT = '/root/seungjae20260713';
const FLOW_DIR = '/opt/stock-app/data/ml/flows';
const CANDLE_DIR = '/opt/stock-app/data/ml/indicator-research/candles-all/KR';
const OUT_JSON = path.join(ROOT, 'data/pre-rally-study/krflows.json');
const OUT_MD = path.join(ROOT, 'docs/reports/market-wide-pre-rally-kr-flows-2026-12-26.md');
const MIN_ROWS = Number((process.argv.find((a) => a.startsWith('--min-rows=')) || '--min-rows=500').split('=')[1]);

const FLOW_ATOMS = [
  { id: 0, name: 'inst_z20_ge_1', rule: '기관 순매매 z점수(직전 20영업일) >= +1' },
  { id: 1, name: 'for_z20_ge_1', rule: '외국인 순매매 z점수(20일) >= +1' },
  { id: 2, name: 'both_net_buy', rule: '직전 영업일 기관·외국인 모두 순매수' },
  { id: 3, name: 'both_z20_ge_0.5', rule: '기관 z >= +0.5 이고 외국인 z >= +0.5' },
  { id: 4, name: 'inst_streak_ge_3', rule: '기관 3영업일 연속 순매수' },
  { id: 5, name: 'for_streak_ge_3', rule: '외국인 3영업일 연속 순매수' },
  { id: 6, name: 'both_z20_le_-1', rule: '기관 z <= -1 이고 외국인 z <= -1 (동반 순매도, 대조)' },
  { id: 7, name: 'inst_z20_ge_1_and_vol15', rule: '기관 z >= +1 이고 당일 거래량 >= 직전 20봉 평균 x1.5' },
  { id: 8, name: 'for_z20_ge_1_and_vol15', rule: '외국인 z >= +1 이고 당일 거래량 >= x1.5' },
];
const NF = FLOW_ATOMS.length;

const ymdOfDayIndex = (dk) => {
  const d = new Date(dk * 86400000).toISOString().slice(0, 10).replace(/-/g, '');
  return d;
};
const dayIndexOfYmd = (s) => Date.UTC(Number(s.slice(0, 4)), Number(s.slice(4, 6)) - 1, Number(s.slice(6, 8))) / 86400000;

const r2 = (x) => (finite(x) ? Math.round(x * 1e4) / 1e4 : null);
const pushSample = (arr, v) => { if (arr.length < 3000) arr.push(v); };
const medianOf = (arr) => { if (!arr.length) return null; const s = [...arr].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

function loadFlows() {
  const out = new Map();
  for (const f of readdirSync(FLOW_DIR)) {
    if (!f.endsWith('.jsonl')) continue;
    const symbol = f.replace('.jsonl', '');
    const rows = [];
    let raw = '';
    try { raw = readFileSync(path.join(FLOW_DIR, f), 'utf8'); } catch { continue; }
    for (const l of raw.split('\n')) {
      if (!l.trim()) continue;
      try {
        const j = JSON.parse(l);
        if (!/^\d{8}$/.test(String(j.dt))) continue;
        rows.push({ dk: dayIndexOfYmd(j.dt), inst: Number(j.instNetDaily), foreign: Number(j.foreignNetDaily) });
      } catch { /* skip */ }
    }
    if (rows.length < MIN_ROWS) continue;
    const uniq = new Map(rows.map((r) => [r.dk, r]));
    const sorted = [...uniq.values()].sort((a, b) => a.dk - b.dk);
    const n = sorted.length;
    const dk = new Float64Array(n), inst = new Float64Array(n), foreign = new Float64Array(n);
    const psI = new Float64Array(n + 1), psI2 = new Float64Array(n + 1), psF = new Float64Array(n + 1), psF2 = new Float64Array(n + 1);
    const streakI = new Int32Array(n), streakF = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      dk[i] = sorted[i].dk; inst[i] = finite(sorted[i].inst) ? sorted[i].inst : 0; foreign[i] = finite(sorted[i].foreign) ? sorted[i].foreign : 0;
      psI[i + 1] = psI[i] + inst[i]; psI2[i + 1] = psI2[i] + inst[i] * inst[i];
      psF[i + 1] = psF[i] + foreign[i]; psF2[i + 1] = psF2[i] + foreign[i] * foreign[i];
      streakI[i] = inst[i] > 0 ? (i > 0 ? streakI[i - 1] : 0) + 1 : 0;
      streakF[i] = foreign[i] > 0 ? (i > 0 ? streakF[i - 1] : 0) + 1 : 0;
    }
    out.set(symbol, { n, dk, inst, foreign, psI, psI2, psF, psF2, streakI, streakF, from: sorted[0].dk, to: sorted.at(-1).dk });
  }
  return out;
}

function run() {
  const mkt = MARKETS.KR;
  const costs = loadCosts();
  const bps = costs.table?.markets?.[mkt.costKey]?.roundTripBps;
  const meta = pass1(mkt);
  const flows = loadFlows();
  const numDates = meta.dates.length;
  const segDates = [[], [], []];
  meta.dates.forEach((d, i) => segDates[meta.segOf[i]].push(i));

  const mk = () => ({ n: 0, hits: 0, sumRet: 0, sumMfe: 0, sumMae: 0, samples: [] });
  const segs = [0, 1, 2];
  const accs = {};
  for (const def of mkt.defs) {
    accs[def.name] = { base: segs.map(mk), atoms: FLOW_ATOMS.map(() => segs.map(mk)),
      dc: segs.map(() => new Int32Array(numDates * NF)), dch: segs.map(() => new Int32Array(numDates * NF)),
      db: segs.map(() => new Int32Array(numDates * 2)) };
  }

  let usedSymbols = 0, skippedNoFlow = 0;
  const usedList = [];
  for (const sym of flows.keys()) {
    const fp = path.join(CANDLE_DIR, `${sym}_1D.json`);
    let rows;
    try { rows = JSON.parse(readFileSync(fp, 'utf8')).rows; } catch { skippedNoFlow++; continue; }
    if (!Array.isArray(rows) || rows.length < 150) { skippedNoFlow++; continue; }
    const ind = buildIndicators(rows);
    const n = ind.n;
    const fd = flows.get(sym);
    // bar 날짜(dk)별로 "직전 영업일까지"의 수급 인덱스
    const fIdx = new Int32Array(n).fill(-1);
    let p = -1;
    for (let i = 0; i < n; i++) {
      const dk = Math.floor(ind.t[i] / 86400000);
      while (p + 1 < fd.n && fd.dk[p + 1] < dk) p++;
      fIdx[i] = p;
    }
    const dayIdx = new Int32Array(n).fill(-1), segArr = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const di = meta.dateIndex.get(Math.floor(ind.t[i] / 86400000));
      if (di === undefined) continue;
      dayIdx[i] = di; segArr[i] = meta.segOf[di];
    }
    const flowMask = new Uint16Array(n);
    for (let i = 60; i < n; i++) {
      const j = fIdx[i];
      if (j < 20) continue;
      const w = 20;
      const meanI = (fd.psI[j + 1] - fd.psI[j + 1 - w]) / w;
      const vI = (fd.psI2[j + 1] - fd.psI2[j + 1 - w]) / w - meanI * meanI;
      const meanF = (fd.psF[j + 1] - fd.psF[j + 1 - w]) / w;
      const vF = (fd.psF2[j + 1] - fd.psF2[j + 1 - w]) / w - meanF * meanF;
      const zI = vI > 0 ? (fd.inst[j] - meanI) / Math.sqrt(vI) : null;
      const zF = vF > 0 ? (fd.foreign[j] - meanF) / Math.sqrt(vF) : null;
      let m = 0;
      if (zI != null && zI >= 1) m |= 1 << 0;
      if (zF != null && zF >= 1) m |= 1 << 1;
      if (fd.inst[j] > 0 && fd.foreign[j] > 0) m |= 1 << 2;
      if (zI != null && zF != null && zI >= 0.5 && zF >= 0.5) m |= 1 << 3;
      if (fd.streakI[j] >= 3) m |= 1 << 4;
      if (fd.streakF[j] >= 3) m |= 1 << 5;
      if (zI != null && zF != null && zI <= -1 && zF <= -1) m |= 1 << 6;
      const volOk = ind.pv20[i] > 0 && ind.v[i] >= 1.5 * ind.pv20[i];
      if (zI != null && zI >= 1 && volOk) m |= 1 << 7;
      if (zF != null && zF >= 1 && volOk) m |= 1 << 8;
      flowMask[i] = m;
    }
    for (const def of mkt.defs) {
      const acc = accs[def.name];
      const h = def.h;
      const fmax = rollingMax(ind.h, h), fmin = rollingMin(ind.l, h);
      for (let i = 60; i + h < n; i++) {
        if (dayIdx[i] < 0) continue;
        const entry = ind.o[i + 1], exit = ind.c[i + h];
        if (!(entry > 0) || !(exit > 0)) continue;
        const ret = exit / entry - 1;
        const y = ret >= def.thr ? 1 : 0;
        const mfe = fmax[i + h] / entry - 1, mae = fmin[i + h] / entry - 1;
        const seg = segArr[i], di = dayIdx[i];
        const b = acc.base[seg]; b.n++; b.hits += y; b.sumRet += ret; b.sumMfe += mfe; b.sumMae += mae; pushSample(b.samples, ret);
        acc.db[seg][di * 2]++; acc.db[seg][di * 2 + 1] += y;
        let mm = flowMask[i];
        while (mm) {
          const lb = mm & -mm; const a = 31 - Math.clz32(lb);
          const s = acc.atoms[a][seg]; s.n++; s.hits += y; s.sumRet += ret; s.sumMfe += mfe; s.sumMae += mae; pushSample(s.samples, ret);
          acc.dc[seg][di * NF + a]++; acc.dch[seg][di * NF + a] += y;
          mm ^= lb;
        }
      }
    }
    usedSymbols++; usedList.push(sym);
  }

  const segNames = ['TRAIN', 'VAL', 'OOS'];
  function clusterT(acc, seg, a) {
    let sum = 0, sum2 = 0, k = 0;
    for (const di of segDates[seg]) {
      const n = acc.dc[seg][di * NF + a]; if (n < 2) continue;
      const N = acc.db[seg][di * 2]; if (N < 5) continue;
      const d = acc.dch[seg][di * NF + a] / n - acc.db[seg][di * 2 + 1] / N;
      sum += d; sum2 += d * d; k++;
    }
    if (k < 3) return { t: null, days: k };
    const mean = sum / k; const sd = Math.sqrt(Math.max(0, (sum2 - sum * sum / k) / (k - 1)));
    if (!(sd > 0)) return { t: null, days: k };
    return { t: r2(mean / (sd / Math.sqrt(k))), days: k };
  }
  const out = {
    schemaVersion: 'pre-rally-kr-flows-v1', generatedAt: new Date().toISOString(), executionAuthority: 'NONE',
    data: { flowSymbolsAvailable: flows.size, symbolsUsed: usedSymbols, skippedNoCandle: skippedNoFlow, minRows: MIN_ROWS,
      krUniverse: 861, costBps: bps, costSha256: costs.sha256,
      note: 'ka10045 10년 백필 861/861 완료(2026-12-27 01:25 KST). 이력 minRows 미만(최근 상장 등) 종목만 제외. 당일 수급은 장 마감 후 공개이므로 i봉 시점에는 i-1영업일까지의 수급만 사용.' },
    definitions: {},
  };
  for (const def of mkt.defs) {
    const acc = accs[def.name];
    const baseOut = {};
    for (let s = 0; s < 3; s++) {
      const b = acc.base[s];
      baseOut[segNames[s]] = { n: b.n, hits: b.hits, baseRate: r2(b.n ? b.hits / b.n : null),
        meanRetPct: b.n ? r2((b.sumRet / b.n) * 100) : null, medianRetPct: b.n ? r2((medianOf(b.samples) ?? 0) * 100) : null };
    }
    const atomsOut = FLOW_ATOMS.map((a, ai) => {
      const per = {};
      for (let s = 0; s < 3; s++) {
        const sa = acc.atoms[ai][s], b = acc.base[s];
        const rate = sa.n ? sa.hits / sa.n : null;
        const br = b.n ? b.hits / b.n : null;
        const ct = clusterT(acc, s, ai);
        per[segNames[s]] = {
          n: sa.n, hits: sa.hits, rate: r2(rate), lift: rate != null && br ? r2(rate / br) : null,
          recall: sa.n && b.hits ? r2(sa.hits / b.hits) : null, coverage: b.n ? r2(sa.n / b.n) : null,
          meanRetPct: sa.n ? r2((sa.sumRet / sa.n) * 100) : null,
          meanMfePct: sa.n ? r2((sa.sumMfe / sa.n) * 100) : null, meanMaePct: sa.n ? r2((sa.sumMae / sa.n) * 100) : null,
          netAfterCostPct: sa.n ? r2((sa.sumRet / sa.n) * 100 - bps / 100) : null,
          clusterT: ct.t, clusterDays: ct.days,
        };
      }
      const T = per.TRAIN, V = per.VAL, O = per.OOS;
      const verdict = T.n < 300 ? 'INSUFFICIENT_DATA'
        : (T.lift >= 1.15 && T.clusterT >= 2 && V.lift != null && V.lift >= 1.05 && O.lift >= 1.10 && O.clusterT >= 2) ? 'CONSISTENT'
        : (T.lift >= 1.15 && T.clusterT >= 2 && !(O.lift >= 1.10 && O.clusterT >= 2)) ? 'TRAIN_ONLY(기각)'
        : (T.lift >= 1.15 && T.clusterT >= 2) ? 'PARTIAL' : 'NO_EDGE';
      return { id: a.id, name: a.name, rule: a.rule, verdict, ...per };
    });
    out.definitions[def.name] = { h: def.h, thr: def.thr, base: baseOut, atoms: atomsOut };
  }
  writeFileSync(OUT_JSON, JSON.stringify(out));

  // 보고서
  const L = [];
  L.push('# MARKET-WIDE PRE-RALLY DISCOVERY — KR 수급(C 항목) 원자 검증');
  L.push('');
  L.push(`- 생성: ${new Date().toISOString()} / 실행권한 NONE`);
  L.push(`- 수급 데이터: \`/opt/stock-app/data/ml/flows\` (키움 ka10045, 10년 백필 861/861 완료 2026-12-27 01:25 KST). 이력 ${MIN_ROWS}행 이상 종목만 사용 → **사용 ${usedSymbols}종목 / KR 유니버스 861** (이력 부족 ${861 - usedSymbols}종목 제외)`);
  L.push('- 룩어헤드 금지: i봉 종가 시점에는 i-1영업일까지의 수급만 사용(당일 수급은 장 마감 후 공개)');
  L.push('- 판정 기준은 보고서 A와 동일: TRAIN n≥300·lift≥1.15·t≥2 / VAL lift≥1.05 / OOS lift≥1.10·t≥2');
  L.push('');
  L.push('## 표본 범위');
  L.push('');
  L.push(`백필은 KR 유니버스 861/861 종목 완료. 그중 수급 이력이 ${MIN_ROWS}행 이상인 ${usedSymbols}종목을 평가했고 ${861 - usedSymbols}종목은 이력 부족(최근 상장 등)으로 제외했다. 18회 시도(9원자×2정의) 무보정 결과이므로 채택 전 다중검정 보정이 필요하다.`);
  L.push('');
  for (const [dn, dd] of Object.entries(out.definitions)) {
    L.push(`## KR · ${dn === '5d_10' ? '5거래일 +10%' : '20거래일 +20%'}`);
    L.push('');
    L.push('| 수급 원자 | 규칙 | TRAIN n | TRAIN lift | TRAIN t | VAL lift | OOS lift | OOS t | OOS 평균수익 | 비용후 | 판정 |');
    L.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|');
    for (const a of dd.atoms) {
      L.push(`| ${a.name} | ${a.rule} | ${a.TRAIN.n.toLocaleString()} | ${a.TRAIN.lift ?? '-'} | ${a.TRAIN.clusterT ?? '-'} | ${a.VAL.lift ?? '-'} | ${a.OOS.lift ?? '-'} | ${a.OOS.clusterT ?? '-'} | ${a.OOS.meanRetPct ?? '-'}% | ${a.OOS.netAfterCostPct ?? '-'}% | ${a.verdict} |`);
    }
    L.push('');
    L.push(`기준선(TRAIN/OOS 급등확률): ${dd.base.TRAIN.baseRate}% / ${dd.base.OOS.baseRate}%`);
    L.push('');
  }
  writeFileSync(OUT_MD, L.join('\n'));
  console.log('saved', OUT_JSON, OUT_MD);
  console.log(JSON.stringify({ usedSymbols, flowSymbolsAvailable: flows.size }));
  for (const [dn, dd] of Object.entries(out.definitions)) for (const a of dd.atoms) console.log(dn, a.name, 'T', a.TRAIN.n, a.TRAIN.lift, a.TRAIN.clusterT, '| O', a.OOS.lift, a.OOS.clusterT, a.verdict);
}

run();
