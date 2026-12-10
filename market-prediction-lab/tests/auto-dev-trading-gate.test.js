/**
 * stage-5 trading gate / promotion state machine — 회귀 테스트.
 *
 * 실측 데이터가 부족한 부분(방향 분해, Paper Forward)은 "통과시키지 않는" 방향으로
 * 검증한다. 모든 fixture 는 메모리 객체이며, 디스크 상태를 건드리지 않는다.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  COST_TABLE_PATH,
  DEFAULT_GATE_POLICY,
  computeDirectionStats,
  decidePromotionState,
  evaluateTradingGate,
  loadCostTable,
  loadShadowPerformance,
  requiredTrades,
  verifyCostProvenance,
} from "../scripts/lib/auto-dev/trading-gate.js";

const MARKET = "us-stock-1d";

function costTable(overrides = {}, marketOverrides = {}) {
  const entry = {
    id: MARKET,
    roundTripBps: 20,
    assumedHorizonMoveBps: 180,
    longOnly: true,
    components: { feeBpsPerSide: 5, slippageBpsPerSide: 5, fundingBpsPerRoundTrip: null },
    status: "OK",
    missing: [],
    ...marketOverrides,
  };
  return { ok: true, path: COST_TABLE_PATH, sha256: "hash-current", markets: { [MARKET]: entry }, missing: [], ...overrides };
}

const PROVENANCE = { approved: true, reason: null, matches: [{ sha256: "hash-current", approvedAt: "2026-11-30T00:00:00Z", approvedBy: "operator" }] };

function folds(evs = [8, 6, 4, 3, 2], mdd = -400) {
  return evs.map((ev, index) => ({ fold: index + 1, evBps: ev, hitRate: 0.6, trades: 200, mddBps: mdd, netPnlBps: ev * 2 }));
}

function performance(overrides = {}) {
  const f = overrides.folds ?? folds();
  // pooled 는 override 를 병합해야 한다. 통째로 덮어쓰면 trades/hitRate 가 사라져
  // 게이트가 "데이터 없음"으로 오판한다(테스트 픽스처 자체의 함정).
  const pooled = {
    folds: f.length,
    trades: 1000,
    meanEvBps: 8,
    worstMddBps: -400,
    meanHitRate: 0.6,
    positiveEvFolds: f.filter((row) => row.evBps > 0).length,
    totalPnlBps: 500,
    ...(overrides.pooled ?? {}),
  };
  const direction = overrides.direction ?? { status: "long_only", reason: "market_policy_long_only", long: null, short: null };
  return {
    available: true,
    marketKey: MARKET,
    source: "experiments.jsonl@2026-11-29T12:00:00Z",
    engineCostBps: 20,
    longOnly: true,
    ...overrides,
    folds: f,
    pooled,
    direction,
  };
}

const gate = (opts = {}) => evaluateTradingGate({
  marketKey: MARKET,
  costTable: opts.costTable ?? costTable(),
  costProvenance: opts.costProvenance ?? PROVENANCE,
  performance: opts.performance ?? performance(),
  policy: opts.policy ?? DEFAULT_GATE_POLICY,
});

/* ------------------------------ 1-2. 순 EV ------------------------------ */

test("순 EV 양수: 거래 게이트 통과", () => {
  const result = gate();
  assert.equal(result.verdict, "pass", JSON.stringify(result.blockers.concat(result.failReasons)));
  assert.equal(result.summary.trades, 1000);
  assert.equal(result.summary.meanEvBps, 8);
});

test("순 EV 음수: fail (ABORT 아님 — 유효한 검증 결과의 악화)", () => {
  const result = gate({ performance: performance({ pooled: { meanEvBps: -12, meanHitRate: 0.52 } }) });
  assert.equal(result.verdict, "fail");
  assert.ok(result.failReasons.some((r) => r.startsWith("net_ev_not_positive")));
  assert.equal(result.blockers.length, 0);
});

/* --------------------------- 3. 비용 이중차감 방지 --------------------------- */

