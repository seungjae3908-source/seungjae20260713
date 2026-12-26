// 워크포워드 재선택(WF_K=5) 결과 통합 보고서
// 입력: data/all-market-research/walkforward-<LANE>-<TF>-<SIDE>.json
//      data/all-market-research/tournament-v2-final-candidates.json (실무 후보 교차 확인)
// 출력: docs/reports/strategy-family-walkforward-2026-12-26.md + data/all-market-research/walkforward-summary.json
import { readdirSync, readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const ROOT = '/root/seungjae20260713';
const DIR = path.join(ROOT, 'data/all-market-research');
const DOC = path.join(ROOT, 'docs/reports/strategy-family-walkforward-2026-12-26.md');
const files = readdirSync(DIR).filter((f) => /^walkforward-(KR|US|SPOT|FUTURES)-(1D|60m|4H)-(LONG|SHORT)\.json$/.test(f));
const wfs = files.map((f) => JSON.parse(readFileSync(path.join(DIR, f), 'utf8')));
const order = { KR: 0, US: 1, SPOT: 2, FUTURES: 3 };
const tfo = { '1D': 0, '60m': 1, '4H': 2 };
wfs.sort((a, b) => (order[a.lane] - order[b.lane]) || (tfo[a.tf] - tfo[b.tf]) || a.side.localeCompare(b.side));

let cand = null;
const cpath = path.join(DIR, 'tournament-v2-final-candidates.json');
if (existsSync(cpath)) cand = JSON.parse(readFileSync(cpath, 'utf8'));
const prac = cand?.practicalCandidates ?? [];
const pracKeys = new Set(prac.map((c) => `${c.lane}|${c.tf}|${c.side}|${c.ruleId}|${c.exitId}`));

const n2 = (v) => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(2) : '-');
const dOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const L = [];
L.push('# 전략 계열 토너먼트 v3 — 워크포워드 재선택(WF_K=5) 검증');
L.push('');
L.push(`생성: ${new Date().toISOString()} / 실행 권한: NONE(관찰 전용)`);
L.push('');
L.push('## 1. 방법');
L.push('- 레인·타임프레임·방향 전체 기간을 5등분(fold 1~5, 시간 등분)하고, fold k 평가는 **fold < k 데이터만으로** 직전 누적 t통계 최대 규칙(누적 표본 n≥60)을 고른 뒤 fold k에서 평가했다.');
L.push('- 즉 "과거를 보고 규칙을 고른다 → 다음 구간에서 그 규칙이 통하는가"를 반복 측정한다. 선택에 미래 데이터가 전혀 섞이지 않는다.');
L.push('- fold 통계는 토너먼트와 동일한 용량 모델(합산 비중 ≤ 1, 100% 상한, 동시각 해시 tie-break)을 적용한 실현 포트폴리오 기준이다. `poolAvg`는 같은 fold에서 전체 후보 규칙의 평균 수익률(무선택 대조군).');
L.push('- 열: `mean` = 거래당 자본 수익률 평균(%), `t` = t통계, `trades/yr` = 연간 실현 거래 횟수, `annComp` = 연 복리(평가 fold 기간만), `mdd` = 최대낙폭, `fold+` = 양수 fold 수.');
L.push('');
L.push('## 2. 레인 요약');
L.push('| 레인 | TF | 방향 | 평가 fold | 거래(건) | 거래당 mean% | t | 승률% | 거래/년 | 연 단리% | 연 복리% | MDD% | fold+ | 기간(년) |');
L.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
for (const w of wfs) {
  const s = w.summary;
  L.push(`| ${w.lane} | ${w.tf} | ${w.side} | ${s.evaluatedFolds}/${w.walkforwardFolds - 1} | ${s.tradesRaw} | ${n2(s.meanImpactPct)} | ${n2(s.tStat)} | ${n2(s.wrPct)} | ${n2(s.tradesPerYearPort)} | ${n2(s.annualSimplePct)} | ${n2(s.annualCompoundPct)} | ${n2(s.mddPct)} | ${s.foldsPositive}/${s.foldsEvaluated} | ${n2(s.spanYears)} |`);
}
L.push('');
L.push('## 3. fold별 선택 규칙과 성과');
for (const w of wfs) {
  L.push('');
  L.push(`### ${w.lane} ${w.tf} ${w.side}`);
  L.push('| fold | 기간 | 선택 규칙 | 청산 | priorT | 거래 | mean% | 승률% | foldEq | foldMDD% | poolAvg% |');
  L.push('|---|---|---|---|---|---|---|---|---|---|---|');
  for (const f of w.folds) {
    if (!f.selected) { L.push(`| ${f.fold + 1} | ${dOf(f.fromMs)}~${dOf(f.toMs)} | (누적 표본 부족: 선택 없음) | - | - | - | - | - | - | - | - |`); continue; }
    L.push(`| ${f.fold + 1} | ${dOf(f.fromMs)}~${dOf(f.toMs)} | ${f.selected.ruleId} | ${f.selected.exitId} | ${n2(f.selected.priorT)} | ${f.n ?? 0} | ${n2(f.avgImpactPct)} | ${n2(f.wrPct)} | ${f.portEq != null ? n2(f.portEq) : '-'} | ${n2(f.portMdd)} | ${n2(f.poolAvgImpactPct)} |`);
  }
  const sel = w.folds.filter((f) => f.selected);
  const uniq = new Set(sel.map((f) => `${f.selected.ruleId}×${f.selected.exitId}`));
  if (sel.length) L.push(`- 선택 규칙 종류: ${uniq.size}종 (${[...uniq].join(', ')})`);
}
L.push('');
L.push('## 4. 실무 후보(v2)와 교차 확인');
L.push('');
if (prac.length) {
  const hit = [];
  const miss = [];
  for (const w of wfs) {
    const rules = [...new Set(w.folds.filter((f) => f.selected).map((f) => f.selected.ruleId))];
    for (const r of rules) {
      const keys = [...pracKeys].filter((k) => k.startsWith(`${w.lane}|${w.tf}|${w.side}|${r}|`));
      if (keys.length) hit.push(`${w.lane} ${w.tf} ${w.side} ${r} → ${keys.map((k) => k.split('|')[4]).join('/')}`);
      else miss.push(`${w.lane} ${w.tf} ${w.side} ${r}`);
    }
  }
  L.push(`- 워크포워드에서 선택된 규칙 중 v2 실무 후보(4C)에 포함: ${hit.length}건`);
  for (const h of hit) L.push(`  - ${h}`);
  L.push(`- v2 실무 후보에 없는 규칙: ${miss.length}건`);
  for (const m of miss) L.push(`  - ${m}`);
} else L.push('- 실무 후보 파일 없음');
L.push('');
L.push('## 5. 해석 · 한계');
L.push('- 워크포워드는 "선택 절차 자체의 안정성"을 보는 검증이다. fold마다 선택 규칙이 바뀌면 그 규칙의 우위는 표본에 대한 사후 선택일 가능성이 크다.');
L.push('- 거래당 mean이 fold별로 부호가 뒤집히거나 `poolAvg`보다 낮은 fold가 많으면 그 레인의 규칙 엣지는 재현성이 낮다고 판정한다.');
L.push('- 고빈도 규칙은 foldEq 변동이 매우 커(복리 곡선 급등락) MDD가 90%를 넘을 수 있다. 이는 실전 자본곡선이 아니라 "용량 제약 하에서 최대한 수용한 신호"의 특성이다.');
L.push('- 5분할 · fold별 최소 표본 60건 · 규칙당 fold 수가 적어 통계적 검정력은 제한적이다. 생존편향(상폐 종목 미포함)은 토너먼트와 동일하게 남아 있다.');
L.push('- SPOT 1D는 승인 비용표에 전용 항목이 없어 4H 승인 항목(20bp)을 대리 적용(costProxy)했다.');
L.push('');
mkdirSync(path.dirname(DOC), { recursive: true });
writeFileSync(DOC, L.join('\n'));
const summary = {
  schemaVersion: 'strategy-walkforward-summary-v1', generatedAt: new Date().toISOString(),
  lanes: wfs.map((w) => ({ lane: w.lane, tf: w.tf, side: w.side, ...w.summary, walkforwardFolds: w.walkforwardFolds, foldEdges: w.foldEdges, selections: w.folds.map((f) => ({ fold: f.fold + 1, from: dOf(f.fromMs), to: dOf(f.toMs), selected: f.selected ? `${f.selected.ruleId}×${f.selected.exitId}` : null, priorT: f.selected?.priorT ?? null, n: f.n ?? 0, avgImpactPct: f.avgImpactPct ?? null, portEq: f.portEq ?? null, portMdd: f.portMdd ?? null, poolAvgImpactPct: f.poolAvgImpactPct ?? null })) })),
  executionAuthority: 'NONE',
};
writeFileSync(path.join(DIR, 'walkforward-summary.json'), JSON.stringify(summary));
console.log(`WROTE ${DOC} (${wfs.length} lanes)`);
