#!/usr/bin/env node
/**
 * MARKET-WIDE PRE-RALLY DISCOVERY — 보고서 A 생성기
 *
 * 입력: data/pre-rally-study/events-<MARKET>.json (pre-rally-events.mjs 산출)
 * 출력: docs/reports/market-wide-pre-rally-report-A-2026-12-26.md, data/pre-rally-study/summary.json
 *
 * 원칙: 순위는 TRAIN 구간 lift 로만 매긴다(VAL/OOS 는 검증 전용). OOS 에서 무너진 특징은 명시적으로 표시한다.
 *       성과는 비용 차감 후 값과 함께 기록하고, 비용 전 값만 좋은 경우를 성공으로 쓰지 않는다.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = '/root/seungjae20260713';
const IN_DIR = path.join(ROOT, 'data/pre-rally-study');
const OUT_MD = path.join(ROOT, 'docs/reports/market-wide-pre-rally-report-A-2026-12-26.md');
const OUT_JSON = path.join(IN_DIR, 'summary.json');
const MARKETS = ['KR', 'US', 'SPOT', 'FUTURES'];
const DEF_LABEL = { '5d_10': '5거래일 +10%', '20d_20': '20거래일 +20%', '1d_10': '24시간 +10%', '7d_20': '7일 +20%', '24h_10': '24시간 +10%' };

const pct = (x, d = 2) => (x == null ? '-' : `${Number(x).toFixed(d)}%`);
const num = (x, d = 2) => (x == null ? '-' : Number(x).toFixed(d));

const data = {};
for (const m of MARKETS) data[m] = JSON.parse(readFileSync(path.join(IN_DIR, `events-${m}.json`), 'utf8'));

/* ── 판정 기준(사전 고정) ─────────────────────────────────── */
const CRIT = {
  trainN: 300,        // TRAIN 표본 최소
  trainLift: 1.15,    // TRAIN lift 최소
  oosLift: 1.10,      // OOS lift 최소
  oosT: 2.0,          // OOS 클러스터 t 최소
};

const verdictOf = (a) => {
  const t = a.TRAIN, v = a.VAL, o = a.OOS;
  if (t.n < CRIT.trainN) return 'INSUFFICIENT_DATA';
  const trainOk = t.lift >= CRIT.trainLift && t.clusterT >= 2;
  const valOk = v.lift != null && v.lift >= 1.05;
  const oosOk = o.lift >= CRIT.oosLift && o.clusterT >= CRIT.oosT;
  if (trainOk && valOk && oosOk) return 'CONSISTENT';
  if (trainOk && !oosOk) return 'TRAIN_ONLY(기각)';
  if (!trainOk) return 'NO_EDGE';
  return 'PARTIAL';
};

const summary = { schemaVersion: 'pre-rally-summary-v1', generatedAt: new Date().toISOString(), executionAuthority: 'NONE',
  criterion: CRIT, markets: {}, common: {} };

for (const m of MARKETS) {
  summary.markets[m] = { data: data[m].data, cost: data[m].cost, definitions: {} };
  for (const [defName, dd] of Object.entries(data[m].definitions)) {
    const atoms = dd.atoms.map((a) => ({ ...a, verdict: verdictOf(a) }));
    summary.markets[m].definitions[defName] = {
      h: dd.h, thr: dd.thr, episodes: dd.episodes, labelN: dd.labelN, labelHits: dd.labelHits,
      base: dd.base, preEvent: dd.preEvent,
      atoms: atoms.map((a) => ({ id: a.id, name: a.name, rule: a.rule, verdict: a.verdict,
        TRAIN: a.TRAIN, VAL: a.VAL, OOS: a.OOS, preEventFireRatePct: a.preEventFireRatePct })),
    };
  }
}

/* ── 공통 패턴 집계(시장별 대표 정의=주 정의로 판정) ─────────── */
const PRIMARY_DEF = { KR: '5d_10', US: '5d_10', SPOT: '1d_10', FUTURES: '24h_10' };
const atomRule = {};
for (const m of MARKETS) for (const a of data[m].atoms) atomRule[a.name] = a.rule;
const atomNames = Object.keys(atomRule);
const matrix = {};
for (const a of atomNames) {
  matrix[a] = {};
  const applicable = [];
  for (const m of MARKETS) {
    const dd = data[m].definitions[PRIMARY_DEF[m]];
    const at = dd.atoms.find((x) => x.name === a);
    if (!at || at.TRAIN.n === 0) { matrix[a][m] = null; continue; }
    applicable.push(m);
    matrix[a][m] = { verdict: verdictOf(at), liftT: at.TRAIN.lift, liftO: at.OOS.lift, tO: at.OOS.clusterT, nT: at.TRAIN.n };
  }
  const consistent = applicable.filter((m) => matrix[a][m].verdict === 'CONSISTENT');
  summary.common[a] = { rule: atomRule[a], applicableMarkets: applicable, consistentMarkets: consistent, byMarket: matrix[a] };
}

