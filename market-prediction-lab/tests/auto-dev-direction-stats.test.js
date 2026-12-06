/**
 * 방향(LONG/SHORT) 통계 연결 회귀 테스트.
 *
 * 증명 대상
 *  - shadow 엔진 2종이 공유하는 집계기(shadow-shared/direction-stats.mjs)의 계산
 *  - 실험 레코드(experiments.jsonl)의 pooled.direction 을 게이트가 그대로 소비하는 경로
 *  - long-only 시장은 방향 분해를 요구하지 않는 정책 유지
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  DEFAULT_GATE_POLICY,
  evaluateTradingGate,
  loadShadowPerformance,
} from "../scripts/lib/auto-dev/trading-gate.js";

const SHARED = "/opt/stock-app/ops/shadow-shared/direction-stats.mjs";
const hasShared = existsSync(SHARED);

test("공유 집계기: 방향별 거래수/순EV/승률/MDD/연속손실을 각각 계산한다", { skip: !hasShared && "shadow-shared 모듈 없음" }, async () => {
  const { summarizeDirection, summarizeSide, mergeSideSeries } = await import(SHARED);
  const long = summarizeSide({ nets: [10, -5, 8, 6], hits: [true, false, true, true] });
  assert.equal(long.trades, 4);
  assert.equal(long.netEvBps, 4.75);
  assert.equal(long.hitRate, 0.75);
  assert.equal(long.pnlBps, 19);
  assert.equal(long.maxConsecutiveLosses, 1);
  assert.equal(long.mddBps, -5);

  const short = summarizeSide({ nets: [-3, -4, 6], hits: [false, false, true] });
  assert.equal(short.maxConsecutiveLosses, 2);
  assert.equal(short.mddBps, -7);

  // fold 병합: 거래 단위 누적이 fold 구분 없이 이어진다.
  const merged = mergeSideSeries({ long: { nets: [], hits: [] }, short: { nets: [], hits: [] } }, { long: { nets: [1, 2], hits: [true, true] }, short: { nets: [-1], hits: [false] } });
  const direction = summarizeDirection(merged);
  assert.equal(direction.status, "available");
  assert.equal(direction.long.trades, 2);
  assert.equal(direction.short.trades, 1);

  const empty = summarizeDirection({ long: { nets: [], hits: [] }, short: { nets: [], hits: [] } });
  assert.equal(empty.status, "unavailable");
  assert.equal(empty.reason, "per_trade_records_absent");
  assert.equal(empty.long.netEvBps, null, "값이 없으면 0 이 아니라 null");
});

function shadowRecord({ direction, longOnly = false, costBps = 12 }) {
  const folds = [
    { fold: 1, ev: 9, hit: 0.6, trades: 500, mdd: -300 },
    { fold: 2, ev: 7, hit: 0.58, trades: 500, mdd: -320 },
  ];
  // 최신성 계약(작업 1): 실제 레코드는 실행 시점 최신성 블록을 갖는다.
  // 픽스처도 같은 스키마로 만들어 게이트가 "신선한 데이터"로 판정하는 경로를 검증한다.
  const barMs = 60 * 60 * 1000;
  const nowBar = Math.floor(Date.now() / barMs) * barMs;
  const rawLastBar = new Date(nowBar).toISOString();
  const evaluationLastBar = new Date(nowBar - 12 * barMs).toISOString();
  return {
    at: new Date().toISOString(),
    status: "COMPLETED",
    result: {
      config: { costBps, longOnly },
      data: {
        rawLastBar,
        evaluationLastBar,
        freshness: {
          status: "FRESH", cause: "none", lagBars: 0, observedAt: new Date().toISOString(),
          barMs, horizonBars: 12, rawLastBar, evaluationLastBar, tradingDays: false,
        },
      },
      folds,
      pooled: {
        folds: folds.length,
        trades: 1000,
        meanEvBps: 8,
        meanHitRate: 0.59,
        worstMddBps: -320,
        positiveEvFolds: 2,
        direction,
      },
    },
  };
}

function shadowDir(record) {
  const dir = mkdtempSync(join(tmpdir(), "shadow-direction-"));
  writeFileSync(join(dir, "experiments.jsonl"), `${JSON.stringify(record)}\n`);
  return dir;
}

const DIRECTION_OK = {
  status: "available",
  reason: null,
  source: "experiments.jsonl:pooled.direction",
  long: { trades: 500, netEvBps: 12, hitRate: 0.6, mddBps: -200, maxConsecutiveLosses: 3 },
  // 승률 0.59 는 비용 12bps/이동 120bps 기준 95% 신뢰에 약 581거래 필요(requiredTrades 유도)
  short: { trades: 700, netEvBps: 9, hitRate: 0.59, mddBps: -300, maxConsecutiveLosses: 4 },
};

test("실험 레코드의 pooled.direction 을 게이트가 그대로 읽어 방향 분해가 available 이 된다", () => {
  const dir = shadowDir(shadowRecord({ direction: DIRECTION_OK }));
  const perf = loadShadowPerformance({ marketKey: "crypto-futures-1h", source: { dir, longOnly: false, kind: "crypto" } });
  assert.equal(perf.direction.status, "available");
  assert.equal(perf.direction.source, "experiments.jsonl:pooled.direction");
  assert.equal(perf.direction.long.netEvBps, 12);
  assert.equal(perf.direction.short.maxConsecutiveLosses, 4);

  const costTable = {
    ok: true,
    sha256: "hash-current",
    markets: { "crypto-futures-1h": { id: "crypto-futures-1h", roundTripBps: 12, assumedHorizonMoveBps: 120, longOnly: false, components: { feeBpsPerSide: 4.5, slippageBpsPerSide: 1.5, fundingBpsPerRoundTrip: 1 }, status: "OK", missing: [], warnings: [] } },
  };
  const result = evaluateTradingGate({
    marketKey: "crypto-futures-1h",
    costTable,
    costProvenance: { approved: true, reason: null, matches: [{ sha256: "hash-current" }] },
    performance: perf,
    policy: DEFAULT_GATE_POLICY,
  });
  assert.equal(result.verdict, "pass", JSON.stringify([...result.blockers, ...result.failReasons]));
  assert.equal(result.summary.directionStatus, "available");
  assert.equal(result.checks.direction.long.netEvBps, 12);
});

test("방향 기록이 없으면 여전히 blocked (통과로 처리하지 않음)", () => {
  const record = shadowRecord({ direction: { status: "unavailable", reason: "per_trade_records_absent", long: null, short: null } });
  const dir = shadowDir(record);
  const perf = loadShadowPerformance({ marketKey: "crypto-futures-1h", source: { dir, longOnly: false, kind: "crypto" } });
  assert.equal(perf.direction.status, "unavailable");

  const costTable = { ok: true, sha256: "h", markets: { "crypto-futures-1h": { id: "crypto-futures-1h", roundTripBps: 12, assumedHorizonMoveBps: 120, longOnly: false, components: {}, status: "OK", missing: [], warnings: [] } } };
  const result = evaluateTradingGate({
    marketKey: "crypto-futures-1h",
    costTable,
    costProvenance: { approved: true, reason: null, matches: [{ sha256: "h" }] },
    performance: perf,
    policy: DEFAULT_GATE_POLICY,
  });
  assert.equal(result.verdict, "blocked");
  assert.ok(result.blockers.some((b) => b.startsWith("direction_breakdown_unavailable")));
});

test("long-only 시장은 방향 분해를 요구하지 않는다(정책 유지)", () => {
  const record = shadowRecord({ longOnly: true, costBps: 20, direction: undefined });
  record.result.pooled.direction = undefined;
  const dir = shadowDir(record);
  const perf = loadShadowPerformance({ marketKey: "spot-upbit-4h", source: { dir, longOnly: true, kind: "multi" } });
  assert.equal(perf.direction.status, "long_only");
  const costTable = { ok: true, sha256: "h", markets: { "spot-upbit-4h": { id: "spot-upbit-4h", roundTripBps: 20, assumedHorizonMoveBps: 180, longOnly: true, components: {}, status: "OK", missing: [], warnings: [] } } };
  const result = evaluateTradingGate({
    marketKey: "spot-upbit-4h",
    costTable,
    costProvenance: { approved: true, reason: null, matches: [{ sha256: "h" }] },
    performance: perf,
    policy: DEFAULT_GATE_POLICY,
  });
  assert.equal(result.blockers.some((b) => b.startsWith("direction_")), false);
  assert.equal(result.verdict, "pass", JSON.stringify([...result.blockers, ...result.failReasons]));
});
