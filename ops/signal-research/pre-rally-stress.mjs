#!/usr/bin/env node
/**
 * MARKET-WIDE PRE-RALLY DISCOVERY — 비용 스트레스(+50%, 2배) 점검
 * 입력: data/pre-rally-study/events-<MARKET>.json, combos-<MARKET>.json (이미 계산된 조건별 평균 미래수익)
 * 출력: docs/reports/market-wide-pre-rally-stress-2026-12-26.md
 *
 * 규칙: 평균 미래수익(비용 전)에서 승인 비용표 왕복 bp × 배수를 차감해 양수 유지 여부를 센다.
 *       여기서 비용 배수는 왕복 비용(수수료+세금+스프레드+슬리피지) 전체에 적용한다(보수적).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = '/root/seungjae20260713';
const IN_DIR = path.join(ROOT, 'data/pre-rally-study');
const OUT = path.join(ROOT, 'docs/reports/market-wide-pre-rally-stress-2026-12-26.md');
const MARKETS = ['KR', 'US', 'SPOT', 'FUTURES'];
const PRIMARY = { KR: '5d_10', US: '5d_10', SPOT: '1d_10', FUTURES: '24h_10' };
const MULT = [1, 1.5, 2];
const num = (x, d = 2) => (x == null || !Number.isFinite(x) ? '-' : Number(x).toFixed(d));

const L = [];
L.push('# MARKET-WIDE PRE-RALLY DISCOVERY — 비용 스트레스 점검 (+50%, 2배)');
L.push('');
L.push(`- 생성: ${new Date().toISOString()} / 실행권한 NONE`);
L.push('- 대상: 보고서 A·B에서 CONSISTENT 로 남은 단일 원자와 상위 조합(저장된 것). OOS 구간 평균 미래수익(비용 전)에서 왕복 비용×배수를 차감.');
L.push('- 해석: 배수를 올려도 양수가 유지되는 조건만 "비용 여유"가 있다고 본다. 고정 지평 평균이므로 포트폴리오 성과는 보고서 E 참조.');
L.push('');

for (const m of MARKETS) {
  const ev = JSON.parse(readFileSync(path.join(IN_DIR, `events-${m}.json`), 'utf8'));
  const cb = JSON.parse(readFileSync(path.join(IN_DIR, `combos-${m}.json`), 'utf8'));
  const def = PRIMARY[m];
  const bps = ev.cost.roundTripBps;
  const atoms = ev.definitions[def].atoms.filter((a) => a.TRAIN.n >= 300 && a.TRAIN.lift >= 1.15 && a.TRAIN.clusterT >= 2 && a.VAL.lift >= 1.05 && a.OOS.lift >= 1.10 && a.OOS.clusterT >= 2);
  const combos = (cb.definitions[def].consistentCombos ?? []).filter((c) => c.qTrain != null && c.qTrain < 0.05);
  L.push(`## ${m} · ${def} (왕복 비용 ${bps}bp${ev.cost.proxy ? ', 대리' : ''})`);
  L.push('');
  L.push('| 구분 | 조건 | OOS 평균수익(비용 전) | 1.0× | 1.5× | 2.0× |');
  L.push('|---|---|---:|---:|---:|---:|');
  const counts = { atom: [0, 0, 0], combo: [0, 0, 0], atomN: atoms.length, comboN: combos.length };
  const rows = [];
  for (const a of atoms) {
    const gross = a.OOS.meanRetPct;
    if (gross == null) continue;
    const nets = MULT.map((k) => gross - (bps / 100) * k);
    nets.forEach((v, i) => { if (v > 0) counts.atom[i]++; });
    rows.push({ kind: '단일 원자', name: a.name, gross, nets });
  }
  for (const c of combos) {
    const gross = c.OOS.meanRetPct;
    if (gross == null) continue;
    const nets = MULT.map((k) => gross - (bps / 100) * k);
    nets.forEach((v, i) => { if (v > 0) counts.combo[i]++; });
    rows.push({ kind: '조합', name: c.name, gross, nets });
  }
  rows.sort((a, b) => b.gross - a.gross);
  for (const r of rows.slice(0, 12)) {
    L.push(`| ${r.kind} | ${r.name} | ${num(r.gross)}% | ${num(r.nets[0])}% | ${num(r.nets[1])}% | ${num(r.nets[2])}% |`);
  }
  L.push('');
  L.push(`- 양수 유지 수: **단일 원자** 1.0× ${counts.atom[0]}/${counts.atomN} · 1.5× ${counts.atom[1]} · 2.0× ${counts.atom[2]}  |  **상위 조합** 1.0× ${counts.combo[0]}/${counts.comboN} · 1.5× ${counts.combo[1]} · 2.0× ${counts.combo[2]}`);
  L.push('');
}
L.push('## 결론');
L.push('');
L.push('- 비용 1.0×에서 양수인 조건 다수는 1.5×~2.0×에서 상당수 탈락한다. 조건이 "비용 여유"를 갖는지 조건별로 확인해야 하며, 대리 비용(SPOT 20bp, FUTURES 12bp)은 실제 체결 비용과 다를 수 있다.');
L.push('- 이 점검은 고정 지평 평균 기준이다. 손절·용량을 포함한 포트폴리오 기준(보고서 E)에서는 더 약해진다.');
L.push('');
L.push('실행권한: NONE.');
writeFileSync(OUT, L.join('\n'));
console.log('saved', OUT);