/* ── 마크다운 ─────────────────────────────────────────────── */
const L = [];
L.push('# MARKET-WIDE PRE-RALLY DISCOVERY — 보고서 A: 실제 상승 종목의 사전 공통 특징');
L.push('');
L.push(`- 생성: ${new Date().toISOString()} / 실행권한 NONE(연구 기록 전용, 주문·배포 없음)`);
L.push('- 데이터: `/opt/stock-app/data/ml/indicator-research/candles-all` 전 종목 캔들 (스캐너 후보 아님)');
L.push('- 표본: 시장별 전체 거래 가능 종목(현재 상장 기준 → **상장폐지 미포함 생존편향 한계 있음**)');
L.push('- 룩어헤드 금지: i봉까지의 정보로 특징 계산 → **i+1봉 시가 진입**, i+h봉 종가 청산');
L.push('- 시간순 분할: 날짜 기준 TRAIN 50% / VALIDATION 25% / OOS 25% (특징 순위는 TRAIN lift로만 결정)');
L.push('- 유의성: 같은 날짜 종목 간 상관을 반영한 **날짜 클러스터 t값**');
L.push('- 판정 기준(사전 고정): TRAIN n≥300 & lift≥1.15 & t≥2 / VAL lift≥1.05 / OOS lift≥1.10 & t≥2 → CONSISTENT');
L.push('');

/* 1. 시장별 이벤트 수 */
L.push('## 1. 시장별 상승 이벤트 수 (실측)');
L.push('');
L.push('| 시장 | 데이터 | 종목 | 봉 수 | 기간 | 비용(왕복) | 정의 | 이벤트 에피소드 | 평가 표본(봉) | 기본 급등확률 TRAIN/VAL/OOS |');
L.push('|---|---|---:|---:|---|---:|---|---:|---:|---|');
for (const m of MARKETS) {
  const d = data[m];
  const costTxt = `${d.cost.roundTripBps}bp${d.cost.proxy ? '(대리)' : ''}`;
  const period = `${new Date(d.data.dateFrom * 86400000).toISOString().slice(0, 10)} ~ ${new Date(d.data.dateTo * 86400000).toISOString().slice(0, 10)}`;
  for (const [defName, dd] of Object.entries(d.definitions)) {
    L.push(`| ${m} | ${d.data.suffix.replace('_', '').replace('.json', '')} | ${d.data.processedSymbols} | ${d.data.bars.toLocaleString()} | ${period} | ${costTxt} | ${DEF_LABEL[defName] || defName} | ${dd.episodes.toLocaleString()} | ${dd.labelN.toLocaleString()} | ${num(dd.base.TRAIN.baseRate * 100)} / ${num(dd.base.VAL.baseRate * 100)} / ${num(dd.base.OOS.baseRate * 100)}% |`);
  }
}
L.push('');
L.push('기본 급등확률(=무작위 봉 진입 시 급등 확률)이 시장마다 크게 다르다(예: SPOT 24h+10% TRAIN 4.15% → OOS 1.92%).');
L.push('따라서 **lift(조건부 ÷ 기본)만으로 판단하지 않고, 시장별 기본확률·기간별 변화와 함께** 읽어야 한다.');
L.push('');

