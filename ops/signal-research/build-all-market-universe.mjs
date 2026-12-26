#!/usr/bin/env node
// 전 종목 유니버스 정의 (연구 전용, 공개 데이터).
// 소스: /var/lib/investment-research-production/research-universe-v2/state.json 의 상장 목록 + 일 유동성 프로브.
// 규칙(대표 승인 2026-12-26):
//  - 거래대금 하한: KR 3억원 / US $5M / SPOT 3억원 / FUTURES $1M (최근 120거래일 중위값)
//  - 상장 3개월(90일) 미만 제외
//  - 거래정지 추정 제외: 최근 창에서 거래대금 0인 날 비중 > 10%
//  - 생존편향: 상장 목록은 "현재 상장 종목"만 제공 → 상장폐지 종목 미포함(보고서에 명시)
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const STATE = '/var/lib/investment-research-production/research-universe-v2/state.json';
const OUT_DIR = '/root/seungjae20260713/data/all-market-research';
const OUT = path.join(OUT_DIR, 'universe.json');

export const RULES = Object.freeze({
  KR: { source: 'YAHOO_KR_1D', minDailyValue: 3e8, unit: 'KRW', minHistoryDays: 90, maxZeroValueShare: 0.10 },
  US: { source: 'YAHOO_US_1D', minDailyValue: 5e6, unit: 'USD', minHistoryDays: 90, maxZeroValueShare: 0.10 },
  SPOT: { source: 'UPBIT_1H', minDailyValue: 3e8, unit: 'KRW', minHistoryDays: 90, maxZeroValueShare: 0.10 },
  FUTURES: { source: 'BITGET_1H', minDailyValue: 1e6, unit: 'USD', minHistoryDays: 90, maxZeroValueShare: 0.10 },
});

const state = JSON.parse(readFileSync(STATE, 'utf8'));
const universe = {
  schemaVersion: 'all-market-universe-v1',
  generatedAt: new Date().toISOString(),
  sourceState: STATE,
  survivorshipBiasNote: '상장 목록은 현재 상장 종목만 제공(상장폐지 종목 미포함). 결과 해석 시 생존편향 한계를 명시한다.',
  rules: RULES,
  lanes: {},
};

for (const [lane, rule] of Object.entries(RULES)) {
  const src = state.sources[rule.source];
  const probes = src?.probes ?? {};
  const detail = src?.listingDetail ?? {};
  const rows = [];
  const excluded = { liquidity: 0, age: 0, halted: 0, noProbe: 0 };
  for (const symbol of Object.keys(src?.listedAt?.length ? {} : probes)) { /* noop: probes 키 순회 */ }
  for (const [symbol, p] of Object.entries(probes)) {
    const value = Number(p?.medianDailyValue);
    const age = Number(p?.historyDays);
    const zeros = Number(p?.zeroValueShare);
    if (!Number.isFinite(value) || !Number.isFinite(age)) { excluded.noProbe += 1; continue; }
    if (age < rule.minHistoryDays) { excluded.age += 1; continue; }
    if (Number.isFinite(zeros) && zeros > rule.maxZeroValueShare) { excluded.halted += 1; continue; }
    if (value < rule.minDailyValue) { excluded.liquidity += 1; continue; }
    const d = detail[symbol] ?? {};
    rows.push({
      symbol,
      medianDailyValue: Math.round(value),
      historyDays: age,
      zeroValueShare: zeros,
      name: d.name ?? undefined,
      board: d.board ?? undefined,
      warning: d.warning === true ? true : undefined,
    });
  }
  rows.sort((a, b) => b.medianDailyValue - a.medianDailyValue || a.symbol.localeCompare(b.symbol));
  universe.lanes[lane] = {
    source: rule.source,
    listedCount: Array.isArray(src?.listing) ? src.listing.length : null,
    probedCount: Object.keys(probes).length,
    selectedCount: rows.length,
    excluded,
    symbols: rows,
  };
}

mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(OUT, JSON.stringify(universe, null, 1));
for (const [lane, v] of Object.entries(universe.lanes)) {
  console.log(`[universe] ${lane} listed=${v.listedCount} probed=${v.probedCount} selected=${v.selectedCount} excluded=${JSON.stringify(v.excluded)}`);
}
console.log(`[universe] -> ${OUT}`);