test("비용 가정 불일치: 엔진 costBps != costs.json → ABORT(중복차감 방지)", () => {
  const result = gate({ performance: performance({ engineCostBps: 6 }) });
  assert.equal(result.verdict, "blocked");
  assert.ok(result.blockers.some((b) => b.startsWith("cost_assumption_mismatch")));
});

test("비용 반영 전후 차이: 동일 EV라도 비용이 커지면 요구 표본이 늘어난다", () => {
  const cheap = requiredTrades({ hitRate: 0.6, roundTripBps: 6, assumedMoveBps: 180 });
  const expensive = requiredTrades({ hitRate: 0.6, roundTripBps: 20, assumedMoveBps: 180 });
  assert.ok(cheap.required < expensive.required, `${cheap.required} < ${expensive.required}`);
  // 비용이 손익분기점을 넘으면 표본을 아무리 늘려도 증명 불가
  const impossible = requiredTrades({ hitRate: 0.5, roundTripBps: 20, assumedMoveBps: 180 });
  assert.equal(impossible.required, null);
  assert.equal(impossible.basis, "observed_hit_rate_not_above_breakeven");
});

/* ----------------------------- 4-5. fold 품질 ---------------------------- */

test("Fold별 순 EV 불일치: 정책상 요구하면 fail, 아니면 경고만", () => {
  const mixed = performance({ folds: folds([20, -5, 8, -3, 6]) });
  const lenient = gate({ performance: mixed });
  assert.equal(lenient.verdict, "pass");
  assert.ok(lenient.checks.folds.positive < lenient.checks.folds.count);

  const strict = gate({
    performance: mixed,
    policy: { ...DEFAULT_GATE_POLICY, tradingGate: { ...DEFAULT_GATE_POLICY.tradingGate, requireAllFoldsPositive: true } },
  });
  assert.equal(strict.verdict, "fail");
  assert.ok(strict.failReasons.includes("fold_ev_not_all_positive"));
});

test("성과 집중: 한 fold 가 대부분을 차지하면 정책 임계값에서 fail", () => {
  const concentrated = performance({ folds: folds([95, 1, 1, 1, 1]) });
  assert.ok(gate({ performance: concentrated }).checks.folds.maxFoldShare > 0.9);
  const strict = gate({
    performance: concentrated,
    policy: { ...DEFAULT_GATE_POLICY, tradingGate: { ...DEFAULT_GATE_POLICY.tradingGate, maxFoldConcentration: 0.6 } },
  });
  assert.equal(strict.verdict, "fail");
  assert.ok(strict.failReasons.some((r) => r.startsWith("fold_concentration_exceeded")));
});

/* ---------------------------- 6-7. 방향 독립 평가 --------------------------- */

function futuresPerf(direction) {
  return performance({
    longOnly: false,
    direction,
    pooled: { meanEvBps: 9, meanHitRate: 0.6, trades: 1200, folds: 5, worstMddBps: -500, positiveEvFolds: 5 },
    folds: folds([10, 9, 8, 9, 9]),
  });
}

// 비용 20bps / 가정 이동 180bps → 손익분기 승률 0.5556.
// 승률 0.59 는 95% 신뢰로 증명하려면 약 785거래가 필요하므로(requiredTrades 유도)
// 양방향 "통과" 픽스처는 900거래로 둔다. 600거래로 두면 게이트가 정직하게 blocked 를 낸다.
const DIR_OK = { status: "available", reason: null, long: { trades: 900, netEvBps: 12, hitRate: 0.61, mddBps: -200, maxConsecutiveLosses: 3 }, short: { trades: 900, netEvBps: 9, hitRate: 0.59, mddBps: -300, maxConsecutiveLosses: 4 } };
const DIR_SHORT_BAD = { status: "available", reason: null, long: { trades: 600, netEvBps: 12, hitRate: 0.61, mddBps: -200, maxConsecutiveLosses: 3 }, short: { trades: 600, netEvBps: -4, hitRate: 0.51, mddBps: -900, maxConsecutiveLosses: 9 } };
const DIR_LONG_BAD = { status: "available", reason: null, long: { trades: 600, netEvBps: -2, hitRate: 0.53, mddBps: -800, maxConsecutiveLosses: 8 }, short: { trades: 600, netEvBps: 11, hitRate: 0.60, mddBps: -250, maxConsecutiveLosses: 3 } };

