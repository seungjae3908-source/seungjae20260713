// 전략 계열 토너먼트 결과 통합 보고서 (연구 전용)
// data/all-market-research/tourn-<LANE>-<TF>-<SIDE>.json → 계열 비교 + 후보 표(OOS기간/연간횟수/거래당 자본%/연간 단리·복리/MDD) + 교차 레인 재현성
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const ROOT = '/root/seungjae20260713';
const DIR = path.join(ROOT, 'data/all-market-research');
const MD_OUT = process.argv.find((x) => x.startsWith('--md='))?.slice(5) || path.join(ROOT, 'docs/reports/strategy-family-tournament-2026-12-26.md');
const allFiles = readdirSync(DIR).filter((f) => /^(lift-)?tourn-(KR|US|SPOT|FUTURES)-(1D|60m|4H)-(LONG|SHORT)\.json$/.test(f));
const pick = new Map();
for (const f of allFiles) { const k = f.replace(/^lift-tourn-/, 'tourn-'); if (pick.has(k) && f.startsWith('tourn-')) continue; pick.set(k, f); }
const files = [...pick.values()].sort();
const reps = files.map((f) => JSON.parse(readFileSync(path.join(DIR, f), 'utf8')));
console.log('report inputs:', files.join(', '));
const f2 = (v) => (Number.isFinite(v) ? v.toFixed(2) : '-');
const f1 = (v) => (Number.isFinite(v) ? v.toFixed(1) : '-');
const laneName = (r) => `${r.lane} ${r.tf} ${r.side}`;

/* 교차 레인 재현성: 같은 규칙+청산이 몇 개 레인에서 OOS 통과했는가 */
const repro = new Map();
for (const r of reps) for (const c of r.combos) {
  if (!(c.nOos >= 100 && c.avgImpactPct > 0 && c.tStat >= 2)) continue;
  const k = `${c.family}:${c.ruleText}|${c.exitId}`;
  if (!repro.has(k)) repro.set(k, new Set());
  repro.get(k).add(laneName(r));
}

const finalCands = [];
for (const r of reps) for (const c of r.combos) {
  const rep = repro.get(`${c.family}:${c.ruleText}|${c.exitId}`)?.size ?? 0;
  const ok = c.nOos >= 100 && c.avgImpactPct > 0 && c.tStat >= 2 && c.segPositive >= 3 && c.trainRawAvgPct > 0;
  if (ok) finalCands.push({ ...c, lane: r.lane, tf: r.tf, side: c.side, oosYears: r.oosYears, lanesReproduced: rep, costBps: r.costBps, oracleMean: c.oracleMfePct });
}
finalCands.sort((a, b) => (b.rawAvgImpactPct ?? -1e9) - (a.rawAvgImpactPct ?? -1e9) || (b.tStat ?? -1e9) - (a.tStat ?? -1e9));
// 같은 조건·청산 중복 제거(lift 원자 조합이 동일 문구로 여러 개일 수 있음)
const seenC = new Set(); const dedup = [];
for (const c of finalCands) { const k = `${c.lane}|${c.tf}|${c.side}|${c.ruleText}|${c.exitId}`; if (seenC.has(k)) continue; seenC.add(k); dedup.push(c); }
finalCands.length = 0; finalCands.push(...dedup);

