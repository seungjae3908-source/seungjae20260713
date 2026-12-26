#!/usr/bin/env node
/**
 * 조합 Walk-Forward 결과 보고서 생성기 (wf-<MARKET>.json → docs/reports/market-wide-pre-rally-walkforward-2026-12-26.md)
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';

const ROOT = '/root/seungjae20260713';
const IN_DIR = path.join(ROOT, 'data/pre-rally-study');
const OUT = path.join(ROOT, 'docs/reports/market-wide-pre-rally-walkforward-2026-12-26.md');
const MARKETS = ['KR', 'US', 'SPOT', 'FUTURES'];
const num = (x, d = 2) => (x == null ? '-' : Number(x).toFixed(d));

const L = [];
L.push('# MARKET-WIDE PRE-RALLY DISCOVERY — 조합 Walk-Forward 5fold 재선택');
L.push('');
L.push(`- 생성: ${new Date().toISOString()} / 실행권한 NONE`);
L.push('- 날짜 기준 5등분. fold k 평가는 **fold < k 데이터만으로 고른 조합**만 사용(미래 정보 금지).');
L.push('- 선택 규칙: 직전 누적 lift 최대(직전 누적 n≥300). 대조군(poolAvg) = 같은 fold에서 직전 누적 n≥300 인 모든 조합의 평균 lift.');
L.push('- 비용: 승인 비용표 왕복 bp 차감.');
L.push('');
L.push('## 요약');
L.push('');
L.push('| 시장 | 평가 fold | 선택 조합 평균 lift | 대조군(poolAvg) 평균 lift | 평균 비용후 | 비용후 양수 fold |');
L.push('|---|---:|---:|---:|---:|---:|');
for (const m of MARKETS) {
  const fp = path.join(IN_DIR, `wf-${m}.json`);
  if (!existsSync(fp)) continue;
  const j = JSON.parse(readFileSync(fp, 'utf8'));
  const s = j.summary;
  L.push(`| ${m} | ${s.evaluatedFolds}/4 | ${num(s.meanLift)} | ${num(s.meanPoolAvgLift)} | ${num(s.meanNetAfterCostPct)}% | ${s.foldsPositive}/4 |`);
}
L.push('');
for (const m of MARKETS) {
  const fp = path.join(IN_DIR, `wf-${m}.json`);
  if (!existsSync(fp)) continue;
  const j = JSON.parse(readFileSync(fp, 'utf8'));
  L.push(`## ${m} · ${j.definition} (h=${j.h}, 왕복 ${j.cost.bps}bp)`.replace('|', '·'));
  L.push('');
  L.push('| fold | 선택 조합(직전 데이터로 선택) | 직전 누적 lift | 평가 n | 평가 lift | 평가 평균수익 | 비용후 | poolAvg lift |');
  L.push('|---|---|---:|---:|---:|---:|---:|---:|');
  for (const f of j.folds) {
    if (!f.selected) { L.push(`| ${f.fold} | (선택 없음: 표본 부족) | - | - | - | - | - | - |`); continue; }
    L.push(`| ${f.fold} | ${f.selected} | ${num(f.priorLift)} | ${f.n.toLocaleString()} | ${num(f.lift)} | ${num(f.meanRetPct)}% | ${num(f.netAfterCostPct)}% | ${num(f.poolAvgLift)} |`);
  }
  L.push('');
}
L.push('## 해석');
L.push('');
L.push('- 선택 규칙이 대조군(poolAvg)보다 lift가 높으면 "직전 데이터로 조합을 고르는 것"이 의미가 있다는 뜻이다.');
L.push('- 반대로 비용후 fold 양수가 적으면, lift가 있어도 비용·국면에 따라 손익이 음수가 된다는 뜻이다(예: FUTURES는 lift 3.4로 높지만 비용후 fold 양수 1/4).');
L.push('- fold별 선택 조합이 바뀌는 것은 조합 간 상관이 크고 국면에 따라 최적 조합이 이동한다는 증거다.');
L.push('');
L.push('실행권한: NONE.');
writeFileSync(OUT, L.join('\n'));
console.log('saved', OUT);