/* 2. 시장별 TOP 특징 */
for (const m of MARKETS) {
  L.push(`## 2-${MARKETS.indexOf(m) + 1}. ${m} 상승 직전 특징 (TRAIN lift 순, 상위 전부)`);
  L.push('');
  for (const [defName, dd] of Object.entries(data[m].definitions)) {
    L.push(`### ${m} · ${DEF_LABEL[defName] || defName} (에피소드 ${dd.episodes.toLocaleString()}건)`);
    L.push('');
    L.push('| # | 특징 | 규칙 | TRAIN n | TRAIN lift | TRAIN t | VAL lift | OOS lift | OOS t | OOS 발생률 | OOS recall | OOS 평균수익 | 중앙값 | MFE | MAE | 비용후 | 판정 |');
    L.push('|---:|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|');
    const ranked = dd.atoms.map((a) => ({ ...a, verdict: verdictOf(a) }))
      .sort((x, y) => (y.TRAIN.lift ?? 0) - (x.TRAIN.lift ?? 0));
    ranked.forEach((a, i) => {
      L.push(`| ${i + 1} | ${a.name} | ${a.rule} | ${a.TRAIN.n.toLocaleString()} | ${num(a.TRAIN.lift)} | ${num(a.TRAIN.clusterT, 1)} | ${num(a.VAL.lift)} | ${num(a.OOS.lift)} | ${num(a.OOS.clusterT, 1)} | ${pct(a.OOS.rate * 100)} | ${num(a.OOS.recall, 3)} | ${pct(a.OOS.meanRetPct)} | ${pct(a.OOS.medianRetPct)} | ${pct(a.OOS.meanMfePct)} | ${pct(a.OOS.meanMaePct)} | ${pct(a.OOS.netAfterCostPct)} | ${a.verdict} |`);
    });
    L.push('');
    L.push(`기준선(같은 기간 전 봉 진입): OOS 평균수익 ${pct(dd.base.OOS.meanRetPct)}, 중앙값 ${pct(dd.base.OOS.medianRetPct)}, MFE ${pct(dd.base.OOS.meanMfePct)}, MAE ${pct(dd.base.OOS.meanMaePct)}, 급등확률 ${num(dd.base.OOS.baseRate * 100)}%`);
    L.push('');
  }
}

/* 3. 상승 전 관측 시점 */
L.push('## 3. 상승 전 어느 시점부터 관측되는가 (이벤트 시작 k봉 전 발생률 / 전체 발생률)');
L.push('');
L.push('이벤트 에피소드의 시작 봉에서 k봉 거슬러 올라간 시점에 그 특징이 켜져 있었는지 측정. **배수 = k봉 전 발생률 ÷ 전체 봉 발생률**(1.0이면 우연 수준).');
L.push('');
for (const m of MARKETS) {
  for (const [defName, dd] of Object.entries(data[m].definitions)) {
    const ranked = dd.atoms.map((a) => ({ ...a, verdict: verdictOf(a) })).filter((a) => a.verdict === 'CONSISTENT' || a.TRAIN.lift >= 1.2)
      .sort((x, y) => (y.TRAIN.lift ?? 0) - (x.TRAIN.lift ?? 0));
    if (ranked.length === 0) continue;
    L.push(`**${m} · ${DEF_LABEL[defName] || defName}** (k = 이벤트 시작 전 봉 수, ${dd.preEvent.ksBarsBefore.join('/')})`);
    L.push('');
    L.push('| 특징 | 전체 발생률 | ' + dd.preEvent.ksBarsBefore.map((k) => `k=${k}`).join(' | ') + ' |');
    L.push('|---|---:|' + dd.preEvent.ksBarsBefore.map(() => '---:|').join(''));
    for (const a of ranked.slice(0, 8)) {
      const all = dd.atoms.find((x) => x.name === a.name);
      const baseFire = all.TRAIN.coverage != null ? null : null;
      const overall = all.TRAIN.n / dd.base.TRAIN.n * 100;
      const cells = a.preEventFireRatePct.map((v) => (v == null ? '-' : `${num(v)}% (${num(v / overall, 2)}x)`));
      L.push(`| ${a.name} | ${num(overall)}% | ${cells.join(' | ')} |`);
    }
    L.push('');
  }
}

