#!/usr/bin/env node
/**
 * MARKET-WIDE PRE-RALLY DISCOVERY — 보고서 B 생성기 (특징 조합·다중검정 보정·국면 분해)
 * 입력: data/pre-rally-study/combos-<MARKET>.json, events-<MARKET>.json
 * 출력: docs/reports/market-wide-pre-rally-report-B-2026-12-26.md
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = '/root/seungjae20260713';
const IN_DIR = path.join(ROOT, 'data/pre-rally-study');
const OUT = path.join(ROOT, 'docs/reports/market-wide-pre-rally-report-B-2026-12-26.md');
const MARKETS = ['KR', 'US', 'SPOT', 'FUTURES'];
const DEF_LABEL = { '5d_10': '5거래일 +10%', '20d_20': '20거래일 +20%', '1d_10': '24시간 +10%', '7d_20': '7일 +20%', '24h_10': '24시간 +10%' };
const num = (x, d = 2) => (x == null ? '-' : Number(x).toFixed(d));

const combos = {}, events = {};
for (const m of MARKETS) {
  combos[m] = JSON.parse(readFileSync(path.join(IN_DIR, `combos-${m}.json`), 'utf8'));
  events[m] = JSON.parse(readFileSync(path.join(IN_DIR, `events-${m}.json`), 'utf8'));
}

const L = [];
L.push('# MARKET-WIDE PRE-RALLY DISCOVERY — 보고서 B: 가장 유망한 조합(단일·2개·3개)');
L.push('');
L.push(`- 생성: ${new Date().toISOString()} / 실행권한 NONE(연구 기록 전용)`);
L.push('- 조합 후보는 **사전 전수 열거**: 핵심 원자 16개에서 2개 조합 120개, 3개 조합 560개 = 시장·정의마다 680개(사후 선택 아님).');
L.push('- 순위는 TRAIN lift 로만. VAL/OOS 는 검증 전용. 판정: TRAIN n≥300·lift≥1.15·t≥2 / VAL lift≥1.05 / OOS lift≥1.10·t≥2 → CONSISTENT');
L.push('- 다중검정: 시장×정의 가족(원자 16~20 + 조합 680)에 대해 Bonferroni 와 BH-FDR q값을 TRAIN t값에서 계산.');
L.push('- 국면: 날짜별 시장 중위수 20봉 수익률 > +2% = UP, < -2% = DOWN, 그 외 FLAT.');
L.push('- 수익은 i+1봉 시가 진입 → i+h봉 종가, 승인 비용표 왕복 bp 차감.');
L.push('');

/* 1. 시장·정의별 요약 */
L.push('## 1. 시장·정의별 조합 판정 요약');
L.push('');
L.push('| 시장 | 정의 | 기본 급등확률(TRAIN/OOS) | 시험 조합 | CONSISTENT | 그중 FDR q<0.05 | TRAIN만(기각) | 효과없음 | 표본부족 | 최고 단일 lift(OOS) | 최고 조합 lift(OOS) |');
L.push('|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|');
for (const m of MARKETS) {
  for (const [dn, dd] of Object.entries(combos[m].definitions)) {
    const evDef = events[m].definitions[dn];
    const bestAtom = Math.max(...evDef.atoms.filter((a) => a.TRAIN.n >= 300).map((a) => a.OOS.lift ?? 0));
    const cons = dd.consistentCombos ?? [];
    const bestCombo = cons.length ? Math.max(...cons.map((c) => c.OOS.lift ?? 0)) : null;
    L.push(`| ${m} | ${DEF_LABEL[dn] ?? dn} | ${num(dd.base.TRAIN.baseRate * 100)}% / ${num(dd.base.OOS.baseRate * 100)}% | ${dd.testedCombos} | ${dd.consistentCount} | ${dd.consistentFdrCount} | ${dd.verdictCounts['TRAIN_ONLY(기각)'] ?? 0} | ${dd.verdictCounts.NO_EDGE ?? 0} | ${dd.verdictCounts.INSUFFICIENT_DATA ?? 0} | ${num(bestAtom)} | ${bestCombo == null ? '-' : num(bestCombo)} |`);
  }
}
L.push('');
L.push('해석 주의: 조합은 원자를 공유하므로(예: vol_ge_2.0x ⊂ vol_ge_3.0x) 337개 CONSISTENT가 337개의 독립 발견이 아니다. 서로 다른 신호가 아니라 같은 신호의 변형이다.');
L.push('');