let md = `# 전략 계열 토너먼트 결과 (2026-12-26)\n\n`;
md += `- 목적: 그리드(손절×익절 조합) 대신 **계열별 진입 규칙**(추세추종·돌파·모멘텀·변동성수축확장·평균회귀) × **청산 방식 6종**을 전 종목 · 4시장(레인) · 방향별로 교차 검증.\n`;
md += `- 실행: \`ops/signal-research/strategy-family-tournament.mjs\` / \`run-tournament-lift.sh\`(--liftTop=12: lift 상위 조건도 계열 LIFT로 함께 투입) / 통합 보고서 \`tournament-report.mjs\`, 결과 JSON \`data/all-market-research/lift-tourn-*.json\`.\n`;
md += `- 지표 2종: **raw**(모든 신호 1건씩 독립 평가 — 규칙 자체의 우위·t값) / **포트폴리오**(자본 100% 한도, 합산 비중≤1, 신호가 겹치면 초과분 건너뜀 — 연간 누적·MDD). 고빈도 규칙은 신호가 같은 날 몰려 포트폴리오에서 대부분 건너뛰어짐 → raw와 큰 차이가 곧 용량 제약.\n`;
md += `- 진입: i번째 완료봉까지 지표 계산 → i+1봉 시가 진입. **1포지션 순차(청산 전 재진입 금지)**, train(전반 60%)에서만 분위수 추정, OOS(후반 40%)는 검증 전용.\n`;
md += `- 리스크 모델: 거래당 리스크 1.5% / 손절 1.5ATR → 포지션 비중 = 1.5% ÷ 손절폭(%), **최대 100%(레버리지 금지, 전액 베팅 가정 없음)**. 거래당 자본 수익% = 비중 × 순손익%(왕복 비용 차감).\n`;
md += `- 비용: 승인 비용표(costs.json, cost-table-approvals.jsonl sha 확인) 왕복 bp — FUTURES 12 / SPOT 20 / KR 33 / US 6~7.\n`;
md += `- **생존편향 한계**: 유니버스는 현재 상장 종목만(상폐·상장폐지 종목 미포함) → 실제 기대수익은 이보다 낮을 수 있음. 거래대금 하한(KR 3억/US $5M/SPOT 3억/FUTURES $1M, 120일 중위)·상장 90일 미만·거래정지 추정 제외 적용.\n`;
md += `- 지표 정의: 고정지평 = 1D 5봉 / 60m·4H 6봉. 트레일링·반전·시간감쇠·분위수 청산은 최대 2~3배 지평까지 보유. 라벨 적중(hitTop) = 지평 내 MFE ≥ +10%(숏 -8%). oracle = 2배 지평 내 최대 유리 이동(MFE) 평균, capture = 실제 순수익 / oracle.\n`;
md += `- **자동 채택 없음**(executionAuthority NONE, profitabilityClaimAllowed false).\n\n`;

md += `## 1. 레인별 실행 요약\n\n| 레인 | 종목 | 조합 | OOS 통과 | 최고 raw 거래당·t | 최고 규칙×청산 |\n|---|---|---|---|---|---|\n`;
for (const r of reps) {
  const top = r.combos.slice().sort((a, b) => (b.tStat ?? -9) - (a.tStat ?? -9))[0];
  md += `| ${laneName(r)} | ${r.universe.symbols} | ${r.counts.combos} | ${r.counts.passed} | t=${f2(top?.tStat)} ${f2(top?.rawAvgImpactPct)}% | ${top ? `${top.family} ${top.ruleId} × ${top.exitId}` : '-'} |\n`;
}

md += `\n## 2. 계열별 비교 (OOS raw 거래당 자본 수익% — 자본 제약 무시한 전 신호 기준, 계열 내 t 최고)\n\n`;
md += `| 레인 | ` + ['LIFT', 'TREND', 'BREAKOUT', 'MOMENTUM', 'SQUEEZE', 'MEANREV'].join(' | ') + ` |\n|---|` + '---|'.repeat(6) + `\n`;
for (const r of reps) {
  const cells = [];
  for (const fam of ['LIFT', 'TREND', 'BREAKOUT', 'MOMENTUM', 'SQUEEZE', 'MEANREV']) {
    const rows = r.combos.filter((c) => c.family === fam && c.nOos >= 30);
    if (!rows.length) { cells.push('-'); continue; }
    const best = rows.slice().sort((a, b) => (b.tStat ?? -9) - (a.tStat ?? -9))[0];
    const med = rows.map((c) => c.rawAvgImpactPct).sort((a, b) => a - b)[Math.floor(rows.length / 2)];
    cells.push(`최고 ${best.ruleId}×${best.exitId} t=${f2(best.tStat)} (${f2(best.rawAvgImpactPct)}%) / 중앙 ${f2(med)}%`);
  }
  md += `| ${laneName(r)} | ` + cells.join(' | ') + ` |\n`;
}

