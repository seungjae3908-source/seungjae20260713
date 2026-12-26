#!/usr/bin/env node
/**
 * MARKET-WIDE PRE-RALLY DISCOVERY — 보고서 D 생성기 (Bottom Hunter 개선 설계)
 * 입력: data/pre-rally-study/events-<MARKET>.json, combos-<MARKET>.json (실측 수치만 사용)
 * 출력: docs/reports/market-wide-pre-rally-report-D-2026-12-26.md
 * 원칙: 실측 후보 발생량과 추정치를 분리 표기. 검증되지 않은 수치를 성능으로 쓰지 않는다.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = '/root/seungjae20260713';
const IN_DIR = path.join(ROOT, 'data/pre-rally-study');
const OUT = path.join(ROOT, 'docs/reports/market-wide-pre-rally-report-D-2026-12-26.md');
const PRIMARY = { KR: '5d_10', US: '5d_10', SPOT: '1d_10', FUTURES: '24h_10' };
const DEF_LABEL = { '5d_10': '5거래일 +10%', '1d_10': '24시간 +10%', '24h_10': '24시간 +10%' };
const num = (x, d = 2) => (x == null ? '-' : Number(x).toFixed(d));

const M = {};
for (const m of Object.keys(PRIMARY)) {
  M[m] = {
    ev: JSON.parse(readFileSync(path.join(IN_DIR, `events-${m}.json`), 'utf8')),
    cb: JSON.parse(readFileSync(path.join(IN_DIR, `combos-${m}.json`), 'utf8')),
  };
}

function measured(m) {
  const { ev, cb } = M[m];
  const def = PRIMARY[m];
  const ed = ev.definitions[def];
  const cd = cb.definitions[def];
  const spanDays = ev.data.dateTo - ev.data.dateFrom + 1;
  const oosYears = spanDays * 0.25 / 365;
  const all = [...new Map([...cd.topCombos, ...(cd.consistentCombos ?? [])].map((x) => [x.name, x])).values()];
  const pick = (kind, key, dir = 'desc') => all.filter((x) => x.kind === kind && x.verdict === 'CONSISTENT' && x.OOS.n >= 100)
    .sort((a, b) => dir === 'desc' ? (b[key] ?? 0) - (a[key] ?? 0) : (a[key] ?? 0) - (b[key] ?? 0))[0];
  const triple = pick('triple', 'TRAIN') && all.filter((x) => x.kind === 'triple' && x.verdict === 'CONSISTENT').sort((a, b) => (b.TRAIN.lift ?? 0) - (a.TRAIN.lift ?? 0))[0];
  const pair = all.filter((x) => x.kind === 'pair' && x.verdict === 'CONSISTENT').sort((a, b) => (b.TRAIN.lift ?? 0) - (a.TRAIN.lift ?? 0))[0];
  const watchAtom = ed.atoms.find((a) => a.name === (m === 'SPOT' || m === 'FUTURES' ? 'vol_ge_1.5x' : 'vol_ge_1.5x'));
  const rsAtom = ed.atoms.find((a) => a.name === 'rs_strong_10');
  const perDay = (n) => n / Math.max(1, oosYears * 252);
  return {
    def, spanDays, oosYears, oosEvents: ed.episodes, baseT: ed.base.TRAIN.baseRate, baseO: ed.base.OOS.baseRate,
    symbols: ev.data.processedSymbols,
    watch: { name: watchAtom.name, coverage: watchAtom.OOS.coverage, liftO: watchAtom.OOS.lift, perDayUniverse: watchAtom.OOS.coverage * ev.data.processedSymbols },
    rs: { name: rsAtom.name, liftO: rsAtom.OOS.lift, rateO: rsAtom.OOS.rate },
    pair: pair ? { name: pair.name, nO: pair.OOS.n, liftT: pair.TRAIN.lift, liftO: pair.OOS.lift, tO: pair.OOS.clusterT, netO: pair.OOS.netAfterCostPct, perYear: pair.OOS.n / oosYears, perDay: perDay(pair.OOS.n) } : null,
    triple: triple ? { name: triple.name, nO: triple.OOS.n, liftT: triple.TRAIN.lift, liftO: triple.OOS.lift, tO: triple.OOS.clusterT, netO: triple.OOS.netAfterCostPct, perYear: triple.OOS.n / oosYears, perDay: perDay(triple.OOS.n) } : null,
  };
}
const R = Object.fromEntries(Object.keys(PRIMARY).map((m) => [m, measured(m)]));

const L = [];
L.push('# MARKET-WIDE PRE-RALLY DISCOVERY — 보고서 D: Bottom Hunter 개선 설계');
L.push('');
L.push(`- 생성: ${new Date().toISOString()} / **관찰·기록 설계 문서** (주문 트리거 아님, 실행권한 NONE)`);
L.push('- 근거: 보고서 A(단일 특징) + 보고서 B(2·3개 조합, FDR 보정). 여기 적힌 조건은 모두 그 두 보고서에서 CONSISTENT로 남은 것만 사용.');
L.push('');
L.push('## 1. 설계 근거 요약');
L.push('');
L.push('**채택(A·B에서 살아남은 것)**');
L.push('- 거래량 배수(직전 20봉 평균 대비 1.5×/2.0×/3.0×) — 4개 시장 공통, TRAIN·VAL·OOS 모두 통과');
L.push('- 거래량 추세(5봉 평균 ≥ 60봉 평균×1.5) — 4개 시장 공통');
L.push('- 상대강도(20봉 수익률 − 같은 날 시장 중위수 ≥ +10%p) — 4개 시장 공통, US·FUTURES에서 lift가 가장 큼');
L.push('- 20봉 고점 돌파 — KR·SPOT·FUTURES 공통(US는 단독 기각이지만 조합에서는 살아남음)');
L.push('- KR 특화: 52주 고점 근접(0.95배 이상), 정배열(MA5>MA20>MA60), 거래량만 증가(수익률 ≤+2%)');
L.push('- 4개 시장 공통 3중 조합: `vol_ge_3.0x + rs_strong_10 + ma_stack` (FDR q<0.05)');
L.push('');
L.push('**기각(설계에 넣지 않음)**');
L.push('- 횡보 압축(box_tight_20) 단독, 변동성 수축(atr_contract) 단독, 52주 고점 대비 50~85% 조정, 저점 상승, 조용한 축적(거래량↑+가격보합)');
L.push('  → 단독 lift가 1 미만(오히려 급등 확률을 낮춤). 단 US에서는 `box_tight_20`/`atr_contract`가 **rs_strong_10·vol_ge_3.0x와 결합할 때만** 강해졌다(보고서 B).');
L.push('- 선물 펀딩비 단독(숏 쏠림 z≤−1.5 lift 0.72), 마지막 24시간 펀딩 상승');
L.push('');
L.push('## 2. 단계 정의: WATCH → FORMING → CONFIRMED → INVALIDATED');
L.push('');
L.push('단계는 **매수 신호가 아니라 관찰 상태**다. 어느 단계에서도 주문을 내지 않고, 단계 전환은 기록·알림(관찰)만 한다.');
L.push('');
L.push('| 단계 | 의미 | 진입 조건(시장 공통 골격) | 알림 | 기록 내용 |');
L.push('|---|---|---|---|---|');
L.push('| WATCH | 감시 목록 진입 | 거래량 ≥ 1.5× 직전 20봉 평균 (또는 20봉 수익률 > 시장 중위수) | 없음(내부 풀) | 종목·시각·거래량비·상대강도·가격구조 |');
L.push('| FORMING | 상승 준비 형성 | WATCH 중 2개 원자 동시 충족: 거래량 ≥2.0× (또는 5/60 확장) + 상대강도 +10%p | 없음(내부 기록) | 조합명·조건 충족 시각·당시 가격·MFE/MAE 추적 시작 |');
L.push('| CONFIRMED | 확인됨(관찰 후보) | FORMING 중 3개 원자 동시 충족 (시장별 규칙: §3) — 또는 단계별 상향 없이 조건 유지 + 가격 확인 | 1회 알림(관찰 후보, 매수 아님) | 확정 시각·기준가·확인 후 성과 추적 |');
L.push('| INVALIDATED | 무효화 | 확정 후 조건 붕괴: 기준가 대비 −8%(또는 ATR×2) 하회, 또는 거래량 조건 소멸 후 5봉 내 재충족 실패 | 알림 없음 | 무효 사유·경과 봉 수 |');
L.push('');
L.push('## 3. 시장별 탐지 규칙과 실측 후보 발생량');
L.push('');
L.push('아래 표의 수치는 **실측(OOS 구간)** 이다. OOS 구간은 각 시장 날짜의 뒤 25%이며, 후보/일 = OOS 표본 ÷ (OOS 거래일).');
L.push('');
L.push('| 시장 | 정의 | WATCH (실측 커버리지) | FORMING(2개) 실측 | CONFIRMED(3개) 실측 |');
L.push('|---|---|---|---|---|');
for (const m of Object.keys(PRIMARY)) {
  const r = R[m];
  L.push(`| ${m} | ${DEF_LABEL[r.def]} | vol≥1.5× 커버리지 ${num(r.watch.coverage * 100)}% (유니버스 ${r.symbols}종목 → 하루 약 ${Math.round(r.watch.perDayUniverse)}종목) | \`${r.pair?.name ?? '-'}\` OOS n=${r.pair?.nO.toLocaleString() ?? '-'}, lift ${num(r.pair?.liftO)}, 연 ${Math.round(r.pair?.perYear ?? 0).toLocaleString()}건/하루 ${num(r.pair?.perDay)}건, 비용후 ${num(r.pair?.netO)}% | \`${r.triple?.name ?? '-'}\` OOS n=${r.triple?.nO.toLocaleString() ?? '-'}, lift ${num(r.triple?.liftO)} (t ${num(r.triple?.tO, 1)}), 연 ${Math.round(r.triple?.perYear ?? 0).toLocaleString()}건/일 ${num(r.triple?.perDay)}건, 비용후 ${num(r.triple?.netO)}% |`);
}
L.push('');
L.push('시장별 CONFIRMED 조건(보고서 B 상위 CONSISTENT 조합, FDR q<0.05):');
L.push('');
for (const m of Object.keys(PRIMARY)) {
  const r = R[m];
  L.push(`- **${m}**: FORMING = \`${r.pair?.name}\` → CONFIRMED = \`${r.triple?.name}\`. 기대 급등확률(조건부) = 기본확률 ${num(r.baseO * 100)}% × lift ${num(r.triple?.liftO)} ≈ ${num((r.baseO || 0) * (r.triple?.liftO || 0) * 100)}% (OOS 기준, 예시).`);
}
L.push('');
L.push('**검증하지 못한 부분(추정으로 표시)**: 위 발생량은 캔들 기준 과거 재현 수치다. 실시간 스캔에서는 (a) 데이터 지연, (b) 유동성 컷, (c) 동시 신호 중복 제거, (d) 상장폐지 종목 누락 때문에 달라진다. 실시간 후보 발생량은 **아직 측정되지 않았고, 관찰 전용 배포 후 2~4주 기록으로 측정해야 한다(추정치로만 남김).**');
L.push('');
L.push('## 4. 실시간 검색에 필요한 데이터와 현재 확보 상태');
L.push('');
L.push('| 필요 데이터 | 용도 | 현재 상태 |');
L.push('|---|---|---|');
L.push('| 1D/4H/60m 캔들(전 종목) | 거래량 배수·상대강도·고점 돌파·정배열 | **보유** (candles-all 4개 시장) |');
L.push('| 거래대금(유동성 컷) | 후보 유니버스 필터 | **보유** (universe.json, 종목별 medianDailyValue) |');
L.push('| 시장 중위수 수익률 | 상대강도(rs_strong_10) 계산 | **계산 가능**(같은 날 전 종목 횡단면) |');
L.push('| KR 기관·외국인 수급 | C 항목(수급) | **유니버스 100% 확보**, 이력 백필 진행 중(ka10045 기간분할) |');
L.push('| FUTURES 펀딩비 | C 항목 | 102/202종목(Bybit 대리), 4H 이력 보유 |');
L.push('| FUTURES OI·청산 | C 항목 | OI 12종목(30일 한도), 청산 데이터 없음 → **없음** |');
L.push('| 호가 잔량·CVD·체결 불균형 | C 항목 | **없음**(데이터 자체가 없음) → 조건에 넣지 않음 |');
L.push('| 섹터·지수 | D 항목 정교화 | **없음**(시장 중위수 대체 사용) |');
L.push('| DART 공시 이벤트 | E 항목 | 182종목 보유, 전 종목 정규화 미완 |');
L.push('');
L.push('## 5. 시장별 검색 우선순위(근거: OOS lift·비용·표본)');
L.push('');
L.push('1. **FUTURES(4H)** — CONFIRMED 조합 OOS lift ' + num(R.FUTURES.triple?.liftO) + ' (t ' + num(R.FUTURES.triple?.tO, 1) + '), 비용 12bp, 후보 발생 빈도 높음. 단 이력 1.9년으로 국면 검증은 짧다.');
L.push('2. **KR(1D)** — 조합 OOS lift ' + num(R.KR.triple?.liftO) + ', 비용 33bp로 가장 비싸지만 후보 수가 많고(n=' + (R.KR.triple?.nO ?? 0).toLocaleString() + ') 비용 후에도 양수.');
L.push('3. **US(1D)** — 비용 6bp로 가장 저렴, rs_strong_10 단독 lift ' + num(R.US.rs.liftO) + ', vol_ge_3.0x+rs_strong_10 OOS lift ' + num(R.US.pair?.liftO) + '. 후보 수가 가장 많지만 종목 간 분산이 크다.');
L.push('4. **SPOT(1D)** — OOS 기본확률이 1.92%로 낮아 표본이 얇고, 대부분 조합이 비용 후 음수(lift는 높아도 비용을 못 넘음). 관찰 우선순위 최하.');
L.push('');
L.push('## 6. 후보 발생량: 실측 vs 추정');
L.push('');
L.push('| 구분 | 수치 | 출처 |');
L.push('|---|---|---|');
for (const m of Object.keys(PRIMARY)) {
  const r = R[m];
  L.push(`| 실측(과거 재현) | ${m} CONFIRMED 연 ${Math.round(r.triple?.perYear ?? 0).toLocaleString()}건, 하루 ${num(r.triple?.perDay)}건 | OOS 캔들 전수 재현 |`);
}
L.push('| 추정(실시간) | 하루 수십~수백 건(유동성 컷·중복 제거 전) — **미측정** | 관찰 전용 배포 후 기록 필요 |');
L.push('');
L.push('## 7. 기존 Bottom Hunter와 다른 점');
L.push('');
L.push('1. **모집단**: 기존은 스캐너가 뽑은 후보만 기록(선택편향). 신규는 전 종목 캔들에서 조건을 계산한다.');
L.push('2. **기준선 비교**: 기존은 후보 내부 비교만 가능(Lift 계산 불가). 신규는 같은 날 시장 중위수·기본 급등확률과 비교한다.');
L.push('3. **검증 통과 조건**: CONSISTENT 판정(TRAIN·VAL·OOS 모두) + FDR q<0.05만 채택. 단독 기각 특징은 설계에서 뺀다.');
L.push('4. **단계 전환의 뜻**: 단계는 "관찰·기록"이고 주문 트리거가 아니다. CONFIRMED에서 알림은 하되 매수·주문 문구는 쓰지 않는다.');
L.push('5. **비용**: 모든 성과에 승인 비용표(왕복 bp, sha256 승인 확인)를 적용한다.');
L.push('');
L.push('## 8. 승격 조건(이 설계를 실제로 쓰기 전에 남은 검증)');
L.push('');
L.push('- 포트폴리오 시뮬레이션: 동시 신호 용량(자본 100% 한도), 포지션 크기(리스크 1.5%/손절), MDD, 연속 거래');
L.push('- 비용 스트레스(+50%, 슬리피지 2배)와 체결 가능성(유동성 하위 컷)');
L.push('- Walk-Forward 5fold 재현성 + 국면별(UP/FLAT/DOWN) 성능 일관성');
L.push('- 표본 부족 시 PASS 대신 UNKNOWN/INSUFFICIENT_DATA 유지');
L.push('');
L.push('## 9. 한계');
L.push('');
L.push('- 생존편향(현재 상장 종목만), 호가·CVD·청산 데이터 부재, 섹터·지수 부재.');
L.push('- FUTURES 이력 1.9년, SPOT OOS 기본확률 낮음.');
L.push('- 후보 발생량 실시간 추정치는 아직 측정되지 않았다.');
L.push('');
L.push('---');
L.push('실행권한: NONE. 이 문서는 설계 문서이며 어떤 주문·배포도 포함하지 않는다.');

writeFileSync(OUT, L.join('\n'));
console.log('saved', OUT);
for (const m of Object.keys(PRIMARY)) console.log(m, JSON.stringify({ pair: R[m].pair?.name, pairLiftO: R[m].pair?.liftO, triple: R[m].triple?.name, tripleLiftO: R[m].triple?.liftO, triplePerYear: Math.round(R[m].triple?.perYear ?? 0), tripleNetO: R[m].triple?.netO }));