test("LONG 통과 / SHORT 실패 → 전체 fail (한 방향이 다른 방향을 대신하지 못함)", () => {
  const result = gate({ performance: futuresPerf(DIR_SHORT_BAD) });
  assert.equal(result.verdict, "fail");
  assert.ok(result.failReasons.some((r) => r.startsWith("direction_SHORT_net_ev_not_positive")));
  assert.equal(result.failReasons.some((r) => r.startsWith("direction_LONG_net_ev")), false);
});

test("SHORT 통과 / LONG 실패 → 전체 fail", () => {
  const result = gate({ performance: futuresPerf(DIR_LONG_BAD) });
  assert.equal(result.verdict, "fail");
  assert.ok(result.failReasons.some((r) => r.startsWith("direction_LONG_net_ev_not_positive")));
});

test("양방향 통과 → pass, 방향별 지표가 각각 기록됨", () => {
  const result = gate({ performance: futuresPerf(DIR_OK) });
  assert.equal(result.verdict, "pass", JSON.stringify(result.blockers.concat(result.failReasons)));
  assert.equal(result.checks.direction.long.netEvBps, 12);
  assert.equal(result.checks.direction.short.netEvBps, 9);
});

test("선물인데 거래 단위 기록이 없어 방향 분해 불가 → ABORT", () => {
  const result = gate({ performance: futuresPerf({ status: "unavailable", reason: "per_trade_records_absent", long: null, short: null }) });
  assert.equal(result.verdict, "blocked");
  assert.ok(result.blockers.some((b) => b.startsWith("direction_breakdown_unavailable")));
});

test("computeDirectionStats: 방향별 거래수/EV/MDD/연속손실 분리 계산", () => {
  const stats = computeDirectionStats([
    { side: "long", netBps: 10 }, { side: "long", netBps: -5 }, { side: "long", netBps: 8 },
    { side: "short", netBps: -3 }, { side: "short", netBps: -4 }, { side: "short", netBps: 6 },
  ]);
  assert.equal(stats.status, "available");
  assert.equal(stats.long.trades, 3);
  assert.equal(stats.long.maxConsecutiveLosses, 1);
  assert.equal(stats.short.maxConsecutiveLosses, 2);
  assert.ok(stats.short.mddBps < 0);
});

/* ------------------------------- 8. MDD -------------------------------- */

test("MDD 기준 초과: 정책 임계값이 있을 때만 fail", () => {
  const deep = performance({ pooled: { worstMddBps: -9000 } });
  assert.equal(gate({ performance: deep }).verdict, "pass", "정책 미설정 시에는 기록만");
  const strict = gate({
    performance: deep,
    policy: { ...DEFAULT_GATE_POLICY, tradingGate: { ...DEFAULT_GATE_POLICY.tradingGate, mddLimitBps: -8500 } },
  });
  assert.equal(strict.verdict, "fail");
  assert.ok(strict.failReasons.some((r) => r.startsWith("mdd_limit_breached")));
});

/* --------------------------- 9. Paper Forward -------------------------- */

const ML_PASS = { pass: true, aborted: false, reasons: [] };
const PAPER_NONE = { status: "MISSING", verified: false, artifacts: [], ledger: { entries: 0, withNet: 0 }, blockers: ["paper_forward_evidence_not_ready", "paper_ledger_has_no_net_pnl"] };
const PAPER_UNVERIFIED = { status: "PRESENT_UNVERIFIED", verified: false, artifacts: [{ path: "docs/paper-forward/x.json", ready: false }], ledger: { entries: 3, withNet: 3 }, blockers: ["paper_forward_evidence_not_ready"] };
const PAPER_VERIFIED = { status: "VERIFIED", verified: true, artifacts: [{ path: "docs/paper-forward/x.json", ready: true }], ledger: { entries: 12, withNet: 12 }, blockers: [] };