/* 2. 조합 상위 */
for (const m of MARKETS) {
  L.push(`## 2-${MARKETS.indexOf(m) + 1}. ${m} 상위 조합 (TRAIN lift 순) + 단일 비교`);
  L.push('');
  for (const [dn, dd] of Object.entries(combos[m].definitions)) {
    const evDef = events[m].definitions[dn];
    const singleCons = evDef.atoms.filter((a) => a.TRAIN.n >= 300 && a.TRAIN.lift >= 1.15 && a.VAL.lift >= 1.05 && a.OOS.lift >= 1.10 && a.OOS.clusterT >= 2)
      .sort((x, y) => (y.TRAIN.lift ?? 0) - (x.TRAIN.lift ?? 0));
    L.push(`### ${m} · ${DEF_LABEL[dn] ?? dn}`);
    L.push('');
    L.push('**단일 특징(CONSISTENT)**');
    L.push('');
    L.push('| 특징 | TRAIN lift | OOS lift | OOS t | OOS 발생률 | OOS 평균수익 | 비용후 |');
    L.push('|---|---:|---:|---:|---:|---:|---:|');
    if (singleCons.length === 0) L.push('| (없음) | - | - | - | - | - | - |');
    for (const a of singleCons.slice(0, 10)) {
      L.push(`| ${a.name} | ${num(a.TRAIN.lift)} | ${num(a.OOS.lift)} | ${num(a.OOS.clusterT, 1)} | ${num(a.OOS.rate * 100)}% | ${num(a.OOS.meanRetPct)}% | ${num(a.OOS.netAfterCostPct)}% |`);
    }
    L.push('');
    L.push('**조합 상위 15 (TRAIN lift 순, TRAIN n≥100)**');
    L.push('');
    L.push('| # | 조합 | 종류 | TRAIN n | TRAIN lift | TRAIN t | q(FDR) | VAL lift | OOS lift | OOS t | OOS n | OOS 평균수익 | MFE | MAE | 비용후 | 판정 |');
    L.push('|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|');
    dd.topCombos.slice(0, 15).forEach((c, i) => {
      L.push(`| ${i + 1} | ${c.name} | ${c.kind === 'pair' ? '2개' : '3개'} | ${c.TRAIN.n.toLocaleString()} | ${num(c.TRAIN.lift)} | ${num(c.TRAIN.clusterT, 1)} | ${c.qTrain == null ? '-' : Number(c.qTrain).toExponential(1)} | ${num(c.VAL.lift)} | ${num(c.OOS.lift)} | ${num(c.OOS.clusterT, 1)} | ${c.OOS.n.toLocaleString()} | ${num(c.OOS.meanRetPct)}% | ${num(c.OOS.meanMfePct)}% | ${num(c.OOS.meanMaePct)}% | ${num(c.OOS.netAfterCostPct)}% | ${c.verdict} |`);
    });
    L.push('');
    // 국면 분해(상위 CONSISTENT 조합 중 3개)
    const rc = dd.regimeCombos.slice(0, 3);
    if (rc.length) {
      L.push('**국면 분해(시장 전체 기준: UP/FLAT/DOWN — 같은 날짜의 시장 중위수 20봉 수익률 기준)**');
      L.push('');
      L.push('| 조합 | TRAIN UP lift (n) | TRAIN FLAT lift (n) | TRAIN DOWN lift (n) | OOS UP lift (n) | OOS FLAT lift (n) | OOS DOWN lift (n) |');
      L.push('|---|---:|---:|---:|---:|---:|---:|');
      for (const c of rc) {
        const g = (seg, reg) => { const x = c.byRegime[reg]?.[seg]; return x ? `${num(x.lift)} (${x.n.toLocaleString()})` : '-'; };
        L.push(`| ${c.name} | ${g('TRAIN', 'UP')} | ${g('TRAIN', 'FLAT')} | ${g('TRAIN', 'DOWN')} | ${g('OOS', 'UP')} | ${g('OOS', 'FLAT')} | ${g('OOS', 'DOWN')} |`);
      }
      L.push('');
    }
  }
}

/* 3. 시장 공통 조합 */
L.push('## 3. 시장 공통 조합');
L.push('');
const primaryDef = { KR: '5d_10', US: '5d_10', SPOT: '1d_10', FUTURES: '24h_10' };
const cons6 = {};
for (const m of MARKETS) {
  const dd = combos[m].definitions[primaryDef[m]];
  cons6[m] = new Set((dd.consistentCombos ?? []).filter((c) => c.qTrain != null && c.qTrain < 0.05).map((c) => c.name));
}
const allNames = new Set([...MARKETS].flatMap((m) => [...cons6[m]]));
const common = [...allNames].filter((n) => MARKETS.every((m) => cons6[m].has(n)));
const countBy = [...allNames].map((n) => ({ n, c: MARKETS.filter((m) => cons6[m].has(n)).length })).sort((a, b) => b.c - a.c);
L.push(`4개 시장 공통(FDR q<0.05 + CONSISTENT): ${common.length ? common.join(', ') : '없음'}`);
L.push('');
L.push('시장별 상위(2개 이상 시장 일치) 목록:');
L.push('');
for (const x of countBy.filter((x) => x.c >= 2 && x.c < 4).slice(0, 15)) {
  L.push(`- ${x.n} — ${MARKETS.filter((m) => cons6[m].has(x.n)).join(', ')} (${x.c}개 시장)`);
}
L.push('');

