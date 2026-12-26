#!/usr/bin/env node
/**
 * MARKET-WIDE PRE-RALLY DISCOVERY — 보고서 B 상위 조합의 포트폴리오 시뮬레이션 + 5구간 일관성
 *
 * 목적: 조건별 "평균 미래수익"을 넘어서, 자본 100% 한도·1포지션 순차·리스크 기반 비중으로 실제 굴렸을 때의
 *       거래 수, 연간 수익, MDD, 수용률(acceptRate), 시간 5등분 구간 일관성을 측정한다.
 *
 * 규칙(기존 토너먼트와 동일한 관례):
 *  - 진입: 조건 충족 i봉 → i+1봉 시가. 손절: entry - 1.5*ATR14[i] (장중 저가 터치 시 손절가 체결, 갭이면 시가).
 *  - 청산: i+h봉 종가(시간청산) 또는 손절 먼저. 손절·목표 동시 터치는 손절 우선.
 *  - 비중: w = min(1, 1.5% / 손절폭%) (거래당 자본 리스크 1.5%). 레버리지 금지(최대 100%).
 *  - 비용: 승인 비용표 왕복 bp (w 에 비례) — sha256 승인 확인 후에만 실행.
 *  - 동시 신호: 1포지션 순차(청산 전 재진입 금지). 청산 전 신호는 건너뛰고 acceptRate 로 기록.
 *  - 구간: 날짜 기준 5등분 → 구간별 거래 수·평균 순손익·양수 구간 수.
 *  - 실행권한 없음. 읽기 전용.
 *
 * 실행: node ops/signal-research/pre-rally-portfolio.mjs [--market=KR] [--top=3]
 * 출력: data/pre-rally-study/portfolio-<MARKET>.json, docs/reports/market-wide-pre-rally-report-E-2026-12-26.md
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { MARKETS, ATOMS, loadCosts, buildIndicators, pass1, computeMask, finite } from './pre-rally-events.mjs';

const ROOT = '/root/seungjae20260713';
const IN_DIR = path.join(ROOT, 'data/pre-rally-study');
const OUT_MD = path.join(ROOT, 'docs/reports/market-wide-pre-rally-report-E-2026-12-26.md');
const PRIMARY = { KR: '5d_10', US: '5d_10', SPOT: '1d_10', FUTURES: '24h_10' };
const ATOM_IDX = Object.fromEntries(ATOMS.map((a) => [a.name, a.id]));
const TOP_N = Number((process.argv.find((a) => a.startsWith('--top=')) || '--top=3').split('=')[1]);
const REQ_MARKET = (process.argv.find((a) => a.startsWith('--market=')) || '').split('=')[1] || null;

const r2 = (x) => (finite(x) ? Math.round(x * 1e4) / 1e4 : null);
const r4 = (x) => (finite(x) ? Math.round(x * 1e5) / 1e5 : null);
const hsh = (k) => { const s = Math.sin(k * 12.9898 + 78.233) * 43758.5453; return s - Math.floor(s); };

function simMarket(name) {
  const mkt = MARKETS[name];
  const defName = PRIMARY[name];
  const def = mkt.defs.find((d) => d.name === defName);
  const costs = loadCosts();
  const bps = costs.table?.markets?.[mkt.costKey]?.roundTripBps;
  if (!finite(bps)) throw new Error('COST_MISSING');

  const cb = JSON.parse(readFileSync(path.join(IN_DIR, `combos-${name}.json`), 'utf8'));
  const cd = cb.definitions[defName];
  const pick = [...new Map([...(cd.consistentCombos ?? []), ...(cd.topCombos ?? [])].map((x) => [x.name, x])).values()]
    .filter((c) => c.verdict === 'CONSISTENT' && c.qTrain != null && c.qTrain < 0.05)
    .sort((a, b) => (b.TRAIN.lift ?? 0) - (a.TRAIN.lift ?? 0));
  const targets = pick.slice(0, TOP_N);
  // 4개 시장 공통 조합도 대상에 포함(있으면)
  const commonName = 'vol_ge_3.0x+rs_strong_10+ma_stack';
  if (!targets.some((t) => t.name === commonName)) {
    const c = pick.find((x) => x.name === commonName);
    if (c) targets.push(c);
  }
  const maskOf = (cname) => cname.split('+').reduce((m, an) => m | (1 << ATOM_IDX[an]), 0);

  const meta = pass1(mkt);
  const numDates = meta.dates.length;
  const trades = Object.fromEntries(targets.map((t) => [t.name, []]));
  const tmask = Object.fromEntries(targets.map((t) => [t.name, maskOf(t.name)]));

  for (const f of meta.files) {
    let rows;
    try { rows = JSON.parse(readFileSync(path.join(mkt.dir, f), 'utf8')).rows; } catch { continue; }
    if (!Array.isArray(rows) || rows.length < 150) continue;
    const ind = buildIndicators(rows);
    const n = ind.n;
    const mask = computeMask(ind, meta.med, null);
    for (const t of targets) {
      const need = tmask[t.name];
      for (let i = 61; i + def.h < n; i++) {
        if ((mask[i] & need) !== need) continue;
        const entry = ind.o[i + 1];
        if (!(entry > 0) || !(ind.atr[i] > 0)) continue;
        const di = meta.dateIndex.get(Math.floor(ind.t[i] / 86400000));
        if (di === undefined) continue;
        const stop = entry - 1.5 * ind.atr[i];
        const stopPct = ((entry - stop) / entry) * 100;
        if (!(stopPct > 0.2)) continue; // 손절폭이 0.2% 미만이면 비중 폭주 → 제외(현실적 체결 불가)
        const w = Math.min(1, 1.5 / stopPct);
        let exitIdx = i + def.h, exitPrice = ind.c[i + def.h], stopped = false;
        for (let j = i + 1; j <= i + def.h; j++) {
          if (ind.l[j] <= stop) { exitIdx = j; exitPrice = ind.o[j] < stop ? ind.o[j] : stop; stopped = true; break; }
        }
        if (!(exitPrice > 0)) continue;
        const gross = exitPrice / entry - 1;
        const net = w * (gross - bps / 1e4);
        trades[t.name].push({ di, t0: ind.t[i + 1], t1: ind.t[exitIdx], entry, exit: exitPrice, w, stopPct,
          grossPct: gross * 100, netPct: net * 100, stopped, key: Math.floor(ind.t[i] / 1000) + i });
      }
    }
  }

  const foldEdges = Array.from({ length: 6 }, (_, k) => Math.floor((numDates * k) / 5));
  const foldOf = (di) => { for (let k = 0; k < 5; k++) if (di >= foldEdges[k] && di < foldEdges[k + 1]) return k; return 4; };
  const spanYears = (meta.dates.at(-1) - meta.dates[0] + 1) / 365;

  const out = { schemaVersion: 'pre-rally-portfolio-v1', market: name, definition: defName, h: def.h, thr: def.thr,
    generatedAt: new Date().toISOString(), executionAuthority: 'NONE',
    cost: { key: mkt.costKey, bps, proxy: mkt.costProxy, sha256: costs.sha256 },
    rules: { entry: 'i+1 시가', stop: 'entry - 1.5*ATR14', exit: `i+${def.h} 종가 또는 손절`, weight: 'w=min(1,1.5%/stopPct)', maxExposure: '100%(레버리지 없음)', concurrency: '1포지션 순차', spanYears: r2(spanYears) },
    combos: {} };

  for (const t of targets) {
    const raw = trades[t.name].sort((a, b) => (a.t0 - b.t0) || (hsh(a.key) - hsh(b.key)));
    // raw: 신호 전부 독립 평가
    const rawMeanNet = raw.length ? raw.reduce((s, x) => s + x.netPct, 0) / raw.length : null;
    // 포트폴리오: 1포지션 순차
    let lastExit = -Infinity, eq = 1, peak = 1, mdd = 0;
    const accepted = [];
    for (const x of raw) {
      if (x.t0 <= lastExit) continue;
      accepted.push(x);
      lastExit = x.t1;
      eq *= (1 + x.netPct / 100);
      if (eq > peak) peak = eq;
      const dd = (1 - eq / peak) * 100;
      if (dd > mdd) mdd = dd;
    }
    const nets = accepted.map((x) => x.netPct);
    const meanNet = nets.length ? nets.reduce((a, b) => a + b, 0) / nets.length : null;
    const sd = nets.length > 1 ? Math.sqrt(nets.reduce((s, x) => s + (x - meanNet) ** 2, 0) / (nets.length - 1)) : null;
    const tStat = sd && nets.length > 1 ? meanNet / (sd / Math.sqrt(nets.length)) : null;
    const folds = Array.from({ length: 5 }, () => ({ n: 0, sum: 0 }));
    for (const x of accepted) { const k = foldOf(x.di); folds[k].n++; folds[k].sum += x.netPct; }
    const foldsOut = folds.map((f, i) => ({ fold: i, n: f.n, meanNetPct: f.n ? r2(f.sum / f.n) : null }));
    const compAnnual = accepted.length ? (Math.pow(eq, 1 / spanYears) - 1) * 100 : null;
    const best = accepted.reduce((m, x) => Math.max(m, x.netPct), -Infinity);
    const worst = accepted.reduce((m, x) => Math.min(m, x.netPct), Infinity);

    out.combos[t.name] = {
      trainLift: t.TRAIN.lift, oosLift: t.OOS.lift,
      rawSignals: raw.length, rawMeanNetPct: r2(rawMeanNet),
      trades: accepted.length, skipped: raw.length - accepted.length,
      acceptRatePct: raw.length ? r2((accepted.length / raw.length) * 100) : null,
      tradesPerYear: accepted.length ? r2(accepted.length / spanYears) : null,
      meanNetPct: r2(meanNet), tStat: r2(tStat), winRatePct: nets.length ? r2((nets.filter((x) => x > 0).length / nets.length) * 100) : null,
      stopExitSharePct: accepted.length ? r2((accepted.filter((x) => x.stopped).length / accepted.length) * 100) : null,
      bestTradePct: finite(best) ? r2(best) : null, worstTradePct: finite(worst) ? r2(worst) : null,
      equityMultiple: r2(eq), annualCompoundPct: r2(compAnnual), mddPct: r2(mdd),
      folds: foldsOut, foldsPositive: foldsOut.filter((f) => f.meanNetPct != null && f.meanNetPct > 0).length,
    };
    console.log(`[${name}] ${t.name} trades=${accepted.length} (raw ${raw.length}) meanNet=${r2(meanNet)}% t=${r2(tStat)} comp=${r2(compAnnual)}% mdd=${r2(mdd)}% folds+ ${out.combos[t.name].foldsPositive}/5`);
  }
  writeFileSync(path.join(IN_DIR, `portfolio-${name}.json`), JSON.stringify(out));
  return out;
}

const targets = REQ_MARKET ? [REQ_MARKET] : Object.keys(PRIMARY);
const results = {};
for (const m of targets) {
  const t0 = Date.now();
  results[m] = simMarket(m);
  console.log(`[${m}] elapsed ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

// 보고서(전 시장 파일 존재 시 모두 합쳐 작성)
const L = [];
L.push('# MARKET-WIDE PRE-RALLY DISCOVERY — 보고서 E: 상위 조합 포트폴리오 시뮬레이션 + 5구간 일관성');
L.push('');
L.push(`- 생성: ${new Date().toISOString()} / 실행권한 NONE`);
L.push('- 조건 충족 i봉 → i+1 시가 진입, 손절 entry−1.5×ATR14, 청산 i+h 종가(또는 손절 선행). 비중 w=min(1,1.5%/손절폭%), 최대 100%, 1포지션 순차, 승인 비용표 왕복 bp 차감.');
L.push('- 시간 5등분 구간별 거래 수·평균 순손익 → 5구간 중 양수 구간 수를 기록.');
L.push('');
for (const m of Object.keys(PRIMARY)) {
  let p;
  try { p = JSON.parse(readFileSync(path.join(IN_DIR, `portfolio-${m}.json`), 'utf8')); } catch { continue; }
  L.push(`## ${m} · ${p.definition === '5d_10' ? '5거래일 +10%' : p.definition === '1d_10' || p.definition === '24h_10' ? '24시간 +10%' : p.definition} (기간 ${p.rules.spanYears}년, 비용 ${p.cost.bps}bp${p.cost.proxy ? ', 대리' : ''})`);
  L.push('');
  L.push('| 조합 | 신호(원) | 거래 | 수용률 | 연 거래 | 평균 순손익 | t | 승률 | 손절청산 | 최악 | 연복리 | MDD | 5구간 양수 |');
  L.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const [cn, c] of Object.entries(p.combos)) {
    L.push(`| ${cn} | ${c.rawSignals.toLocaleString()} | ${c.trades.toLocaleString()} | ${c.acceptRatePct}% | ${c.tradesPerYear} | ${c.meanNetPct}% | ${c.tStat} | ${c.winRatePct}% | ${c.stopExitSharePct}% | ${c.worstTradePct}% | ${c.annualCompoundPct}% | ${c.mddPct}% | ${c.foldsPositive}/5 |`);
  }
  L.push('');
  L.push('| 조합 | 구간1 | 구간2 | 구간3 | 구간4 | 구간5 |');
  L.push('|---|---:|---:|---:|---:|---:|');
  for (const [cn, c] of Object.entries(p.combos)) {
    L.push(`| ${cn} | ${c.folds.map((f) => (f.meanNetPct == null ? '-' : `${f.meanNetPct}% (n ${f.n})`)).join(' | ')} |`);
  }
  L.push('');
}
L.push('## 해석 주의');
L.push('');
L.push('1. 조합은 TRAIN 구간에서 선택됐고, 이 시뮬레이션은 전 기간을 포함한다 → 선택 표본(TRAIN)이 섞여 있다. OOS만의 성과는 보고서 B의 OOS lift·비용후 값으로 확인해야 한다.');
L.push('2. 1포지션 순차·수용률 때문에 신호의 상당수가 건너뛰어진다(acceptRate). 신호 수가 아니라 실제 체결된 거래의 성과가 위 값이다.');
L.push('3. 연복리·MDD는 자본 100% 한도·고정 비중 모델의 결과이며, 슬리피지·체결 지연·유동성 충격은 포함하지 않는다.');
L.push('4. 생존편향(현재 상장 종목만)이 있다.');
L.push('');
L.push('실행권한: NONE.');
writeFileSync(OUT_MD, L.join('\n'));
console.log('saved', OUT_MD);