test("Paper Forward 산출물 없음 → PAPER_PENDING", () => {
  const decision = decidePromotionState({ ml: ML_PASS, trading: gate(), paper: PAPER_NONE, policy: DEFAULT_GATE_POLICY });
  assert.equal(decision.state, "PAPER_PENDING");
});

test("Paper Forward 존재하나 미검증 → PAPER_CANDIDATE", () => {
  const decision = decidePromotionState({ ml: ML_PASS, trading: gate(), paper: PAPER_UNVERIFIED, policy: DEFAULT_GATE_POLICY });
  assert.equal(decision.state, "PAPER_CANDIDATE");
});

test("Paper Forward 검증 통과 → PROMOTED", () => {
  const decision = decidePromotionState({ ml: ML_PASS, trading: gate(), paper: PAPER_VERIFIED, policy: DEFAULT_GATE_POLICY });
  assert.equal(decision.state, "PROMOTED");
});

test("ML만 통과하고 거래 성과가 실패하면 PROMOTED 불가", () => {
  const badTrading = gate({ performance: performance({ pooled: { meanEvBps: -3 } }) });
  const decision = decidePromotionState({ ml: ML_PASS, trading: badTrading, paper: PAPER_VERIFIED, policy: DEFAULT_GATE_POLICY });
  assert.equal(decision.state, "ROLLBACK");
});

/* ---------------------------- 10. 비용 누락 ---------------------------- */

test("비용 데이터 누락 → MISSING → ABORT (낙관적 기본값 대체 금지)", () => {
  const missing = costTable({}, { roundTripBps: null, status: "MISSING", missing: ["roundTripBps"] });
  const result = gate({ costTable: missing });
  assert.equal(result.verdict, "blocked");
  assert.ok(result.blockers.some((b) => b.startsWith("cost_missing:roundTripBps")));
  const decision = decidePromotionState({ ml: ML_PASS, trading: result, paper: PAPER_VERIFIED, policy: DEFAULT_GATE_POLICY });
  assert.equal(decision.state, "ABORT");
});

test("비용 테이블 미승인(해시 불일치) → ABORT", () => {
  const provenance = { approved: true, reason: null, matches: [{ sha256: "hash-old" }] };
  const check = verifyCostProvenance({ costTable: costTable(), provenance });
  assert.equal(check.ok, false);
  assert.equal(check.reason, "cost_table_hash_not_approved");
  const result = gate({ costProvenance: provenance });
  assert.ok(result.blockers.some((b) => b.startsWith("cost_table_unapproved")));
});

/* --------------------- 11-13. Temporal/ML/API 오류 --------------------- */

test("Temporal 검증 실패 → ABORT (성능 악화가 아니라 검증 오류)", () => {
  const decision = decidePromotionState({
    ml: { pass: false, aborted: true, reasons: ["temporal_test_failed", "temporal"] },
    trading: gate(),
    paper: PAPER_VERIFIED,
    policy: DEFAULT_GATE_POLICY,
  });
  assert.equal(decision.state, "ABORT");
  assert.deepEqual(decision.reasons, ["temporal_test_failed", "temporal"]);
});

test("ML 지표 통과 + 거래 성과 실패 → ROLLBACK", () => {
  const decision = decidePromotionState({ ml: ML_PASS, trading: gate({ performance: performance({ pooled: { meanEvBps: -1 } }) }), paper: PAPER_VERIFIED, policy: DEFAULT_GATE_POLICY });
  assert.equal(decision.state, "ROLLBACK");
});

