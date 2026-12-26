/**
 * Bottom Hunter S1.0 테스트.
 *
 * 필수 항목: 단위, 조건식 경계값, T/F/U 전파, 미래 데이터 차단, 확정 봉, 결측 주입,
 * 상태 전이, 중복 후보, 모집단 전체 기록, 시장별 API 연결.
 * 실행: node test.mjs unit (또는 esbuild 번들 후 node --test)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { LANE_CONFIGS, LANE_IDS } from './config';
import {
  buildSnapshot,
  computeScore,
  decideState,
  evaluateConfirms,
  evaluateGates,
  evaluateGroups,
  evaluateInvalidation,
  evaluateSetup,
  tAnd,
  tNot,
  tOr,
  tri,
  type Candle,
  type GateResult,
  type GroupResult,
  type Snapshot,
} from './engine';
import { barFreshnessSec, cutClosedBars, readCandleFile } from './adapter';
import {
  crossSectionalRank,
  kstIso,
  latestLaneFilePath,
  readLaneLatest,
  readStatus,
  readTransitionsTail,
  scanAllLanes,
  scanLane,
  stateFilePath,
  transitionsFilePath,
} from './scan-service';
import { bottomHunterRouter } from './router';

const DAY = 24 * 3600 * 1000;

function makeBars(count: number, opts: { start?: number; end?: number; volume?: number; endTime?: number; wobble?: number } = {}): Candle[] {
  const endTime = opts.endTime ?? Date.UTC(2029, 11, 30);
  const startPrice = opts.start ?? 100;
  const endPrice = opts.end ?? 90;
  const bars: Candle[] = [];
  for (let i = 0; i < count; i++) {
    const frac = count > 1 ? i / (count - 1) : 1;
    const base = startPrice + (endPrice - startPrice) * frac;
    const wobble = opts.wobble ?? 0.4;
    const open = base;
    const close = base + (i % 2 === 0 ? wobble : -wobble);
    const high = Math.max(open, close) + 0.2;
    const low = Math.min(open, close) - 0.2;
    bars.push({
      time: endTime - (count - 1 - i) * DAY,
      open,
      high,
      low,
      close,
      volume: opts.volume ?? 1_000_000,
    });
  }
  return bars;
}

async function writeCandleFixture(
  root: string,
  lane: string,
  symbol: string,
  suffix: string,
  rows: Candle[],
  source = 'fixture',
): Promise<void> {
  const dir = path.join(root, 'indicator-research', 'candles-all', lane);
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, `${symbol}${suffix}`),
    JSON.stringify({ lane, symbol, timeframe: suffix, source, rows }),
    'utf8',
  );
}

async function writeUniverseFixture(root: string, universe: unknown): Promise<string> {
  const file = path.join(root, 'bottom-hunter', 'universe.json');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(universe), 'utf8');
  return file;
}

function baseSnapshot(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    index: 199,
    bars: 200,
    lastBarTime: Date.UTC(2029, 11, 30),
    open: 90,
    high: 92,
    low: 89,
    close: 91,
    volume: 2_000_000,
    ema20: 90,
    ema20SlopeUp: true,
    ema50: 95,
    atr14: 2,
    atr50: 3,
    atrPct: 0.02,
    lowN: 89,
    highN: 91.5,
    maxHighPrevM: 90.5,
    ret5: 0.01,
    ret20: 0.03,
    swingLow: 88.5,
    volMed20: 1_000_000,
    volRatio: 2,
    volExpandCount: 2,
    rangePctile10: 0.2,
    rsi14: 48,
    rsiRebound: true,
    macdHist: 0.1,
    macdHistPrev: -0.05,
    vwap: 89.5,
    pocProxy: 89,
    auxBars: 100,
    flowInstZ20: null,
    flowForZ20: null,
    flowBothNetBuy: null,
    flowDate: null,
    flowRowsUsed: 0,
    ...overrides,
  };
}

function groupsFromStatuses(map: Record<string, 'T' | 'F' | 'U'>): GroupResult[] {
  const ids = ['E1', 'E2', 'E3', 'E4', 'E5', 'E6'] as const;
  return ids.map((id) => ({
    id,
    label: id,
    status: map[id] ?? 'F',
    detail: '',
    value: null,
    threshold: '',
    score: map[id] === 'U' ? null : 0.5,
  }));
}

const gatesAllTrue: GateResult = { data: 'T', liquidity: 'T', price: 'T', volCap: 'T', details: {} };
const lane = LANE_CONFIGS.KR;

// ───────────────────────── 1. 3값 논리 ─────────────────────────

test('T/F/U 전파: NOT·AND·OR (Kleene)', () => {
  assert.equal(tNot('T'), 'F');
  assert.equal(tNot('F'), 'T');
  assert.equal(tNot('U'), 'U');
  assert.equal(tAnd('T', 'T'), 'T');
  assert.equal(tAnd('T', 'U'), 'U');
  assert.equal(tAnd('T', 'F'), 'F');
  assert.equal(tAnd('U', 'F'), 'F');
  assert.equal(tOr('F', 'F'), 'F');
  assert.equal(tOr('F', 'U'), 'U');
  assert.equal(tOr('T', 'F'), 'T');
  assert.equal(tri(true), 'T');
  assert.equal(tri(false), 'F');
  assert.equal(tri(null), 'U');
  assert.equal(tri(undefined), 'U');
});

test('UNKNOWN 은 충족(TRUE)으로 승격되지 않는다', () => {
  const groups = groupsFromStatuses({ E1: 'T', E2: 'U', E3: 'U', E4: 'U', E5: 'U', E6: 'F' });
  const setup = { status: 'U' as const, detail: 'x' };
  const confirms = {
    c1Breakout: 'U' as const,
    c2Volume: 'U' as const,
    c3FlowOrStrength: 'U' as const,
    c4VwapPoc: 'U' as const,
    details: {},
  };
  const invalidation = { status: 'F' as const, triggers: [] };
  const decision = decideState({
    lane,
    gates: gatesAllTrue,
    setup,
    groups,
    confirms,
    invalidation,
    prev: null,
    newsBarsSinceAnchor: 0,
    now: 1,
  });
  assert.notEqual(decision.state, 'EARLY');
  assert.notEqual(decision.state, 'CONFIRM');
  assert.equal(decision.state, 'WATCH');
});

// ───────────────────────── 2. 횡단면 순위 ─────────────────────────

test('crossSectionalRank: 범위 0..1, 동순위 평균, null 제외, 표본<2 → null', () => {
  const ranks = crossSectionalRank([1, 2, 3, 4]);
  assert.deepEqual(ranks, [0, 1 / 3, 2 / 3, 1]);
  const tied = crossSectionalRank([5, 5, 10]);
  assert.equal(tied[0], tied[1]);
  assert.ok((tied[0] as number) > 0 && (tied[0] as number) < 1);
  assert.equal(tied[2], 1);
  const withNull = crossSectionalRank([null, 1, 2]);
  assert.equal(withNull[0], null);
  assert.deepEqual(crossSectionalRank([1, null]), [null, null]);
});

// ───────────────────────── 3. 미래 데이터 차단·확정 봉 ─────────────────────────

test('cutClosedBars: 진행 중 봉과 미래 봉을 배제한다', () => {
  const t0 = Date.UTC(2029, 0, 1);
  const bars: Candle[] = [
    { time: t0, open: 1, high: 1, low: 1, close: 1, volume: 1 },
    { time: t0 + DAY, open: 2, high: 2, low: 2, close: 2, volume: 1 },
    { time: t0 + 2 * DAY, open: 3, high: 3, low: 3, close: 3, volume: 1 },
  ];
  // 2029-01-03 01:00 → 3일차 봉은 아직 확정 전(close 시각 t0+3DAY)
  const closed = cutClosedBars(bars, DAY, t0 + 2 * DAY + 3600 * 1000);
  assert.equal(closed.length, 2);
  assert.equal(closed[closed.length - 1].close, 2);
  // 정확히 마감 시각이면 포함
  const atClose = cutClosedBars(bars, DAY, t0 + 2 * DAY + DAY);
  assert.equal(atClose.length, 3);
});

test('buildSnapshot: 형성 중인 마지막 봉은 계산에 포함되지 않는다', () => {
  const bars = makeBars(120);
  const now = bars[bars.length - 1].time + DAY - 3600 * 1000; // 마지막 봉 마감 1시간 전
  const closed = cutClosedBars(bars, DAY, now);
  const snap = buildSnapshot(closed, [], [], LANE_CONFIGS.US);
  assert.ok(snap);
  assert.equal(snap!.lastBarTime, bars[bars.length - 2].time);
  assert.notEqual(snap!.close, bars[bars.length - 1].close);
});

test('KR 수급은 평가 봉 날짜(KST) 이전 영업일까지만 사용한다(당일 수급 누출 차단)', () => {
  const bars = makeBars(200, { endTime: Date.UTC(2029, 11, 30) });
  const lastBar = bars[bars.length - 1];
  const asofDate = (kstIso(lastBar.time) as string).slice(0, 10).replace(/-/gu, '');
  const flows: Array<{ dt: string; instNetDaily: number | null; foreignNetDaily: number | null }> = [];
  for (let i = 1; i <= 25; i++) {
    flows.push({ dt: `202901${String(i).padStart(2, '0')}`, instNetDaily: -100, foreignNetDaily: -100 });
  }
  // 평가일 당일: 아직 장중이므로 알 수 없는 값 → 사용되면 안 된다
  flows.push({ dt: asofDate, instNetDaily: 99999, foreignNetDaily: 99999 });
  const snap = buildSnapshot(bars, [], flows, LANE_CONFIGS.KR);
  assert.ok(snap);
  assert.ok(snap!.flowDate !== null);
  assert.ok((snap!.flowDate as string) < asofDate, '당일 수급이 사용되면 안 된다');
  assert.equal(snap!.flowBothNetBuy, false);
});

test('결측 수급은 0(순매수 아님)이 아니라 UNKNOWN 으로 남는다', () => {
  const bars = makeBars(200, { endTime: Date.UTC(2029, 11, 30) });
  const flows = Array.from({ length: 25 }, (_, i) => ({
    dt: `202901${String(i + 1).padStart(2, '0')}`,
    instNetDaily: null,
    foreignNetDaily: 50,
  }));
  const snap = buildSnapshot(bars, [], flows, LANE_CONFIGS.KR);
  assert.ok(snap);
  assert.equal(snap!.flowBothNetBuy, null);
});

// ───────────────────────── 4. 게이트·경계값 ─────────────────────────

test('게이트: 유동성 미상(null)은 U, 기준 미달은 F, 히스토리 부족은 data F', () => {
  const snap = baseSnapshot();
  const unknown = evaluateGates(snap, lane, null);
  assert.equal(unknown.liquidity, 'U');
  const below = evaluateGates(snap, lane, lane.liqMin - 1);
  assert.equal(below.liquidity, 'F');
  const above = evaluateGates(snap, lane, lane.liqMin);
  assert.equal(above.liquidity, 'T');
  const shortSnap = baseSnapshot({ bars: lane.minHistory - 1 });
  const shortGate = evaluateGates(shortSnap, lane, lane.liqMin);
  assert.equal(shortGate.data, 'F');
});

test('게이트 U 동결: 기존 활성 후보는 상태를 유지하고, 비후보는 NONE', () => {
  const groups = groupsFromStatuses({ E1: 'T', E3: 'T' });
  const setup = { status: 'T' as const, detail: '' };
  const confirms = evaluateConfirms(baseSnapshot(), groups, lane, 0.5);
  const invalidation = { status: 'F' as const, triggers: [] };
  const prev = {
    state: 'EARLY' as const,
    anchorTime: 1,
    anchorBase: 100,
    anchorAtr: 1,
    swingLow: 90,
    lastScanAt: 1,
    lastStateChangeAt: 1,
    peakState: 'EARLY' as const,
    cooldownUntil: 0,
  };
  const frozen = decideState({
    lane,
    gates: { ...gatesAllTrue, liquidity: 'U' },
    setup,
    groups,
    confirms,
    invalidation,
    prev,
    newsBarsSinceAnchor: 1,
    now: 10,
  });
  assert.equal(frozen.state, 'EARLY');
  assert.ok(frozen.reasonCodes.includes('STATE_FROZEN'));
  const fresh = decideState({
    lane,
    gates: { ...gatesAllTrue, liquidity: 'U' },
    setup,
    groups,
    confirms,
    invalidation,
    prev: null,
    newsBarsSinceAnchor: 0,
    now: 10,
  });
  assert.equal(fresh.state, 'NONE');
});

test('CONFIRM 은 확인요소 2개 이상 + 가격확인(C1 또는 C4) 필수', () => {
  const groups = groupsFromStatuses({ E1: 'T', E3: 'T', E5: 'T' });
  const setup = { status: 'T' as const, detail: '' };
  const invalidation = { status: 'F' as const, triggers: [] };
  const ctxBase = {
    lane,
    gates: gatesAllTrue,
    setup,
    groups,
    invalidation,
    prev: null,
    newsBarsSinceAnchor: 0,
    now: 10,
  };
  // c1(T) + c2(T) → CONFIRM
  const c1c2 = {
    c1Breakout: 'T' as const,
    c2Volume: 'T' as const,
    c3FlowOrStrength: 'F' as const,
    c4VwapPoc: 'F' as const,
    details: {},
  };
  assert.equal(decideState({ ...ctxBase, confirms: c1c2 }).state, 'CONFIRM');
  // c2(T) + c3(T) 만으로는 가격확인 없음 → CONFIRM 아님(EARLY)
  const c2c3 = {
    c1Breakout: 'F' as const,
    c2Volume: 'T' as const,
    c3FlowOrStrength: 'T' as const,
    c4VwapPoc: 'U' as const,
    details: {},
  };
  assert.equal(decideState({ ...ctxBase, confirms: c2c3 }).state, 'EARLY');
});

test('상태 전이: 후보 이력이 없으면 구조저점 이탈이어도 INVALIDATED 가 아니다', () => {
  const snap = baseSnapshot({ close: 80, swingLow: 88, atr14: 2 }); // close < swingLow - 0.5ATR
  const groups = groupsFromStatuses({ E1: 'F', E2: 'F', E3: 'F', E4: 'F', E5: 'F', E6: 'F' });
  const setup = evaluateSetup(snap, groups);
  const confirms = evaluateConfirms(snap, groups, lane, null);
  const invalidation = evaluateInvalidation(snap, lane, null);
  assert.equal(invalidation.status, 'T');
  const decision = decideState({
    lane,
    gates: gatesAllTrue,
    setup: { status: 'F', detail: '' },
    groups,
    confirms,
    invalidation,
    prev: null,
    newsBarsSinceAnchor: 0,
    now: 10,
  });
  assert.notEqual(decision.state, 'INVALIDATED');
  assert.equal(decision.state, 'NONE');
});

test('상태 전이: 활성 후보 무효화 → INVALIDATED, 쿨다운 중 재진입 차단, TTL 초과 → EXPIRED', () => {
  const snap = baseSnapshot();
  const groups = groupsFromStatuses({ E1: 'T', E2: 'T', E3: 'T' });
  const setup = { status: 'T' as const, detail: '' };
  const confirms = evaluateConfirms(snap, groups, lane, 0.9);
  const prev = {
    state: 'EARLY' as const,
    anchorTime: Date.UTC(2029, 11, 20),
    anchorBase: 100,
    anchorAtr: 2,
    swingLow: 95,
    lastScanAt: 1,
    lastStateChangeAt: 1,
    peakState: 'EARLY' as const,
    cooldownUntil: 0,
  };
  const invalidationT = { status: 'T' as const, triggers: [] };
  const invalidated = decideState({
    lane,
    gates: gatesAllTrue,
    setup,
    groups,
    confirms,
    invalidation: invalidationT,
    prev,
    newsBarsSinceAnchor: 2,
    now: 100,
  });
  assert.equal(invalidated.state, 'INVALIDATED');
  // 무효화 이후 쿨다운 중
  const cooled = decideState({
    lane,
    gates: gatesAllTrue,
    setup,
    groups,
    confirms,
    invalidation: { status: 'F', triggers: [] },
    prev: { ...prev, state: 'INVALIDATED', cooldownUntil: 500 },
    newsBarsSinceAnchor: 2,
    now: 100,
  });
  assert.equal(cooled.state, 'NONE');
  assert.ok(cooled.reasonCodes.includes('COOLDOWN'));
  // 쿨다운 종료 후에는 다시 평가
  const afterCooldown = decideState({
    lane,
    gates: gatesAllTrue,
    setup,
    groups,
    confirms,
    invalidation: { status: 'F', triggers: [] },
    prev: { ...prev, state: 'INVALIDATED', cooldownUntil: 50 },
    newsBarsSinceAnchor: 2,
    now: 100,
  });
  assert.ok(['WATCH', 'EARLY', 'CONFIRM'].includes(afterCooldown.state));
  // TTL 초과
  const expired = decideState({
    lane,
    gates: gatesAllTrue,
    setup,
    groups,
    confirms,
    invalidation: { status: 'F', triggers: [] },
    prev,
    newsBarsSinceAnchor: lane.ttlBars + 1,
    now: 100,
  });
  assert.equal(expired.state, 'EXPIRED');
});

test('EARLY 와 WATCH 는 서로 배타적이다(증거 2개 미만은 EARLY 불가)', () => {
  const groups = groupsFromStatuses({ E1: 'T', E2: 'F', E3: 'F', E4: 'F', E5: 'F', E6: 'F' });
  const setup = { status: 'T' as const, detail: '' };
  const confirms = evaluateConfirms(baseSnapshot(), groups, lane, 0.5);
  const decision = decideState({
    lane,
    gates: gatesAllTrue,
    setup,
    groups,
    confirms,
    invalidation: { status: 'F', triggers: [] },
    prev: null,
    newsBarsSinceAnchor: 0,
    now: 10,
  });
  assert.equal(decision.state, 'WATCH');
  const coreOnly = groupsFromStatuses({ E1: 'F', E2: 'F', E3: 'T', E4: 'T', E5: 'F', E6: 'F' });
  const decision2 = decideState({
    lane,
    gates: gatesAllTrue,
    setup,
    groups: coreOnly,
    confirms,
    invalidation: { status: 'F', triggers: [] },
    prev: null,
    newsBarsSinceAnchor: 0,
    now: 10,
  });
  // 핵심그룹(E1/E2/E6) 없이는 EARLY 불가
  assert.notEqual(decision2.state, 'EARLY');
});

// ───────────────────────── 5. 점수 범위 ─────────────────────────

test('점수는 0..100 범위, U 그룹은 분모 제외 + confidence 감소, 감점은 25p 상한', () => {
  const us = LANE_CONFIGS.US;
  const snap = baseSnapshot({ atrPct: 0.2, lastBarTime: 1 });
  const groups = evaluateGroups(snap, us, 0.9);
  const score = computeScore(groups, us, snap, 1, true);
  assert.ok(score.total >= 0 && score.total <= 100);
  assert.ok(score.confidence <= 1 && score.confidence >= 0);
  const e4 = score.components.find((c) => c.group === 'E4');
  assert.ok(e4 && e4.excluded === 'FLOW_DATA_NOT_AVAILABLE_US');
  const unknownGroups = groupsFromStatuses({ E1: 'U', E2: 'U', E3: 'U', E4: 'U', E5: 'U', E6: 'U' });
  const allUnknown = computeScore(unknownGroups, us, snap, 1, false);
  assert.equal(allUnknown.confidence, 0);
  assert.ok(allUnknown.total >= 0 && allUnknown.total <= 100);
  const penalties = score.penalties.reduce((a, b) => a + b.points, 0);
  const componentsSum = score.components.filter((c) => c.contribution !== null).reduce((a, b) => a + (b.contribution as number), 0);
  assert.ok(componentsSum <= 100.5 + 1e-9);
  assert.ok(penalties > 0);
  // US 가중치 합 = 1 (E4 제외 시 1)
  const w = us.weights;
  assert.equal(Math.round((w.E1 + w.E2 + w.E3 + w.E4 + w.E5 + w.E6) * 100) / 100, 1);
});

test('레인 가중치는 0..1 범위이고 합이 1 을 넘지 않는다(정규화는 엔진이 수행)', () => {
  for (const id of LANE_IDS) {
    const w = LANE_CONFIGS[id].weights;
    const sum = w.E1 + w.E2 + w.E3 + w.E4 + w.E5 + w.E6;
    assert.ok(sum > 0.9 && sum <= 1 + 1e-9, `${id} weights sum=${sum}`);
    for (const key of ['E1', 'E2', 'E3', 'E4', 'E5', 'E6'] as const) {
      assert.ok(w[key] >= 0 && w[key] <= 1, `${id}.${key}=${w[key]}`);
    }
  }
});

// ───────────────────────── 6. 스캔 통합(모집단·중복·결측 주입) ─────────────────────────

async function buildScanFixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'bh-fixture-'));
  const dataRoot = path.join(root, 'data');
  await mkdir(path.join(dataRoot, 'bottom-hunter'), { recursive: true });
  const now = Date.UTC(2030, 0, 2, 0, 0, 0);

  // AAA: 하락 후 20봉 압축(변동성 축소) + 거래량 동반 반등(활성 후보 기대)
  const base = makeBars(160, { start: 100, end: 90, volume: 1_000_000, endTime: Date.UTC(2029, 11, 30), wobble: 0.8 })
    .map((b) => ({ ...b, time: b.time - 20 * DAY }));
  base.push(...makeBars(20, { start: 90, end: 90, volume: 1_000_000, endTime: Date.UTC(2029, 11, 30), wobble: 0.1 }));
  base.push({
    time: Date.UTC(2029, 11, 31),
    open: 90,
    high: 91.2,
    low: 89.8,
    close: 91.0,
    volume: 4_000_000,
  });
  await writeCandleFixture(dataRoot, 'US', 'AAA', '_1D.json', base);
  // AAA 60m 보조봉(최근 구간 가격대 89~91 → close 92 가 VWAP/POC 위)
  const aux: Candle[] = [];
  for (let i = 0; i < 120; i++) {
    const price = 89 + (i % 5) * 0.4;
    aux.push({
      time: now - (120 - i) * 3600 * 1000,
      open: price,
      high: price + 0.3,
      low: price - 0.3,
      close: price + 0.1,
      volume: 100_000,
    });
  }
  await writeCandleFixture(dataRoot, 'US', 'AAA', '_60m.json', aux);

  // BBB: 하락 추세 + 60m 없음(E5 UNKNOWN) + 수급 없음
  const bbb = makeBars(180, { start: 100, end: 70, endTime: Date.UTC(2029, 11, 30), wobble: 0.5 });
  await writeCandleFixture(dataRoot, 'US', 'BBB', '_1D.json', bbb);

  // DDD: 히스토리 부족
  const short = makeBars(50, { start: 10, end: 10, endTime: Date.UTC(2029, 11, 30), wobble: 0.05 });
  await writeCandleFixture(dataRoot, 'US', 'DDD', '_1D.json', short);

  // CCC: 파일 없음 (수집 실패)
  const universe = {
    generatedAt: '2029-12-31T00:00:00.000Z',
    lanes: {
      US: {
        source: 'fixture',
        symbols: [
          { symbol: 'AAA', name: '에이에이', medianDailyValue: 50_000_000, historyDays: 200 },
          { symbol: 'BBB', name: '비비비', medianDailyValue: 50_000_000, historyDays: 200 },
          { symbol: 'DDD', name: '디디디', medianDailyValue: 50_000_000, historyDays: 50 },
          { symbol: 'CCC', name: '씨씨씨', medianDailyValue: 50_000_000, historyDays: 200 },
        ],
      },
    },
  };
  const universePath = await writeUniverseFixture(dataRoot, universe);
  return { root, dataRoot, stateDir: path.join(dataRoot, 'bottom-hunter'), universePath, now };
}

test('스캔: 전 종목 모집단 기록(미수집·히스토리 부족 포함), 중복 후보 없음, 카드 스키마', async () => {
  const fx = await buildScanFixture();
  try {
    const options = {
      now: fx.now,
      dataRoot: fx.dataRoot,
      stateDir: fx.stateDir,
      universePath: fx.universePath,
      persist: true,
      concurrency: 4,
    };
    const out = await scanLane('US', options);
    assert.equal(out.summary.data_status, 'OK');
    assert.equal(out.summary.universe_count, 4);
    assert.equal(out.population.length, 4, '유니버스 전 종목이 모집단에 기록되어야 한다');
    assert.equal(out.summary.evaluated_count, 3);
    assert.equal(out.summary.missing_data_count, 1);

    const ccc = out.population.find((r) => r.symbol === 'CCC');
    assert.ok(ccc);
    assert.equal(ccc!.evaluationStatus, 'DATA_MISSING');
    assert.equal(ccc!.state, 'NONE');
    assert.ok(ccc!.reasonCodes.includes('FILE_NOT_FOUND') || ccc!.reasonCodes.includes('NO_CLOSED_BARS') || ccc!.reasonCodes.includes('CANDLE_FILE_MISSING') || ccc!.reason) ;
    assert.equal(ccc!.scoreTotal, null);

    const ddd = out.population.find((r) => r.symbol === 'DDD');
    assert.ok(ddd);
    assert.equal(ddd!.evaluationStatus, 'EVALUATED');
    assert.equal(ddd!.gates!.data, 'F');
    assert.equal(ddd!.state, 'NONE');
    assert.ok(ddd!.reasonCodes.includes('GATE_DATA'));

    const bbb = out.population.find((r) => r.symbol === 'BBB');
    assert.ok(bbb);
    assert.ok(bbb!.unknownGroups.includes('E5'), '60m 보조봉이 없으면 E5 는 UNKNOWN 이어야 한다');
    assert.ok(bbb!.dataQuality.missingFields.includes('aux'));

    // 활성 후보: 심볼당 최대 1개, 중복 없음
    const symbols = out.candidates.map((c) => c.symbol);
    assert.equal(new Set(symbols).size, symbols.length);
    assert.ok(out.candidates.length >= 1, '압축+거래량 반등 픽스처는 활성 후보를 만들어야 한다');
    for (const card of out.candidates) {
      assert.ok(['WATCH', 'EARLY', 'CONFIRM'].includes(card.state));
      assert.equal(card.execution_authority, 'NONE');
      assert.equal(card.market, 'US');
      assert.equal(card.evidence.length, 6);
      assert.equal(card.invalidation_condition_summary.length, 3);
      assert.ok(Array.isArray(card.missing_confirmations));
      assert.ok(Array.isArray(card.risks));
      assert.ok(card.disclaimers.length >= 3);
      assert.ok(card.score.total >= 0 && card.score.total <= 100);
      assert.ok(card.score.rank >= 1);
      assert.equal(card.population_ref, `US:${card.symbol}`);
      assert.ok(card.asof_bar_close_kst);
      assert.ok(card.detected_at_kst.endsWith('+09:00'));
    }
    // 순위 정렬 확인
    for (let i = 1; i < out.candidates.length; i++) {
      assert.ok(out.candidates[i - 1].score.rank_score >= out.candidates[i].score.rank_score);
    }

    // 저장 파일 존재 + 조회
    const latest = await readLaneLatest('US', fx.stateDir);
    assert.ok(latest);
    assert.equal(latest!.population.length, 4);
    const stateRaw = JSON.parse(await readFile(stateFilePath(fx.stateDir), 'utf8'));
    assert.ok(stateRaw.lanes.US);
  } finally {
    await rm(fx.root, { recursive: true, force: true });
  }
});

test('스캔: 동일 데이터 재스캔 시 중복 후보·중복 전이 기록이 생기지 않는다', async () => {
  const fx = await buildScanFixture();
  try {
    const options = {
      now: fx.now,
      dataRoot: fx.dataRoot,
      stateDir: fx.stateDir,
      universePath: fx.universePath,
      persist: true,
      concurrency: 4,
    };
    const first = await scanLane('US', options);
    const transitionsAfterFirst = (await readTransitionsTail(fx.stateDir, 1000)).length;
    const second = await scanLane('US', { ...options, now: fx.now + 1000 });
    const transitionsAfterSecond = (await readTransitionsTail(fx.stateDir, 1000)).length;
    assert.equal(second.candidates.length, first.candidates.length);
    assert.equal(new Set(second.candidates.map((c) => c.symbol)).size, second.candidates.length);
    assert.equal(transitionsAfterSecond, transitionsAfterFirst, '동일 상태 재스캔은 전이를 새로 남기지 않는다');
    // 같은 심볼의 후보 카드는 1개(카드 누적 아님)
    const symbols = second.candidates.map((c) => c.symbol);
    assert.equal(new Set(symbols).size, symbols.length);
  } finally {
    await rm(fx.root, { recursive: true, force: true });
  }
});

test('스캔: 유니버스 없음은 "후보 0개"가 아니라 UNIVERSE_UNAVAILABLE 로 구분한다', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'bh-nouniverse-'));
  try {
    const out = await scanLane('KR', {
      now: Date.UTC(2030, 0, 2),
      dataRoot: root,
      stateDir: path.join(root, 'state'),
      universePath: path.join(root, 'does-not-exist.json'),
      persist: false,
    });
    assert.equal(out.summary.data_status, 'UNIVERSE_UNAVAILABLE');
    assert.equal(out.summary.evaluated_count, 0);
    assert.equal(out.candidates.length, 0);
    assert.ok(out.summary.scan_failures.length > 0);
    assert.equal(out.summary.universe_count, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('scanAllLanes: 레인별 요약과 status.json 기록(미완료 레인 분리)', async () => {
  const fx = await buildScanFixture();
  try {
    const run = await scanAllLanes({
      lanes: ['US'],
      now: fx.now,
      dataRoot: fx.dataRoot,
      stateDir: fx.stateDir,
      universePath: fx.universePath,
      persist: true,
      concurrency: 4,
    });
    assert.equal(run.lanes.US!.universe_count, 4);
    assert.equal(run.executionAuthority, 'NONE');
    const status = await readStatus(fx.stateDir);
    assert.ok(status);
    assert.ok(status!.lanes.US);
    assert.equal(status!.lanes.KR, undefined, '미실행 레인은 완료로 표시되지 않는다');
    const latestFile = await readFile(latestLaneFilePath(fx.stateDir, 'US'), 'utf8');
    assert.ok(latestFile.includes('"execution_authority":"NONE"'));
  } finally {
    await rm(fx.root, { recursive: true, force: true });
  }
});

test('확정 봉: 진행 중 봉의 급등 가격은 스캔 결과에 영향을 주지 않는다', async () => {
  const fx = await buildScanFixture();
  try {
    // AAA 1D 마지막 봉에 형성 중(미래) 봉을 추가: 마감 전이므로 무시되어야 한다
    const file = path.join(fx.dataRoot, 'indicator-research', 'candles-all', 'US', 'AAA_1D.json');
    const parsed = JSON.parse(await readFile(file, 'utf8'));
    parsed.rows.push({
      time: Date.UTC(2029, 11, 31) + DAY, // now(2030-01-02) 이후? now=2030-01-02T00:00Z, 이 봉은 2030-01-01 → 마감 2030-01-02 00:00Z 로 정확히 마감
      open: 92,
      high: 500,
      low: 92,
      close: 499,
      volume: 99_000_000,
    });
    // 명시적으로 forming: now 보다 마감이 미래
    parsed.rows[parsed.rows.length - 1].time = fx.now - 3600 * 1000;
    await writeFile(file, JSON.stringify(parsed), 'utf8');
    const out = await scanLane('US', {
      now: fx.now,
      dataRoot: fx.dataRoot,
      stateDir: fx.stateDir,
      universePath: fx.universePath,
      persist: false,
      concurrency: 4,
    });
    const aaaRow = out.population.find((r) => r.symbol === 'AAA');
    assert.ok(aaaRow);
    assert.ok((aaaRow!.asofBarTime as number) < fx.now - 3600 * 1000);
    const card = out.candidates.find((c) => c.symbol === 'AAA');
    if (card) assert.ok(card.price.close < 200, '형성 중 봉 가격(499)이 반영되면 안 된다');
  } finally {
    await rm(fx.root, { recursive: true, force: true });
  }
});

// ───────────────────────── 7. API 라우트 ─────────────────────────

test('API: /bottom-hunter 상태·후보·모집단·스캔 가드', async () => {
  const fx = await buildScanFixture();
  const prevStateDir = process.env.BOTTOM_HUNTER_STATE_DIR;
  const prevUniverse = process.env.BOTTOM_HUNTER_UNIVERSE_PATH;
  const prevDataRoot = process.env.BOTTOM_HUNTER_DATA_ROOT;
  let server: any = null;
  try {
    await scanAllLanes({
      lanes: ['US'],
      now: fx.now,
      dataRoot: fx.dataRoot,
      stateDir: fx.stateDir,
      universePath: fx.universePath,
      persist: true,
      concurrency: 4,
    });
    process.env.BOTTOM_HUNTER_STATE_DIR = fx.stateDir;
    process.env.BOTTOM_HUNTER_UNIVERSE_PATH = fx.universePath;
    process.env.BOTTOM_HUNTER_DATA_ROOT = fx.dataRoot;

    const app = express();
    app.use(express.json());
    app.use('/api/bottom-hunter', bottomHunterRouter);
    server = await new Promise<any>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = (server.address() as any).port;
    const base = `http://127.0.0.1:${port}/api/bottom-hunter`;

    const statusRes = await fetch(`${base}/status`);
    assert.equal(statusRes.status, 200);
    const status = await statusRes.json() as any;
    assert.equal(status.ok, true);
    assert.equal(status.executionAuthority, 'NONE');
    assert.equal(status.dataStatus, 'PARTIAL');
    assert.ok(status.incompleteLanes.includes('KR'));
    assert.ok(!status.incompleteLanes.includes('US'));

    const candRes = await fetch(`${base}/candidates?lane=US`);
    const cand = await candRes.json() as any;
    assert.equal(cand.ok, true);
    assert.equal(cand.lanes.US.status, 'OK');
    assert.ok(Array.isArray(cand.lanes.US.candidates));
    const krNoScan = await (await fetch(`${base}/candidates?lane=KR`)).json() as any;
    assert.equal(krNoScan.lanes.KR.status, 'NO_SCAN_YET');

    const popRes = await fetch(`${base}/population?lane=US&limit=2`);
    const pop = await popRes.json() as any;
    assert.equal(pop.ok, true);
    assert.equal(pop.populationTotal, 4);
    assert.equal(pop.rows.length, 2);
    assert.equal(pop.evaluationStatusCounts.DATA_MISSING, 1);

    const histRes = await fetch(`${base}/history?lane=US`);
    const hist = await histRes.json() as any;
    assert.equal(hist.ok, true);
    assert.ok(Array.isArray(hist.transitions));

    const badLane = await fetch(`${base}/candidates?lane=INVALID`);
    assert.equal(badLane.status, 400);
    const badState = await fetch(`${base}/candidates?lane=US&state=FOO`);
    assert.equal(badState.status, 400);
    const badScan = await fetch(`${base}/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lane: 'NOPE' }),
    });
    assert.equal(badScan.status, 400);
    const badBody = await badScan.json() as any;
    assert.equal(badBody.ok, false);
    assert.equal(badBody.error, 'INVALID_LANE');

    const cfgRes = await fetch(`${base}/config`);
    const cfg = await cfgRes.json() as any;
    assert.equal(cfg.executionAuthority, 'NONE');
    assert.equal(cfg.lanes.length, 4);
  } finally {
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevStateDir === undefined) delete process.env.BOTTOM_HUNTER_STATE_DIR;
    else process.env.BOTTOM_HUNTER_STATE_DIR = prevStateDir;
    if (prevUniverse === undefined) delete process.env.BOTTOM_HUNTER_UNIVERSE_PATH;
    else process.env.BOTTOM_HUNTER_UNIVERSE_PATH = prevUniverse;
    if (prevDataRoot === undefined) delete process.env.BOTTOM_HUNTER_DATA_ROOT;
    else process.env.BOTTOM_HUNTER_DATA_ROOT = prevDataRoot;
    await rm(fx.root, { recursive: true, force: true });
  }
});

// ───────────────────────── 8. 어댑터 파일 계약 ─────────────────────────

test('readCandleFile: 깨진 JSON·유효하지 않은 행은 0 으로 대체하지 않고 오류/카운트로 보고', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'bh-adapter-'));
  try {
    const bad = path.join(root, 'bad.json');
    await writeFile(bad, '{not json', 'utf8');
    const badRes = await readCandleFile(bad);
    assert.equal(badRes.ok, false);
    if (!badRes.ok) assert.equal(badRes.error, 'PARSE_ERROR');

    const missing = await readCandleFile(path.join(root, 'none.json'));
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.error, 'FILE_NOT_FOUND');

    const mixed = path.join(root, 'mixed.json');
    await writeFile(mixed, JSON.stringify({
      rows: [
        { time: 1000, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 },
        { time: 2000, open: -1, high: 2, low: 0.5, close: 1.5, volume: 10 },
        { time: 'nan', open: 1, high: 2, low: 0.5, close: 1.5, volume: 10 },
        { time: 1000, open: 1, high: 2, low: 0.5, close: 1.5, volume: 20 },
      ],
    }), 'utf8');
    const mixRes = await readCandleFile(mixed);
    assert.equal(mixRes.ok, true);
    if (mixRes.ok) {
      assert.equal(mixRes.invalidRows, 2);
      assert.equal(mixRes.candles.length, 1);
      assert.equal(mixRes.candles[0].volume, 20, '중복 타임스탬프는 마지막 값으로 대체');
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('신선도: 마지막 확정 봉 마감 이후 경과 초와 stale 판정', () => {
  const lastBar = Date.UTC(2029, 11, 30);
  const asof = lastBar + DAY + 3600 * 1000;
  assert.equal(barFreshnessSec(lastBar, DAY, asof), 3600);
  const us = LANE_CONFIGS.US;
  const stale = barFreshnessSec(lastBar, DAY, asof) > us.maxBarAgeSec;
  assert.equal(stale, false);
  const old = barFreshnessSec(lastBar, DAY, lastBar + DAY + (us.maxBarAgeSec + 1) * 1000);
  assert.ok(old > us.maxBarAgeSec);
});