/* 4. 비용 후 성과 양수 조합 */
L.push('## 4. 비용 차감 후 평균 미래수익이 양수인 조합 (OOS)');
L.push('');
L.push('단순 평균 미래수익(조건 충족 시 i+1 시가 진입 → i+h 종가)에서 승인 왕복 비용을 뺀 값. 포트폴리오 시뮬레이션이 아니므로 MDD·체결·동시신호 용량은 별도 검증이 필요하다.');
L.push('');
L.push('| 시장 | 정의 | 조건 | OOS n | OOS lift | OOS 비용후 | TRAIN 비용후 | q(FDR) |');
L.push('|---|---|---|---:|---:|---:|---:|---:|');
let positiveCount = 0;
for (const m of MARKETS) {
  for (const [dn, dd] of Object.entries(combos[m].definitions)) {
    const pos = (dd.consistentCombos ?? []).filter((c) => c.OOS.netAfterCostPct > 0).sort((a, b) => b.OOS.netAfterCostPct - a.OOS.netAfterCostPct).slice(0, 5);
    for (const c of pos) {
      positiveCount++;
      L.push(`| ${m} | ${DEF_LABEL[dn] ?? dn} | ${c.name} | ${c.OOS.n.toLocaleString()} | ${num(c.OOS.lift)} | ${num(c.OOS.netAfterCostPct)}% | ${num(c.TRAIN.netAfterCostPct)}% | ${c.qTrain == null ? '-' : Number(c.qTrain).toExponential(1)} |`);
    }
  }
}
if (positiveCount === 0) L.push('| - | - | (OOS 비용후 양수 조합 없음) | - | - | - | - | - |');
L.push('');

/* 5. 다중검정 요약 */
L.push('## 5. 다중검정 보정 요약');
L.push('');
L.push('| 시장 | 정의 | 시험 수(원자+조합) | CONSISTENT | 그중 FDR q<0.05 | 최소 q값 | 단일 Bonferroni 통과 수 |');
L.push('|---|---|---:|---:|---:|---:|---:|');
for (const m of MARKETS) {
  for (const [dn, dd] of Object.entries(combos[m].definitions)) {
    const qs = (dd.fdrExamples ?? []).map((x) => x.qTrain).filter((x) => x != null);
    const minQ = qs.length ? Math.min(...qs) : null;
    const bonf = (dd.fdrExamples ?? []).filter((x) => x.bonferroniTrain != null && x.bonferroniTrain < 0.05).length;
    L.push(`| ${m} | ${DEF_LABEL[dn] ?? dn} | ${dd.testedCombos + (m === 'FUTURES' ? 20 : 16)} | ${dd.consistentCount} | ${dd.consistentFdrCount} | ${minQ == null ? '-' : Number(minQ).toExponential(1)} | ${bonf} |`);
  }
}
L.push('');
L.push('보정 후에도 남는 조합이 다수이지만, 이는 조합 간 상관(같은 원자 공유) 때문에 유효 독립시험 수가 훨씬 작기 때문이다. 통계적으로는 "이긴다"가 아니라 "원자 수준 신호가 조합에서도 유지된다"로 읽는 것이 맞다.');
L.push('');

/* 6. 한계 */
L.push('## 6. 한계');
L.push('');
L.push('1. 조합 간 중복(원자 공유) → CONSISTENT 개수를 독립 발견 수로 해석하면 안 된다.');
L.push('2. 포트폴리오 시뮬레이션 없음: 동시 신호 용량·포지션 크기·MDD·연속 거래를 계산하지 않았다. 평균 미래수익은 조건별 독립 평가다.');
L.push('3. 생존편향(현재 상장 종목만), 상장폐지·거래정지 미포함.');
L.push('4. C(수급)·호가·CVD·청산·섹터·지수 데이터 부재 → 조합은 A/B/D(시장 중위수 대비)·FUTURES 펀딩 일부에만 기반.');
L.push('5. SPOT 24시간 정의는 OOS 기본확률이 1.92%로 낮아 lift 추정 분산이 크다(조합 n이 수백 수준).');
L.push('6. 이 문서의 어떤 수치도 실전 후보 승인으로 해석하지 않는다. 승인은 별도 검증(용량·체결·비용 스트레스·WF) 후에만.');
L.push('');
L.push('---');
L.push('실행권한: NONE.');

writeFileSync(OUT, L.join('\n'));
const summary = {};
for (const m of MARKETS) summary[m] = Object.fromEntries(Object.entries(combos[m].definitions).map(([dn, dd]) => [dn, {
  tested: dd.testedCombos, consistent: dd.consistentCount, consistentFdr: dd.consistentFdrCount,
  topCombo: dd.topCombos[0] ? { name: dd.topCombos[0].name, trainLift: dd.topCombos[0].TRAIN.lift, oosLift: dd.topCombos[0].OOS.lift, oosNet: dd.topCombos[0].OOS.netAfterCostPct, verdict: dd.topCombos[0].verdict } : null,
}]));
writeFileSync(path.join(IN_DIR, 'summary-B.json'), JSON.stringify({ schemaVersion: 'pre-rally-summary-B-v1', generatedAt: new Date().toISOString(), executionAuthority: 'NONE', byMarket: summary }));
console.log('saved', OUT);
console.log('4시장 공통 조합:', common.join(', ') || 'none');