test("거래 성과 통과 + ML 품질 실패 → ROLLBACK", () => {
  const decision = decidePromotionState({ ml: { pass: false, aborted: false, reasons: ["logLoss_and_ece_not_improved"] }, trading: gate(), paper: PAPER_VERIFIED, policy: DEFAULT_GATE_POLICY });
  assert.equal(decision.state, "ROLLBACK");
  assert.ok(decision.reasons.includes("logLoss_and_ece_not_improved"));
});

test("API/데이터 오류(성과 산출물 없음) → ABORT", () => {
  const result = gate({ performance: { available: false, reason: "shadow_artifacts_missing" } });
  assert.equal(result.verdict, "blocked");
  assert.ok(result.blockers.some((b) => b.startsWith("shadow_performance_missing")));
  const decision = decidePromotionState({ ml: ML_PASS, trading: result, paper: PAPER_VERIFIED, policy: DEFAULT_GATE_POLICY });
  assert.equal(decision.state, "ABORT");
});

test("정책에서 Paper Forward 불필요로 지정하면 PASS", () => {
  const decision = decidePromotionState({ ml: ML_PASS, trading: gate(), paper: PAPER_NONE, policy: { ...DEFAULT_GATE_POLICY, paperForward: { required: false } } });
  assert.equal(decision.state, "PASS");
});

/* --------------------------- 임계값 근거 검증 --------------------------- */

test("최소 거래 수는 데이터에서 유도되며 임의 상수가 아니다", () => {
  const a = requiredTrades({ hitRate: 0.58, roundTripBps: 20, assumedMoveBps: 180 });
  const b = requiredTrades({ hitRate: 0.62, roundTripBps: 20, assumedMoveBps: 180 });
  assert.equal(a.basis, "two_sided_95_interval_vs_breakeven");
  assert.ok(a.required > b.required, "엣지가 클수록 더 적은 표본으로 증명 가능");
  assert.equal(DEFAULT_GATE_POLICY.tradingGate.mddLimitBps, null, "근거 없이 MDD 상한을 하드코딩하지 않는다");
  assert.equal(DEFAULT_GATE_POLICY.tradingGate.maxConsecutiveLosses, null);
});

test("거래 수 부족 → ABORT(데이터 부족), 통과로 처리하지 않음", () => {
  const thin = performance({ pooled: { trades: 40, meanEvBps: 9, meanHitRate: 0.6 } });
  const result = gate({ performance: thin });
  assert.equal(result.verdict, "blocked");
  assert.ok(result.blockers.some((b) => b.startsWith("insufficient_trades")));
});

/* ------------------- 실제 costs.json 스키마 회귀 (오탐 방지) ------------------- */

const LAB_ROOT = new URL("..", import.meta.url).pathname;

test("실제 costs.json: 4개 시장 모두 OK — 시장별 구성 항목 이름 차이로 MISSING 오탐이 없다", () => {
  const table = loadCostTable(LAB_ROOT);
  assert.deepEqual(Object.keys(table.markets).sort(), ["crypto-futures-1h", "kr-stock-1d", "spot-upbit-4h", "us-stock-1d"]);
  for (const [id, market] of Object.entries(table.markets)) {
    assert.equal(market.status, "OK", `${id}: ${market.missing.join(",")}`);
    assert.equal(market.missing.length, 0, id);
    assert.ok(market.roundTripBps > 0, id);
    assert.ok(market.assumedHorizonMoveBps > 0, id);
  }
  // us commission 0bp 는 "결측"이 아니라 측정된 0 이다.
  assert.equal(table.markets["us-stock-1d"].components.commissionBpsPerSide, 0);
  assert.equal(table.markets["us-stock-1d"].components.feeBpsPerSide, 0);
  // 선물만 펀딩이 필수.
  assert.equal(table.markets["crypto-futures-1h"].components.fundingBpsPerRoundTrip, 1);
  assert.equal(table.markets["spot-upbit-4h"].components.fundingBpsPerRoundTrip, null);
  // 매도 전용 세금은 kr 에만 있다.
  assert.equal(table.markets["kr-stock-1d"].components.sellTaxBpsSell, 20);
});