/* 4. 시장 공통 / 특화 */
L.push('## 4. 시장별 특화 패턴 vs 공통 패턴');
L.push('');
L.push('시장별 대표 정의: KR/US 5거래일 +10%, SPOT 24시간 +10%, FUTURES 24시간 +10%. 판정은 §0 기준 그대로.');
L.push('');
L.push('| 특징 | 규칙 | KR | US | SPOT | FUTURES | 일치 시장 수 |');
L.push('|---|---|---|---|---|---|---:|');
const rankedCommon = [...atomNames].sort((a, b) => summary.common[b].consistentMarkets.length - summary.common[a].consistentMarkets.length);
for (const a of rankedCommon) {
  const row = MARKETS.map((m) => {
    const x = matrix[a][m];
    if (!x) return 'n/a';
    const mark = x.verdict === 'CONSISTENT' ? '✅' : x.verdict === 'TRAIN_ONLY(기각)' ? '⚠️' : x.verdict === 'NO_EDGE' ? '–' : x.verdict === 'PARTIAL' ? '△' : '?';
    return `${mark} T ${num(x.liftT)} / O ${num(x.liftO)}`;
  });
  L.push(`| ${a} | ${atomRule[a]} | ${row.join(' | ')} | ${summary.common[a].consistentMarkets.length} |`);
}
L.push('');
L.push('- ✅ CONSISTENT(TRAIN·VAL·OOS 모두 통과), ⚠️ TRAIN만 좋고 OOS 기각, △ 부분, – TRAIN에서 효과 없음, n/a = 해당 시장 데이터 없음');
const partialAtoms = atomNames.filter((a) => summary.common[a].applicableMarkets.length < 4);
if (partialAtoms.length) L.push(`- 데이터가 일부 시장에만 있는 특징: ${partialAtoms.join(', ')} (FUTURES 펀딩비는 Bybit 교차거래소 대리값, 유니버스 102/202 커버)`);
L.push('');
const fourCommon = atomNames.filter((a) => summary.common[a].applicableMarkets.length === 4 && summary.common[a].consistentMarkets.length === 4);
const multiCommon = atomNames.filter((a) => summary.common[a].consistentMarkets.length >= 2 && summary.common[a].consistentMarkets.length < 4);
const notApplicable = atomNames.filter((a) => summary.common[a].applicableMarkets.length < 4);
L.push(`**4개 시장 공통(CONSISTENT)**: ${fourCommon.length ? fourCommon.join(', ') : '없음'}`);
L.push('');
L.push(`**2~3개 시장 공통**: ${multiCommon.length ? multiCommon.map((a) => `${a}(${summary.common[a].consistentMarkets.join('/')})`).join(', ') : '없음'}`);
L.push('');
L.push('**시장 특화**:');
for (const m of MARKETS) {
  const own = atomNames.filter((a) => matrix[a][m] && matrix[a][m].verdict === 'CONSISTENT' && summary.common[a].consistentMarkets.length <= 2);
  L.push(`- ${m}: ${own.length ? own.join(', ') : '없음'}`);
}
L.push('');

/* 5. 한계 */
L.push('## 5. 이 보고서의 한계 (성공으로 포장하지 않기 위한 명시)');
L.push('');
L.push('1. **생존편향**: 유니버스가 현재 상장 종목 기준. 상장폐지·거래정지 종목은 표본에 없다(상승 이벤트 쪽도 과대/과소 편향 가능).');
L.push('2. **C(수급)·호가·CVD·청산 데이터 부재**: 이 보고서의 특징은 A(거래량)·B(가격구조)·D(상대강도: 시장 중위수 대비)에 한정된다. 호가/체결 불균형, OI·펀딩, 공시·뉴스 이벤트는 측정하지 않았다.');
L.push('3. **섹터·지수 부재**: D 상대강도는 개별 지수·섹터 대비가 아니라 "같은 날 시장 중위수 대비"로 대체했다.');
L.push('4. **기본 급등확률의 기간 변동**: OOS 기본확률이 TRAIN보다 낮거나 높아(예: SPOT 4.15%→1.92%) lift만으로는 국면 차이를 통제하지 못한다. 국면별 분해는 후속 단계 필요.');
L.push('5. **다중검정**: 원자 16개 × 4시장 × 정의 2종 = 128회 시도. lift·t값은 그대로이며, Bonferroni/FDR 보정 후 판정은 후속 단계(보고서 B)에서 적용한다.');
L.push('6. **중첩 표본**: 같은 날짜에 수백 종목이 동시에 조건을 만족할 수 있어, 클러스터 t값은 날짜 단위로 계산했지만 lift 자체의 독립표본 수는 더 작다고 보아야 한다.');
L.push('7. **비용 후 성과**: 조건 발생 시 평균 수익에서 비용을 뺀 값이 대부분의 시장에서 기준선 대비 초과로 이어지지 않았다(§2의 비용후 열). lift가 있어도 비용을 넘는 초과수익이 없으면 실전 가치는 없다.');
L.push('8. FUTURES 4H 이력이 짧아(약 1.9년) 국면별 결론이 어렵다. SPOT 1D는 24시간 정의에서 OOS 기본확률이 1.9%로 낮아 lift 추정이 불안정하다.');
L.push('');
L.push('---');
L.push('실행권한: NONE. 이 문서의 수치는 전부 재현 가능한 스크립트(`pre-rally-events.mjs`) 산출이며, 검증되지 않은 기대값을 성공으로 표기하지 않았다.');

writeFileSync(OUT_MD, L.join('\n'));
writeFileSync(OUT_JSON, JSON.stringify(summary));
console.log('saved', OUT_MD);
console.log('common(4):', fourCommon.join(',') || 'none');
console.log('common(2-3):', multiCommon.map((a) => `${a}[${summary.common[a].consistentMarkets.join('/')}]`).join(', ') || 'none');
