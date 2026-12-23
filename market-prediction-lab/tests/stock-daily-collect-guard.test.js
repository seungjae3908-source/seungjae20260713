/**
 * 일봉 수집 신선도 가드 회귀 테스트 (2026-12-01).
 *
 * 실측 결함:
 *  - 수집 로그(logs/stock-*-daily.log)에 시작/종료 시각, 마켓, exit code, 최신 봉이 없어
 *    "조용히 실패"와 "성공"을 구분할 수 없었다.
 *  - 마지막 봉이 오래돼도 status:"pass" 로 기록됐다(현재 시각과 비교하는 코드 없음).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  computeBarFreshness,
  evaluateReportFreshness,
  isSessionOpen,
} from "../scripts/lib/stock-daily/freshness.js";

const H = 60 * 60 * 1000;
const NOW = Date.parse("2026-12-01T07:40:00.000Z"); // 화요일 16:40 KST

test("최신 일봉(전일 종가)은 FRESH 로 판정된다", () => {
  const result = computeBarFreshness({
    observedAt: NOW,
    lastBarAt: Date.parse("2026-11-30T14:30:00.000Z"), // 미국 월요일 세션
    toleranceHours: 96,
  });
  assert.equal(result.status, "FRESH");
  assert.equal(result.ageHours, 17.17);
});

test("마지막 봉이 오래되면 STALE 로 판정한다(성공으로 위장 금지)", () => {
  const result = computeBarFreshness({
    observedAt: NOW,
    lastBarAt: NOW - 10 * 24 * H,
    toleranceHours: 96,
  });
  assert.equal(result.status, "STALE");
  assert.equal(result.reason, "last_bar_older_than_tolerance");
});

test("마지막 봉 시각이 없으면 UNKNOWN (판정 불가)", () => {
  const result = computeBarFreshness({ observedAt: NOW, lastBarAt: null });
  assert.equal(result.status, "UNKNOWN");
  assert.equal(result.ageHours, null);
});

test("리포트에 STALE 데이터셋이 섞이면 전체가 STALE 이고 해당 id 를 지목한다", () => {
  const report = {
    status: "pass",
    datasets: [
      { id: "aapl-us-1d-10y", market: "US_STOCK", status: "pass", lastTimestamp: Date.parse("2026-11-30T14:30:00.000Z") },
      { id: "msft-us-1d-10y", market: "US_STOCK", status: "pass", lastTimestamp: NOW - 8 * 24 * H },
    ],
  };
  const freshness = evaluateReportFreshness({ report, observedAt: NOW, toleranceHours: 96 });
  assert.equal(freshness.status, "STALE");
  assert.deepEqual(freshness.staleDatasetIds, ["msft-us-1d-10y"]);
  assert.equal(freshness.datasetCount, 2);
});

test("정규장 진행 중 수집은 경고 대상으로 판정한다", () => {
  // 2026-11-30(월) 16:00 UTC = 미국장 진행 중
  assert.equal(isSessionOpen({ market: "US_STOCK", atMs: Date.parse("2026-11-30T16:00:00.000Z") }), true);
  // 같은 시각 한국장은 마감(06:30 UTC 마감)
  assert.equal(isSessionOpen({ market: "KR_STOCK", atMs: Date.parse("2026-11-30T16:00:00.000Z") }), false);
  // 주말은 장중 아님
  assert.equal(isSessionOpen({ market: "US_STOCK", atMs: Date.parse("2026-11-28T16:00:00.000Z") }), false);
});
