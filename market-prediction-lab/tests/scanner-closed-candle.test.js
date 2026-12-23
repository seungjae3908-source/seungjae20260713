/**
 * 신호검색기 마감 봉 기준 확정 회귀 테스트 (2단계 신호검색기 진단).
 *
 * 실측 결함: Bitget 15m 봉은 진행 중에도 close/high/low/volume 이 변한다.
 *   - 진행 중 봉을 쓰면 "같은 15분 봉 안에서" 후보 구성이 최대 5번까지 바뀌었다
 *     (실측: 328개 봉 중 284개 봉에서 2개 이상 서로 다른 후보 시그니처).
 *   - 수정: 마감된 봉(ts + barMs <= now)만 사용한다.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { dropInProgressCandles, scanSingleFuturesSymbol, scanFuturesUniverse } from "/root/futures_signal_scanner.mjs";

const BAR = 15 * 60 * 1000;
const NOW = Date.parse("2026-11-30T12:30:00.000Z");
const bar = (minutesAgo, extra = {}) => ({
  ts: NOW - minutesAgo * 60 * 1000,
  open: 100, high: 101, low: 99, close: 100, volume: 10,
  ...extra,
});

test("진행 중 봉은 제외되고 마감 봉만 남는다", () => {
  const candles = [bar(45), bar(30), bar(15), bar(0)];
  const closed = dropInProgressCandles(candles, { nowMs: NOW, barMs: BAR });
  assert.equal(closed.length, 3, "진행 중(0분 전) 봉 1개가 제외되어야 한다");
  assert.equal(closed.at(-1).ts, NOW - BAR, "마지막 마감 봉은 직전 15분 봉");
});

test("진행 중 봉의 급변 값은 신호 판정에 반영되지 않는다", () => {
  // 30개 마감 봉: 완만한 하락 → LONG 후보 조건(고점 대비 하락 + 거래량 진정) 근처
  const closedBase = [];
  for (let i = 30; i >= 1; i -= 1) {
    closedBase.push(bar(i * 15, { close: 100 - (30 - i) * 0.4, high: 101 - (30 - i) * 0.4, low: 99 - (30 - i) * 0.4, open: 100 - (30 - i) * 0.4, volume: 10 }));
  }
  const ticker = { symbol: "TESTUSDT", quoteVolume24h: 50_000_000, fundingRate: -0.0005 };

  // 케이스 A: 진행 중 봉이 폭락/폭등해 점수를 크게 흔드는 값
  const withLive = [...closedBase, bar(0, { open: 100, high: 140, low: 60, close: 66, volume: 500 })];
  const a = scanSingleFuturesSymbol({ ...ticker, candles: withLive }, { minScore: 65, nowMs: NOW, barMs: BAR });
  // 케이스 B: 같은 데이터에서 진행 중 봉만 제거
  const b = scanSingleFuturesSymbol({ ...ticker, candles: closedBase }, { minScore: 65, nowMs: NOW, barMs: BAR });

  assert.deepEqual(
    { signal: a.signal, score: a.score, entryRef: a.entryRef },
    { signal: b.signal, score: b.score, entryRef: b.entryRef },
    "진행 중 봉을 넣어도 결과가 달라지면 안 된다(마감 봉 기준 확정)",
  );
  assert.equal(b.entryRef ?? b.stopRef ?? true, b.entryRef ?? true);
});

/**
 * SHORT 정책 회귀 테스트.
 * 실측(2026-11-30, 신호 1,936건 재생, 12bps 차감):
 *   SHORT net EV -181.5bps(4봉) / -358.8(8봉) / -596.6(16봉),
 *   점수 상향(>=80)도 -199.7 / -399.3 / -657.9 로 개선 없음
 *   → 임계값 조정이 아니라 생성 차단이 근거에 맞다.
 */
const pumpThenFade = (symbol) => {
  const out = [];
  // 15분 격자(마감 봉)로 만든다. 예전 픽스처는 ts 를 "분" 단위로 넣어
  // 펌프 4봉이 진행 중 봉 안(now-1~4분)에 놓였고, 마감 봉 필터가 이를 제거해
  // 후보가 생성되지 않았다(픽스처 드리프트, 스캐너 동작은 정상).
  for (let i = 60; i >= 5; i--) {
    out.push({ ts: NOW - i * BAR, open: 100, high: 100.5, low: 99.5, close: 100, volume: 10 });
  }
  out.push({ ts: NOW - 4 * BAR, open: 100, high: 112, low: 100, close: 111.5, volume: 6 });
  out.push({ ts: NOW - 3 * BAR, open: 111.5, high: 119, low: 111, close: 118.5, volume: 6 });
  out.push({ ts: NOW - 2 * BAR, open: 118.5, high: 124, low: 118, close: 123.5, volume: 6 });
  out.push({ ts: NOW - 1 * BAR, open: 123.5, high: 125, low: 120, close: 120.5, volume: 6 });
  return { symbol, candles: out, quoteVolume24h: 50_000_000, fundingRate: 0.0004, oiChangePct: 0 };
};

test("SHORT 차단 정책: allowShort=false 면 SHORT 신호를 생성하지 않고 억제로 집계한다", () => {
  const ticker = pumpThenFade("TESTUSDT");
  const allowed = scanSingleFuturesSymbol(ticker, { minScore: 65, nowMs: NOW, barMs: BAR });
  assert.equal(allowed.signal, "SHORT_CANDIDATE", "정책 미적용(기본)에서는 SHORT 가 생성된다");

  const blocked = scanSingleFuturesSymbol(ticker, { minScore: 65, nowMs: NOW, barMs: BAR, allowShort: false });
  assert.equal(blocked.signal, "NO_TRADE");
  assert.equal(blocked.reason, "SHORT_POLICY_BLOCKED");

  const universe = scanFuturesUniverse([ticker], { minScore: 65, nowMs: NOW, barMs: BAR, allowShort: false });
  assert.equal(universe.candidateCount, 0);
  assert.equal(universe.suppressedShort, 1, "차단된 SHORT 수가 보고되어야 한다(신호를 숨기지 않음)");
  assert.equal(universe.shortPolicy, "blocked");
});

test("출력 상한(maxCandidates)으로 한 사이클 후보 수를 제한한다", () => {
  const universe = scanFuturesUniverse(
    [pumpThenFade("AUSDT"), pumpThenFade("BUSDT")],
    { minScore: 65, nowMs: NOW, barMs: BAR, maxCandidates: 1 },
  );
  assert.equal(universe.candidateCount, 1);
  assert.equal(universe.truncatedCount, 1);
});

test("closedOnly=false 는 운영자 예외로만 동작한다(기본은 마감 봉)", () => {
  const withLive = [...Array.from({ length: 30 }, (_, i) => bar((30 - i) * 15)), bar(0, { close: 130, high: 131, low: 99, open: 100, volume: 400 })];
  const def = scanSingleFuturesSymbol({ symbol: "XUSDT", quoteVolume24h: 50_000_000, candles: withLive }, { minScore: 65, nowMs: NOW, barMs: BAR });
  const legacy = scanSingleFuturesSymbol({ symbol: "XUSDT", quoteVolume24h: 50_000_000, candles: withLive }, { minScore: 65, nowMs: NOW, barMs: BAR, closedOnly: false });
  assert.notEqual(
    JSON.stringify(def.tags ?? []),
    JSON.stringify(legacy.tags ?? []),
    "closedOnly=false 일 때만 진행 중 봉이 반영된다(기본값이 마감 봉임을 증명)",
  );
});
