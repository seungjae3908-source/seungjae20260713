/**
 * 2단계 통합 테스트 2차 — 데이터 최신성(STALE) + 동일 구간 중복 실행 차단 회귀 테스트.
 *
 * 실제 결함(1차에서 관측):
 *  - shadow-crypto-1h 가 같은 lastBar(09:00Z)·같은 signature 로 5회 반복 실행됐다.
 *  - spot/kr/us 는 "지연"으로 보였지만 실제 원인은 horizon 절단(정상) + 정규화 데이터 미갱신이었다.
 * 두 문제를 각각 순수 함수 단위로 고정한다(운영 상태·이력은 건드리지 않는다).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  computeFreshness,
  evaluateBarGuard,
  evaluateSignatureGuard,
  lastStartedBar,
} from "../scripts/lib/auto-dev/data-freshness.js";
import { evaluateTradingGate, loadShadowPerformance } from "../scripts/lib/auto-dev/trading-gate.js";
import { applyLongOnlyMask } from "/opt/stock-app/ops/shadow-multi/engine.mjs";

const H = 60 * 60 * 1000;
const D = 24 * H;
const NOW = Date.parse("2026-11-30T11:07:00.000Z");

test("1) 동일 lastBar + 동일 signature → 중복 실행 차단(fallback 소진 시 skip)", () => {
  const barMs = H;
  const currentBarKey = lastStartedBar(NOW, barMs);
  const signature = '[]#bandAtrMult=0.8';
  const history = [{ at: new Date(NOW - 4 * 60 * 1000).toISOString(), status: "COMPLETED", signature, chosen: { lever: "bandAtrMult", value: 0.8 } }];

  // 같은 봉 + 같은 signature → 같은 signature 재실행 금지
  const guarded = evaluateSignatureGuard({ history, signature, currentBarKey, barMs, fallbackQueue: [] });
  assert.equal(guarded.action, "skip");
  assert.equal(guarded.reason, "NO_NEW_BAR");
  assert.equal(guarded.detail, "duplicate_signature_same_bar_and_fallbacks_exhausted");

  // fallback 후보가 남아 있으면 실행 대신 fallback 으로 교체
  const withFallback = evaluateSignatureGuard({
    history, signature, currentBarKey, barMs,
    fallbackQueue: [{ lever: "bandAtrMult", value: 0.8 }, { lever: "minBandBps", value: 12 }],
  });
  assert.equal(withFallback.action, "fallback");
  assert.deepEqual(withFallback.next, { lever: "minBandBps", value: 12 });
});

test("2) 동일 lastBar + fallback 소진 → NO_NEW_BAR (재실행 금지)", () => {
  const barMs = H;
  const nowMs = NOW;
  // 마지막 실행이 같은 1h 봉에서 일어났다 → 새 봉 없음
  const history = [{ at: new Date(nowMs - 2 * 60 * 1000).toISOString(), status: "COMPLETED", signature: "s1", chosen: { lever: "l2", value: 0.01 } }];
  const guard = evaluateBarGuard({ nowMs, barMs, history, windowState: null, force: false });
  assert.equal(guard.action, "skip");
  assert.equal(guard.reason, "NO_NEW_BAR");
  assert.match(guard.detail, /last_run_bar=.*current_bar=/);
  // 창 상한(같은 구간 1회)도 같은 결론
  const windowGuard = evaluateBarGuard({ nowMs, barMs, history: [], windowState: { key: String(lastStartedBar(nowMs, barMs)), runs: 1 } });
  assert.equal(windowGuard.action, "skip");
  assert.equal(windowGuard.detail.startsWith("window_run_cap=1"), true);
});

test("3) 새로운 lastBar → 정상 실행(같은 signature 여도 새 봉이면 새 실험)", () => {
  const barMs = H;
  const nowMs = NOW;
  const history = [{ at: new Date(nowMs - 70 * 60 * 1000).toISOString(), status: "COMPLETED", signature: "s1", chosen: { lever: "l2", value: 0.01 } }];
  const guard = evaluateBarGuard({ nowMs, barMs, history });
  assert.equal(guard.action, "run");
  assert.equal(guard.reason, "new_bar");

  const signatureGuard = evaluateSignatureGuard({
    history, signature: "s1", barMs, currentBarKey: guard.currentBarKey, fallbackQueue: [],
  });
  assert.equal(signatureGuard.action, "run");
  assert.equal(signatureGuard.reason, "unique_signature_for_bar");
});

test("4) 오래된 데이터 → STALE (수집/정규화 지연, 절단과 구분)", () => {
  // kr-stock-1d 실측: 정규화 데이터 마지막 봉 2026-11-27, 오늘 2026-11-30(월) → 1거래일 누락
  const kr = computeFreshness({
    observedAt: NOW,
    barMs: D,
    rawLastBar: Date.parse("2026-11-27T00:00:00.000Z"),
    evaluationLastBar: Date.parse("2026-11-20T00:00:00.000Z"),
    horizonBars: 5,
    tradingDays: true,
  });
  assert.equal(kr.status, "STALE");
  assert.equal(kr.cause, "source_or_normalization_lag");
  assert.equal(kr.lagBars, 1);

  // us-stock-1d 공용 사본(11-25)처럼 뒤처진 트리를 읽은 경우 → 2거래일 STALE
  const usStale = computeFreshness({
    observedAt: NOW,
    barMs: D,
    rawLastBar: Date.parse("2026-11-25T14:30:00.000Z"),
    evaluationLastBar: Date.parse("2026-11-18T14:30:00.000Z"),
    horizonBars: 5,
    tradingDays: true,
    barAtMs: 14.5 * H,
    sessionMs: 4 * H,
  });
  assert.equal(usStale.status, "STALE");
  assert.ok(usStale.lagBars >= 1);
});

test("5) 최신 데이터 → 정상 평가 (horizon 절단은 지연이 아니다)", () => {
  // spot-upbit-4h 실측: 실행 06:39Z, 마지막 봉 04:00Z, 평가 마지막 봉 = 04:00 - 6봉 = 11-29T04:00Z
  const spot = computeFreshness({
    observedAt: Date.parse("2026-11-30T06:39:54.389Z"),
    barMs: 4 * H,
    rawLastBar: Date.parse("2026-11-30T04:00:00.000Z"),
    evaluationLastBar: Date.parse("2026-11-29T04:00:00.000Z"),
    horizonBars: 6,
  });
  assert.equal(spot.status, "FRESH");
  assert.equal(spot.lagBars, 0);
  assert.equal(spot.cause, "none");

  // us-stock-1d 최신 정규화(suite 트리): 마지막 완료 봉 11-27(금) 14:30Z → 지연 0
  const us = computeFreshness({
    observedAt: NOW,
    barMs: D,
    rawLastBar: Date.parse("2026-11-27T14:30:00.000Z"),
    evaluationLastBar: Date.parse("2026-11-20T14:30:00.000Z"),
    horizonBars: 5,
    tradingDays: true,
    barAtMs: 14.5 * H,          // 미국장 봉은 14:30Z 에 찍힌다
    sessionMs: 4 * H,
  });
  assert.equal(us.status, "FRESH");
  assert.equal(us.lagBars, 0);
});

test("6) 산출물 없는 시장 → MISSING 유지 (임의 생성 없음)", () => {
  const emptyDir = mkdtempSync(join(tmpdir(), "shadow-missing-"));
  const perf = loadShadowPerformance({ marketKey: "kr-stock-1d", source: { dir: emptyDir, longOnly: true, timeframe: "1d" } });
  assert.equal(perf.available, false);
  assert.equal(perf.reason, "shadow_artifacts_missing");

  const trading = evaluateTradingGate({
    marketKey: "us-stock-1d",
    costTable: { markets: { "us-stock-1d": { status: "OK", roundTripBps: 6, assumedHorizonMoveBps: 350, components: {}, missing: [] } } },
    costProvenance: { verified: true },
    performance: perf,
  });
  assert.equal(trading.verdict, "blocked");
  assert.ok(trading.blockers.some((reason) => reason.startsWith("shadow_performance_missing")));
  assert.equal(trading.checks.dataFreshness, null);
});

test("7) LONG-only 시장에서는 SHORT 거래를 만들지 않는다", () => {
  // preds: 0=bearish(SHORT), 1=neutral, 2=bullish
  const preds = [0, 0, 2, 1, 0];
  assert.deepEqual(applyLongOnlyMask(preds, true), [1, 1, 2, 1, 1]);
  assert.deepEqual(applyLongOnlyMask(preds, false), preds);

  // 마스킹된 예측에서 거래를 만들면 short 는 0건이어야 한다(방향 정책 고정)
  const sides = applyLongOnlyMask(preds, true).filter((p) => p !== 1).map((p) => (p === 2 ? "long" : "short"));
  assert.deepEqual([...new Set(sides)], ["long"]);
  assert.equal(sides.filter((side) => side === "short").length, 0);
});

test("8) 게이트는 오래된 평가 데이터로 판정하지 않는다 (STALE → blocked)", () => {
  const freshness = computeFreshness({
    observedAt: NOW,
    barMs: D,
    rawLastBar: Date.parse("2026-11-25T14:30:00.000Z"),
    evaluationLastBar: Date.parse("2026-11-18T14:30:00.000Z"),
    horizonBars: 5,
    tradingDays: true,
  });
  const performance = {
    available: true,
    marketKey: "us-stock-1d",
    longOnly: true,
    engineCostBps: 6,
    folds: [{ fold: 1, evBps: 47, mddBps: -1000 }],
    pooled: { trades: 1260, meanEvBps: 38.8, meanHitRate: 0.564, positiveEvFolds: 4 },
    direction: { status: "long_only", long: null, short: null },
    freshness: { ...freshness, atRun: freshness, now: freshness },
  };
  const trading = evaluateTradingGate({
    marketKey: "us-stock-1d",
    costTable: { markets: { "us-stock-1d": { status: "OK", roundTripBps: 6, assumedHorizonMoveBps: 350, components: {}, missing: [] } } },
    costProvenance: { verified: true },
    performance,
  });
  assert.equal(trading.verdict, "blocked");
  assert.ok(trading.blockers.some((reason) => reason.startsWith("stale_evaluation_data")), JSON.stringify(trading.blockers));
  assert.equal(trading.checks.dataFreshness.status, "STALE");
});
