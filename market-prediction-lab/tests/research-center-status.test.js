/**
 * 연구센터 통합 현황(10개 영역) 회귀 테스트.
 *
 * 증명 대상: 4개 시장 × (ML / 거래 게이트 / Paper Forward / cron) 를 실제 산출물에서 읽어
 *           상태를 만들고, 값이 없으면 null/MISSING 으로 남기는지(임의 보정 금지).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  RESEARCH_AREAS,
  buildResearchCenterStatus,
  parseCrontab,
  renderMarkdown,
} from "../scripts/research-center-status.js";
import { PROMOTION_STATES } from "../scripts/lib/auto-dev/trading-gate.js";

const LAB_ROOT = new URL("..", import.meta.url).pathname;

const CRONTAB_FIXTURE = [
  "CRON_TZ=Asia/Seoul",
  '#PAUSED-20261130#12 */3 * * * flock -n /tmp/auto-dev-1h.lock /bin/bash -lc "cd /root/x && node scripts/auto-dev-loop.js --target crypto-futures-1h --require-ai" # MARKET_PRED_AUTO_DEV_1H',
  '#PAUSED-20261130#27 */6 * * * flock -n /tmp/auto-dev-spot.lock /bin/bash -lc "cd /root/x && node scripts/auto-dev-loop.js --target SPOT_UPBIT_4H --require-ai" # MARKET_PRED_AUTO_DEV_SPOT',
  '#PAUSED-20261130#50 7 * * 2-6 flock -n /tmp/auto-dev-us.lock /bin/bash -lc "cd /root/x && node scripts/auto-dev-loop.js --target=us-stock-1d --require-ai" # MARKET_PRED_AUTO_DEV_US',
  '#PAUSED-20261130#10 16 * * 1-5 flock -n /tmp/auto-dev-kr.lock /bin/bash -lc "cd /root/x && node scripts/auto-dev-loop.js --target kr-stock-1d --require-ai" # MARKET_PRED_AUTO_DEV_KR',
  "*/15 * * * * /usr/bin/node /opt/stock-app/ops/video-research/run-video-research.mjs discovery",
].join("\n");

test("cron 파서: 일시중단 여부/스케줄/대상(라벨 포함)을 읽고 무관한 job 은 무시한다", () => {
  const jobs = parseCrontab(CRONTAB_FIXTURE);
  assert.equal(jobs.length, 4);
  assert.ok(jobs.every((job) => job.paused === true));
  assert.deepEqual(jobs.map((job) => job.schedule), ["12 */3 * * *", "27 */6 * * *", "50 7 * * 2-6", "10 16 * * 1-5"]);
  assert.ok(jobs.some((job) => job.target === "SPOT_UPBIT_4H"));
  assert.ok(jobs.some((job) => job.target === "us-stock-1d"));
});

test("통합 현황: 4개 시장 × 10개 영역을 실제 산출물에서 채운다", async () => {
  const status = await buildResearchCenterStatus({ labRoot: LAB_ROOT, crontab: CRONTAB_FIXTURE, generatedAt: "2026-11-30T10:00:00.000Z" });
  assert.equal(status.schema, "research-center-status-v1");
  assert.deepEqual(Object.keys(status.markets).sort(), ["crypto-futures-1h", "kr-stock-1d", "spot-upbit-4h", "us-stock-1d"]);
  assert.equal(RESEARCH_AREAS.length, 10);
  assert.deepEqual(Object.keys(status.areas).sort(), RESEARCH_AREAS.map((area) => area.id).sort());

  for (const [key, market] of Object.entries(status.markets)) {
    assert.ok(PROMOTION_STATES.includes(market.promotion.state), `${key}: ${market.promotion.state}`);
    assert.ok(["pass", "fail", "blocked"].includes(market.trading.verdict), key);
    assert.ok(["VERIFIED", "PRESENT_UNVERIFIED", "MISSING"].includes(market.paper.status), key);
    assert.equal(typeof market.ml.pass, "boolean", key);
    assert.ok(market.cron.paused === true, `${key} cron paused`);
    // cron 은 라벨(SPOT_UPBIT_4H)과 시장키가 달라도 매칭되어야 한다.
    assert.ok(market.cron.schedule, `${key} cron schedule`);
  }

  // 수치가 없으면 0 이 아니라 null 이어야 한다.
  const crypto = status.markets["crypto-futures-1h"];
  if (crypto.shadow.available === false) assert.equal(crypto.shadow.trades, undefined);
  assert.equal(status.areas.promotion.detail.enforcedThresholds.mddLimitBps, null);
  assert.equal(status.areas.cron.detail.allPaused, true);
  assert.equal(JSON.stringify(status).includes("NaN"), false);
});

test("마크다운 보고서: 4개 시장 표 + 10개 영역 표가 생성되고 빈 값은 '-' 로 표기된다", async () => {
  const status = await buildResearchCenterStatus({ labRoot: LAB_ROOT, crontab: CRONTAB_FIXTURE, generatedAt: "2026-11-30T10:00:00.000Z" });
  const markdown = renderMarkdown(status);
  assert.ok(markdown.includes("## 1) 4개 시장 상태"));
  assert.ok(markdown.includes("## 2) 영역별 연동 상태"));
  for (const marketKey of Object.keys(status.markets)) assert.ok(markdown.includes(marketKey), marketKey);
  for (const area of RESEARCH_AREAS) assert.ok(markdown.includes(area.label), area.id);
  assert.equal(markdown.includes("undefined"), false);
  assert.equal(markdown.includes("NaN"), false);
  assert.ok(markdown.includes("(PAUSED)"));
});
