// 전략 계열 토너먼트 v2 통합 보고서 (연구 전용)
// tourn2-*.json → 다중검정 보정(Bonferroni·BH-FDR·Deflated Sharpe 근사) + 연도별 안정성 + 비용 +50% 스트레스
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import path from 'node:path';

const ROOT = '/root/seungjae20260713';
const DIR = path.join(ROOT, 'data/all-market-research');
const MD_OUT = process.argv.find((x) => x.startsWith('--md='))?.slice(5) || path.join(ROOT, 'docs/reports/strategy-family-tournament-v2-2026-12-26.md');
const files = readdirSync(DIR).filter((f) => /^tourn2-(KR|US|SPOT|FUTURES)-(1D|60m|4H)-(LONG|SHORT)\.json$/.test(f)).sort();
const reps = files.map((f) => JSON.parse(readFileSync(path.join(DIR, f), 'utf8')));

/* ── 통계 유틸 ── */
function erf(x) { const s = Math.sign(x); x = Math.abs(x); const t = 1 / (1 + 0.3275911 * x); const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x); return s * y; }
const normCdf = (z) => 0.5 * (1 + erf(z / Math.SQRT2));
function normInv(p) { // Acklam
  if (p <= 0) return -Infinity; if (p >= 1) return Infinity;
  const a = [-3.969683028665376e+01, 2.209460984245205e+02, -2.759285104469687e+02, 1.383577518672690e+02, -3.066479806614716e+01, 2.506628277459239e+00];
  const b = [-5.447609879822406e+01, 1.615858368580409e+02, -1.556989798598866e+02, 6.680131188771972e+01, -1.328068155288572e+01];
  const c = [-7.784894002430293e-03, -3.223964580411365e-01, -2.400758277161838e+00, -2.549732539343734e+00, 4.374664141464968e+00, 2.938163982698783e+00];
  const d = [7.784695709041462e-03, 3.224671290700398e-01, 2.445134137142996e+00, 3.754408661907416e+00];
  const pl = 0.02425;
  if (p < pl) { const q = Math.sqrt(-2 * Math.log(p)); return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  if (p > 1 - pl) { const q = Math.sqrt(-2 * Math.log(1 - p)); return -(((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1); }
  const q = p - 0.5; const r = q * q;
  return (((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}
const GAMMA = 0.5772156649015329;

/* ── 레인별 다중검정/DSR 계산 ── */
for (const r of reps) {
  const N = r.combos.length;
  const srs = r.combos.filter((c) => c.nOos >= 100 && Number.isFinite(c.sharpePortAnnual)).map((c) => Math.max(-3, Math.min(3, c.sharpePortAnnual)));
  const meanSR = srs.length ? srs.reduce((s, v) => s + v, 0) / srs.length : 0;
  const varSR = srs.length > 1 ? srs.reduce((s, v) => s + (v - meanSR) ** 2, 0) / (srs.length - 1) : 0;
  // 귀무가설 하 추정량 분산(연환산 샤프): ≈ 1/T  → E[maxSR] (Bailey–López de Prado)
  const T = Math.max(r.oosYears, 1e-6);
  const eMaxSR = Math.sqrt(1 / T) * ((1 - GAMMA) * normInv(1 - 1 / N) + GAMMA * normInv(1 - 1 / (N * Math.E)));
  const eMaxEmp = Math.sqrt(Math.max(0, varSR)) * ((1 - GAMMA) * normInv(1 - 1 / N) + GAMMA * normInv(1 - 1 / (N * Math.E)));
  for (const c of r.combos) {
    const t = c.tStat; const p = Number.isFinite(t) ? 2 * (1 - normCdf(Math.abs(t))) : NaN;
    c.pValue = p; c.pBonf = Number.isFinite(p) ? Math.min(1, p * N) : NaN;
    // 포트폴리오 연환산 샤프(용량 제약 반영) 기준 DSR 근사: T = OOS 연수
    const sr = c.sharpePortAnnual; const T = r.oosYears;
    if (Number.isFinite(sr) && T > 1) {
      const denom = Math.sqrt(Math.max(1e-9, 1 + (sr * sr) / (2 * T)));
      c.dsr = normCdf(((sr - eMaxSR) * Math.sqrt(T - 1)) / denom);
    } else c.dsr = NaN;
  }
  // BH-FDR
  const sorted = r.combos.filter((c) => Number.isFinite(c.pValue)).sort((a, b) => a.pValue - b.pValue);
  let lastQ = 1;
  for (let i = sorted.length - 1; i >= 0; i -= 1) { const q = Math.min(1, sorted[i].pValue * N / (i + 1)); lastQ = Math.min(lastQ, q); sorted[i].qFdr = lastQ; }
  for (const c of r.combos) if (!Number.isFinite(c.qFdr)) c.qFdr = NaN;
  r.trials = N; r.eMaxSharpe = Math.round(eMaxSR * 1e4) / 1e4;
  r.sharpeVar = Math.round(varSR * 1e6) / 1e6; r.eMaxSharpeEmpirical = Math.round(eMaxEmp * 1e4) / 1e4;
}
const yearPos = (c) => { const ys = (c.yearly || []).filter((y) => y.n >= 10); if (!ys.length) return [0, 0]; return [ys.filter((y) => y.avg > 0).length, ys.length]; };

/* ── 최종 후보 (v2 엄격 기준) ── */
const all = [];
for (const r of reps) for (const c of r.combos) all.push({ ...c, lane: r.lane, tf: r.tf, sideR: c.side, oosYears: r.oosYears, costBps: r.costBps, trials: r.trials, eMaxSharpe: r.eMaxSharpe });
const baseOk = (c) => c.nOosRaw >= 100 && c.rawAvgImpactPct > 0 && c.tStat >= 2 && c.segPositive >= 3 && c.trainRawAvgPct > 0;
const strictOk = (c) => c.nOosRaw >= 100 && c.rawAvgImpactPct > 0 && c.annualCompoundPct > 0 && c.tStat >= 3 && (c.qFdr <= 0.05 || c.pBonf <= 0.05) && c.segPositive >= 3 && c.trainRawAvgPct > 0 && c.rawAvgStressPct > 0 && (c.tStatStress ?? 0) >= 1.5 && (c.dsr ?? 0) >= 0.95 && (yearPos(c)[0] >= Math.ceil(yearPos(c)[1] * 0.6)) && c.nOos >= 30;
const candsBase = all.filter(baseOk).sort((a, b) => b.rawAvgImpactPct - a.rawAvgImpactPct);
const candsStrict = all.filter(strictOk).sort((a, b) => b.rawAvgImpactPct - a.rawAvgImpactPct);
// 동일 문구·청산 중복 제거
const dedupe = (arr) => { const seen = new Set(); const out = []; for (const c of arr) { const k = `${c.lane}|${c.tf}|${c.sideR}|${c.ruleText}|${c.exitId}`; if (seen.has(k)) continue; seen.add(k); out.push(c); } return out; };
const sC = dedupe(candsStrict); const bC = dedupe(candsBase);
const repro = new Map();
for (const c of candsBase) { const k = `${c.family}:${c.ruleText}|${c.exitId}`; if (!repro.has(k)) repro.set(k, new Set()); repro.get(k).add(`${c.lane} ${c.tf} ${c.sideR}`); }

const f2 = (v) => (Number.isFinite(v) ? v.toFixed(2) : '-');
const f1 = (v) => (Number.isFinite(v) ? v.toFixed(1) : '-');
const f3 = (v) => (Number.isFinite(v) ? v.toFixed(3) : '-');
const laneName = (r) => `${r.lane} ${r.tf} ${r.side}`;

let md = `# 전략 계열 토너먼트 v2 결과 (2026-12-26)\n\n`;
md += `- v1 대비 수정: ① lift 후보 선정을 **OOS lift → train lift**로 변경(선택 편향 제거) ② 거래량 배수 2·2.5·3배 및 계열 임계값 변형 규칙 추가(계열 36규칙+lift 12규칙=48규칙 × 청산 6 = 288조합/레인) ③ **다중검정 보정**(Bonferroni p·BH-FDR q·Deflated Sharpe 근사) ④ **연도별 OOS 안정성** ⑤ **비용 +50% 스트레스** ⑥ 코인 현물 1D 추가.\n`;
md += `- 실행: \`ops/signal-research/strategy-family-tournament.mjs\` / \`run-tournament-v2.sh\`, 결과 JSON \`data/all-market-research/tourn2-*.json\`, 보고서 \`tournament-report-v2.mjs\`.\n`;
md += `- 진입: 완료봉 i 지표 → i+1봉 시가 진입, 청산 후 재진입 금지. train(전반 60%)에서만 분위수 추정, OOS(후반 40%) 검증 전용. 거래당 리스크 1.5% / 손절 1.5ATR / 비중≤100%(레버리지 금지). 비용표 승인 sha 확인 후 왕복 bp(FUTURES 12 / SPOT 20 / KR 33 / US 6~7).\n`;
md += `- **생존편향 한계**: 현 상장 종목만(상폐 미포함), 유동성 하한·상장 90일·거래정지 규칙 적용.\n`;
md += `- Deflated Sharpe(DSR)는 **용량 제약 포트폴리오의 연환산 샤프**와 시도 수 N, 레인 내 시도 간 샤프 분산에서 구한 E[maxSR]을 비교한 근사값(T=OOS 연수, 정규수익 가정). **자동 채택 없음**(executionAuthority NONE).\n\n`;

md += `## 1. 레인 요약\n\n| 레인 | 종목 | 시도(조합) | OOS 시도수 N | E[maxSR](귀무) | E[maxSR](실측분산) | 배포 전 게이트 통과 | 엄격 기준 통과 | 최고 raw 거래당% | 최고 t |\n|---|---|---|---|---|---|---|---|---|---|\n`;
for (const r of reps) {
  const best = [...r.combos].sort((a, b) => b.tStat - a.tStat)[0];
  md += `| ${laneName(r)} | ${r.universe.symbols} | ${r.combos.length} | ${r.trials} | ${r.eMaxSharpe} | ${r.eMaxSharpeEmpirical} | ${r.combos.filter(baseOk).length} | ${r.combos.filter(strictOk).length} | ${f2(best?.rawAvgImpactPct)} | ${f2(best?.tStat)} |\n`;
}

md += `\n## 2. 계열별 비교 (최고 t 규칙, raw 거래당 자본%) — v2 신규 규칙 포함\n\n| 레인 | ` + ['LIFT', 'TREND', 'BREAKOUT', 'MOMENTUM', 'SQUEEZE', 'MEANREV'].join(' | ') + ` |\n|---|` + '---|'.repeat(6) + `\n`;
for (const r of reps) {
  const cells = [];
  for (const fam of ['LIFT', 'TREND', 'BREAKOUT', 'MOMENTUM', 'SQUEEZE', 'MEANREV']) {
    const rows = r.combos.filter((c) => c.family === fam && c.nOosRaw >= 100);
    if (!rows.length) { cells.push('-'); continue; }
    const best = rows.sort((a, b) => (b.tStat ?? -9) - (a.tStat ?? -9))[0];
    cells.push(`${best.ruleId}×${best.exitId} t=${f2(best.tStat)} (${f2(best.rawAvgImpactPct)}%)`);
  }
  md += `| ${laneName(r)} | ` + cells.join(' | ') + ` |\n`;
}

md += `\n## 3. 거래량 배수별 비교 (돌파·모멘텀·평균회귀, 전 레인 합산 OOS 통과 수와 평균 t)\n\n| 규칙(거래량 배수) | 조합 수 | 평균 raw 거래당% | 평균 t | t≥2 조합 | t≥3 조합 | 레인별 raw 평균(규칙 검증용) |\n|---|---|---|---|---|---|---|\n`;
const volGroups = [['bo_20(1.3)', (c) => c.ruleId === 'bo_20'], ['bo_20_v2(2.0)', (c) => c.ruleId === 'bo_20_v2'], ['bo_20_v3(3.0)', (c) => c.ruleId === 'bo_20_v3'], ['bo_55(1.5)', (c) => c.ruleId === 'bo_55'], ['bo_55_v2(2.0)', (c) => c.ruleId === 'bo_55_v2'], ['bo_55_v3(3.0)', (c) => c.ruleId === 'bo_55_v3'], ['mo_roc5(1.5)', (c) => c.ruleId === 'mo_roc5'], ['mo_roc5_v2(2.0)', (c) => c.ruleId === 'mo_roc5_v2'], ['mo_roc5_v3(3.0)', (c) => c.ruleId === 'mo_roc5_v3'], ['mr_rsi_vol(1.5)', (c) => c.ruleId === 'mr_rsi_vol'], ['mr_rsi_vol_v25(2.5)', (c) => c.ruleId === 'mr_rsi_vol_v25'], ['mr_rsi_vol_v3(3.0)', (c) => c.ruleId === 'mr_rsi_vol_v3'], ['tf_ema_stack(무)', (c) => c.ruleId === 'tf_ema_stack'], ['tf_ema_vol15(1.5)', (c) => c.ruleId === 'tf_ema_vol15'], ['tf_ema_vol25(2.5)', (c) => c.ruleId === 'tf_ema_vol25']];
for (const [name, fn] of volGroups) {
  const rows = all.filter(fn); if (!rows.length) continue;
  const m = rows.reduce((s, c) => s + c.rawAvgImpactPct, 0) / rows.length; const t = rows.reduce((s, c) => s + c.tStat, 0) / rows.length;
  const byLane = [['KR 1D', 'KR', '1D'], ['US 1D', 'US', '1D'], ['US 60m', 'US', '60m'], ['SPOT 1D', 'SPOT', '1D'], ['FUTURES 4H SHORT', 'FUTURES', '4H']].map(([nm, ln, tf]) => { const rr = rows.filter((c) => c.lane === ln && c.tf === tf); return rr.length ? `${nominal(nm)} ${f2(rr.reduce((a, c) => a + c.rawAvgImpactPct, 0) / rr.length)}` : ''; }).filter(Boolean).join(' · ');
  md += `| ${name} | ${rows.length} | ${f2(m)} | ${f2(t)} | ${rows.filter((c) => c.tStat >= 2).length} | ${rows.filter((c) => c.tStat >= 3).length} | ${byLane} |\n`;
}
function nominal(x) { return x; }

const head = `| # | 레인 | 계열 | 규칙 × 청산 | OOS(년) | 연간 횟수(수용/전체) | 거래당 자본% (raw) | 비용+50% 후 | 연 단리% | 연 복리% | MDD% | t | Bonf p | FDR q | DSR | 구간 | 연도 양수 | 라벨Top% |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|\n`;
const rowOf = (c, i) => `| ${i + 1} | ${c.lane} ${c.tf} ${c.sideR} | ${c.family} | ${c.ruleText.slice(0, 80)} × ${c.exitId} | ${f2(c.oosYears)} | ${f1(c.tradesPerYear)}/${f1(c.rawPerYear)} | ${f2(c.rawAvgImpactPct)} (${f2(c.avgImpactPct)}) | ${f2(c.rawAvgStressPct)} | ${f2(c.annualSimplePct)} | ${f2(c.annualCompoundPct)} | ${f2(c.mddPct)} | ${f2(c.tStat)} | ${f3(c.pBonf)} | ${f3(c.qFdr)} | ${f3(c.dsr)} | ${c.segPositive}/4 | ${yearPos(c)[0]}/${yearPos(c)[1]} | ${f1(c.hitTopPct)} |\n`;

md += `\n## 4A. 엄격 기준 통과 (v2 최종 후보) — t≥3 & (FDR q≤0.05 또는 Bonferroni p≤0.05) & DSR≥0.95 & 비용+50% 후에도 t≥1.5 & 구간 3/4 이상 & 연도 60% 이상 양수 (${sC.length}개)\n\n`;
md += head; sC.slice(0, 30).forEach((c, i) => { md += rowOf(c, i); });

const pracOk = (c) => c.nOosRaw >= 100 && c.rawAvgImpactPct > 0 && c.tStat >= 3 && (c.qFdr <= 0.05 || c.pBonf <= 0.05) && c.segPositive >= 3 && c.trainRawAvgPct > 0 && c.rawAvgStressPct > 0 && (c.tStatStress ?? 0) >= 1.5 && c.annualCompoundPct > 0 && c.nOos >= 30 && (yearPos(c)[0] >= Math.ceil(Math.max(1, yearPos(c)[1]) * 0.6));
const pC = dedupe(all.filter(pracOk).sort((a, b) => b.rawAvgImpactPct - a.rawAvgImpactPct));
md += `\n## 4C. 실무 후보 — FDR 통과 & 비용+50% 생존 & 구간 3/4 & 연도 60% 양수 & 용량 제약 후 복리>0 (${pC.length}개) — DSR(연환산 샤프 기준)은 미달\n\n`;
md += head; pC.slice(0, 30).forEach((c, i) => { md += rowOf(c, i); });

md += `\n## 4B. 완화 기준 통과 (참고) — OOS n≥100 & 거래당>0 & t≥2 & 3/4구간 & train>0 (${bC.length}개, 상위 30)\n\n`;
md += head; bC.slice(0, 30).forEach((c, i) => { md += rowOf(c, i); });

md += `\n## 5. 교차 레인 재현성 (동일 규칙 문구 × 청산, 완화 기준 통과 레인 수)\n\n| 규칙×청산 | 레인 수 | 레인 |\n|---|---|---|\n`;
for (const [k, s] of [...repro.entries()].sort((a, b) => b[1].size - a[1].size).slice(0, 20)) md += `| ${k.slice(0, 110)} | ${s.size} | ${[...s].join(', ')} |\n`;

md += `\n## 6. 청산 방식별 비교 (전 레인, OOS 신호 100개 이상)\n\n| 청산 | 조합 수 | 평균 raw 거래당% | 평균 t | 양수 비율% |\n|---|---|---|---|---|\n`;
for (const ex of ['FIXED', 'TRAIL', 'REV', 'TIME', 'Q', 'TP3']) {
  const rows = all.filter((c) => c.exitId === ex && c.nOosRaw >= 100); if (!rows.length) continue;
  md += `| ${ex} | ${rows.length} | ${f2(rows.reduce((s, c) => s + c.rawAvgImpactPct, 0) / rows.length)} | ${f2(rows.reduce((s, c) => s + c.tStat, 0) / rows.length)} | ${f1((100 * rows.filter((c) => c.rawAvgImpactPct > 0).length) / rows.length)} |\n`;
}

md += `\n## 7. 한계\n\n- 생존편향(상폐 미포함), 60m·4H는 OOS 0.7~1.1년으로 짧아 연간 환산은 외삽.\n- 다중검정 보정은 레인별 288조합 기준. lift 단계(원자·조합 선정)의 선택 비용은 train lift 기준 선정으로 완화했지만 완전히 제거되지는 않음.\n- 슬리피지·시장충격·부분체결·펀딩비 미모형(왕복 bp만). 용량 모델은 합산 비중≤1·초과 신호 건너뜀의 단순 규칙.\n- 자동 채택 없음.\n`;
writeFileSync(MD_OUT, md);
writeFileSync(path.join(DIR, 'tournament-v2-final-candidates.json'), JSON.stringify({ schemaVersion: 'strategy-family-tournament-v2-final', generatedAt: new Date().toISOString(), lanes: reps.map((r) => ({ lane: r.lane, tf: r.tf, side: r.side, universe: r.universe, trials: r.trials, eMaxSharpe: r.eMaxSharpe, oosYears: r.oosYears, costBps: r.costBps })), strictCandidates: sC.slice(0, 60), practicalCandidates: pC.slice(0, 60), relaxedCandidates: bC.slice(0, 60), executionAuthority: 'NONE' }, null, 1));
console.log(`report v2 written ${MD_OUT} lanes=${reps.length} strict=${sC.length} practical=${pC.length} relaxed=${bC.length}`);
for (const c of pC.slice(0, 10)) console.log(`PRAC ${c.lane} ${c.tf} ${c.sideR} | ${c.family} ${c.ruleId}×${c.exitId} | raw=${f2(c.rawAvgImpactPct)}% t=${f2(c.tStat)} q=${f3(c.qFdr)} dsr=${f3(c.dsr)} SRann=${f2(c.sharpePortAnnual)} comp=${f2(c.annualCompoundPct)}% mdd=${f2(c.mddPct)}% seg=${c.segPositive}/4 yr=${yearPos(c)[0]}/${yearPos(c)[1]}`);
for (const c of sC.slice(0, 12)) console.log(`STRICT ${c.lane} ${c.tf} ${c.sideR} | ${c.family} ${c.ruleId}×${c.exitId} | raw=${f2(c.rawAvgImpactPct)}% stress=${f2(c.rawAvgStressPct)}% t=${f2(c.tStat)} q=${f3(c.qFdr)} dsr=${f3(c.dsr)} /yr=${f1(c.rawPerYear)} comp=${f2(c.annualCompoundPct)}% mdd=${f2(c.mddPct)}% seg=${c.segPositive}/4`);