const tierA = finalCands.filter((c) => c.lanesReproduced >= 2);
const tierB = finalCands.filter((c) => c.lanesReproduced < 2);
const rowOf = (c, i) => `| ${i + 1} | ${c.lane} ${c.tf} ${c.side} | ${c.family} | ${c.ruleText.slice(0, 90)} × ${c.exitId} | ${f2(c.oosYears)} | ${f1(c.tradesPerYear)}/${f1(c.rawPerYear)} | ${f2(c.avgImpactPct)} (raw ${f2(c.rawAvgImpactPct)}) | ${f2(c.annualSimplePct)} | ${f2(c.annualCompoundPct)} | ${f2(c.mddPct)} | ${f2(c.tStat)} | ${c.segPositive}/4 | ${f1(c.hitTopPct)} | ${f2(c.capturePct)} | ${c.lanesReproduced} |\n`;
const head = `| # | 레인 | 계열 | 규칙 × 청산 | OOS 기간(년) | 연간 횟수(수용/전체) | 거래당 자본% | 연간 단리% | 연간 복리% | MDD% | t | 구간 양수 | 라벨Top% | capture% | 레인 재현 |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|\n`;
md += `\n## 3A. 최종 후보 — 3구간 안정성 + 레인 간 재현성(≥2레인) 둘 다 통과 (${tierA.length}개)\n\n`;
md += `정렬: OOS raw 거래당 자본 수익% 기준. 연간 누적·MDD는 자본 100% 한도 포트폴리오 시뮬(합산 비중≤1, 초과 신호는 건너뜀) 기준.\n\n`;
md += head;
tierA.slice(0, 30).forEach((c, i) => { md += rowOf(c, i); });
md += `\n## 3B. 단일 레인 통과(관찰 후보) (${tierB.length}개, 상위 30)\n\n` + head;
tierB.slice(0, 30).forEach((c, i) => { md += rowOf(c, i); });

md += `\n## 4. 교차 레인 재현성 (규칙×청산별 OOS 통과 레인 수)\n\n`;
const repSorted = [...repro.entries()].map(([k, s]) => ({ k, n: s.size, lanes: [...s] })).sort((a, b) => b.n - a.n);
md += `| 규칙×청산 | 통과 레인 수 | 레인 |\n|---|---|---|\n`;
for (const x of repSorted.slice(0, 25)) md += `| ${x.k} | ${x.n} | ${x.lanes.join(', ')} |\n`;

md += `\n## 5. 청산 방식별 비교 (전 레인 raw 신호 기준, OOS 신호 100개 이상 조합만)\n\n| 청산 | 조합 수 | 평균 raw 거래당 자본% | 평균 t | 양수 비율% |\n|---|---|---|---|---|\n`;
for (const ex of ['FIXED', 'TRAIL', 'REV', 'TIME', 'Q', 'TP3']) {
  const rows = reps.flatMap((r) => r.combos.filter((c) => c.exitId === ex && c.nOosRaw >= 100));
  if (!rows.length) continue;
  const m = rows.reduce((s, c) => s + c.rawAvgImpactPct, 0) / rows.length;
  const t = rows.reduce((s, c) => s + (c.tStat ?? 0), 0) / rows.length;
  const pos = (100 * rows.filter((c) => c.rawAvgImpactPct > 0).length) / rows.length;
  md += `| ${ex} | ${rows.length} | ${f2(m)} | ${f2(t)} | ${f1(pos)} |\n`;
}

md += `\n## 6. 한계\n\n- 생존편향(상폐 종목 미포함), 60m 데이터 기간 제약(Yahoo 730일·업비트/비트겟 역산 한도), 종목 간 동시 보유 불가(1포지션 순차) 가정.\n- 다중검정: 레인·방향별 조합 수(계열 20 × 청산 6 = 120)를 시도 수로 간주해야 하며, t≥2는 Bonferroni 보정 전 기준.\n- 슬리피지·부분체결·호가 공백 미모형(왕복 bp 비용만 반영).\n`;
writeFileSync(MD_OUT, md);
writeFileSync(path.join(DIR, 'tournament-final-candidates.json'), JSON.stringify({ schemaVersion: 'strategy-family-tournament-final-v1', generatedAt: new Date().toISOString(), lanes: reps.map((r) => ({ lane: r.lane, tf: r.tf, side: r.side, universe: r.universe, counts: r.counts, oosYears: r.oosYears, costBps: r.costBps })), finalCandidates: finalCands.slice(0, 60), crossLaneReproduction: repSorted.slice(0, 60), executionAuthority: 'NONE' }, null, 1));
console.log(`report written ${MD_OUT} lanes=${reps.length} finalCandidates=${finalCands.length}`);
for (const c of finalCands.slice(0, 15)) console.log(`${c.lane} ${c.tf} ${c.side} | ${c.family} ${c.ruleId}×${c.exitId} | /yr=${f1(c.tradesPerYear)} per=${f2(c.avgImpactPct)}% simple=${f2(c.annualSimplePct)}% compound=${f2(c.annualCompoundPct)}% mdd=${f2(c.mddPct)}% t=${f2(c.tStat)} seg=${c.segPositive}/4 repro=${c.lanesReproduced}`);