test("실제 costs.json: 구성 항목 합산과 선언 roundTripBps 차이는 경고로만 남고 승격을 막지 않는다", () => {
  const table = loadCostTable(LAB_ROOT);
  const crypto = table.markets["crypto-futures-1h"];
  assert.deepEqual(crypto.warnings, ["component_sum_mismatch:sum=13,declared=12"]);
  assert.equal(crypto.status, "OK");
  // 경고는 게이트 verdict 를 바꾸지 않는다.
  const result = evaluateTradingGate({
    marketKey: "crypto-futures-1h",
    costTable: table,
    costProvenance: { approved: true, reason: null, matches: [{ sha256: table.sha256 }] },
    performance: performance({ marketKey: "crypto-futures-1h", engineCostBps: 12, longOnly: true }),
    policy: DEFAULT_GATE_POLICY,
  });
  assert.ok(result.warnings.some((w) => w.startsWith("component_sum_mismatch")), JSON.stringify(result.warnings));
  assert.equal(result.blockers.some((b) => b.startsWith("cost_missing")), false);
});

/* ------------- 방향 분해: 선택적 산출물이 생기면 코드 수정 없이 연결 ------------- */

function shadowDir(files) {
  const dir = mkdtempSync(join(tmpdir(), "shadow-perf-"));
  const folds = [{ fold: 1, ev: 9, hit: 0.6, trades: 400, mdd: -300 }, { fold: 2, ev: 7, hit: 0.58, trades: 400, mdd: -320 }];
  writeFileSync(join(dir, "experiments.jsonl"), `${JSON.stringify({ at: "2026-11-29T00:00:00Z", result: { config: { costBps: 12 }, folds, pooled: { trades: 800, meanEvBps: 8, meanHitRate: 0.59, worstMddBps: -320, positiveEvFolds: 2 } } })}\n`);
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  return dir;
}

test("trades.jsonl 이 있으면 방향 분해가 자동으로 available", () => {
  const rows = [
    { side: "long", netBps: 20 }, { side: "long", netBps: 10 },
    { side: "short", netBps: -6 }, { side: "short", netBps: -4 },
  ].map((row) => JSON.stringify(row)).join("\n");
  const dir = shadowDir({ "trades.jsonl": `${rows}\n` });
  const perf = loadShadowPerformance({ marketKey: "crypto-futures-1h", source: { dir, longOnly: false, kind: "crypto" } });
  assert.equal(perf.available, true);
  assert.equal(perf.direction.status, "available");
  assert.equal(perf.direction.source, "trades.jsonl");
  assert.equal(perf.direction.long.netEvBps, 15);
  assert.equal(perf.direction.short.netEvBps, -5);
  assert.equal(perf.direction.short.maxConsecutiveLosses, 2);
  assert.equal(perf.engineCostBps, 12);
});

test("direction-stats.json 이 있으면 그 값을 우선 사용하고, 없으면 unavailable(정직하게 차단)", () => {
  const precomputed = { long: { trades: 500, netEvBps: 11, hitRate: 0.6, mddBps: -200, maxConsecutiveLosses: 3 }, short: { trades: 500, netEvBps: 8, hitRate: 0.58, mddBps: -260, maxConsecutiveLosses: 4 } };
  const withStats = loadShadowPerformance({ marketKey: "crypto-futures-1h", source: { dir: shadowDir({ "direction-stats.json": JSON.stringify(precomputed) }), longOnly: false, kind: "crypto" } });
  assert.equal(withStats.direction.source, "direction-stats.json");
  assert.equal(withStats.direction.long.netEvBps, 11);

  const without = loadShadowPerformance({ marketKey: "crypto-futures-1h", source: { dir: shadowDir({}), longOnly: false, kind: "crypto" } });
  assert.equal(without.direction.status, "unavailable");
  assert.equal(without.direction.reason, "per_trade_records_absent");
});
