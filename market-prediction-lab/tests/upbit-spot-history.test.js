import test from "node:test";
import assert from "node:assert/strict";
import { collectUpbitSpotHistory, upbitKrwMarketCode } from "../src/upbit-spot-history.js";

function row(timestamp, price = 100) {
  return {
    timestamp,
    candle_date_time_utc: new Date(timestamp).toISOString().slice(0, 19),
    opening_price: price,
    high_price: price + 1,
    low_price: price - 1,
    trade_price: price + 0.2,
    candle_acc_trade_volume: 10,
    candle_acc_trade_price: price * 10,
  };
}

function response(rows, status = 200) {
  return { ok: status >= 200 && status < 300, status, async json() { return rows; } };
}

test("Upbit market normalization is KRW spot only", () => {
  assert.equal(upbitKrwMarketCode("BTC"), "KRW-BTC");
  assert.equal(upbitKrwMarketCode("KRW-ETH"), "KRW-ETH");
  assert.throws(() => upbitKrwMarketCode("BTC/USDT"), /invalid Upbit/);
});

test("collector paginates backwards with exclusive to cursor and returns increasing 4h candles", async () => {
  const endTime = Date.UTC(2026, 7, 12, 0, 0);
  const all = Array.from({ length: 260 }, (_, index) => row(endTime - (index + 1) * 4 * 60 * 60 * 1000, 100 + index));
  const calls = [];
  const result = await collectUpbitSpotHistory({
    symbol: "BTC",
    startTime: endTime - 250 * 4 * 60 * 60 * 1000,
    endTime,
    minIntervalMs: 0,
    fetchImpl: async (url) => {
      calls.push(url);
      const parsed = new URL(url);
      const to = Date.parse(parsed.searchParams.get("to"));
      return response(all.filter((item) => item.timestamp < to).slice(0, 200));
    },
  });
  assert.equal(result.exchange, "UPBIT");
  assert.equal(result.providerMarket, "KRW-BTC");
  assert.ok(result.candleCount >= 240);
  assert.ok(calls.length >= 2);
  assert.ok(result.candles.every((item, index) => index === 0 || item.timestamp > result.candles[index - 1].timestamp));
  assert.equal(result.liveOrderAllowed, false);
  assert.equal(result.privateAccountRequestAllowed, false);
});

test("collector rejects a public provider HTTP failure", async () => {
  await assert.rejects(
    collectUpbitSpotHistory({
      symbol: "ETH",
      startTime: Date.UTC(2026, 0, 1),
      endTime: Date.UTC(2026, 7, 1),
      minIntervalMs: 0,
      fetchImpl: async () => response([], 429),
    }),
    /UPBIT_HISTORY_HTTP_429/,
  );
});

test("collector uses the candle boundary rather than an intra-candle trade timestamp", async () => {
  const endTime = Date.UTC(2026, 7, 12, 0, 0);
  const all = Array.from({ length: 130 }, (_, index) => {
    const boundary = endTime - (index + 1) * 4 * 60 * 60 * 1000;
    return { ...row(boundary, 100 + index), timestamp: boundary + 73_456 };
  });
  const result = await collectUpbitSpotHistory({
    symbol: "BTC",
    startTime: endTime - 130 * 4 * 60 * 60 * 1000,
    endTime,
    minIntervalMs: 0,
    fetchImpl: async () => response(all),
  });
  assert.ok(result.candles.every((item) => item.timestamp % (4 * 60 * 60 * 1000) === 0));
});


test("collector supports exact 60m Scanner context history without relabeling", async () => {
  const endTime = Date.UTC(2026, 7, 12, 0, 0);
  const interval = 60 * 60 * 1000;
  const all = Array.from({ length: 130 }, (_, index) => row(endTime - (index + 1) * interval, 200 + index));
  const calls = [];
  const result = await collectUpbitSpotHistory({
    symbol: "BTC", timeframe: "60m", startTime: endTime - 130 * interval, endTime, minIntervalMs: 0,
    fetchImpl: async (url) => { calls.push(url); return response(all); },
  });
  assert.equal(result.timeframe, "60m");
  assert.equal(result.intervalMs, interval);
  assert.ok(calls.every((url) => url.includes("/v1/candles/minutes/60?")));
  assert.ok(result.candles.every((item) => item.quoteVolume != null && item.quoteVolume >= 0));
});

test("collector rejects unsupported timeframe instead of silently rewriting it", async () => {
  await assert.rejects(
    collectUpbitSpotHistory({ symbol: "BTC", timeframe: "1h", startTime: 1, endTime: 2 }),
    /unsupported Upbit history timeframe/,
  );
});

test("collector retries 429 with Retry-After then succeeds (fast-historical 2026-12-21 회귀 방지)", async () => {
  const endTime = Date.UTC(2026, 7, 12, 0, 0);
  const all = Array.from({ length: 130 }, (_, index) => row(endTime - (index + 1) * 4 * 60 * 60 * 1000, 100 + index));
  let attempts = 0;
  const delays = [];
  const result = await collectUpbitSpotHistory({
    symbol: "BTC", startTime: endTime - 130 * 4 * 60 * 60 * 1000, endTime, minIntervalMs: 0,
    sleepImpl: async (ms) => { delays.push(ms); },
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) return { ok: false, status: 429, headers: { get: (name) => (name === "retry-after" ? "2" : null) }, async json() { return []; } };
      return response(all);
    },
  });
  assert.equal(attempts, 2);
  assert.deepEqual(delays, [2000]);
  assert.ok(result.candleCount >= 120);
});

test("collector retries non-retryable status only up to exhaustion and rejects with status", async () => {
  let attempts = 0;
  const delays = [];
  await assert.rejects(
    collectUpbitSpotHistory({
      symbol: "ETH", startTime: Date.UTC(2026, 0, 1), endTime: Date.UTC(2026, 7, 1), minIntervalMs: 0,
      retryMaxAttempts: 3, retryBaseBackoffMs: 100,
      sleepImpl: async (ms) => { delays.push(ms); },
      fetchImpl: async () => {
        attempts += 1;
        return { ok: false, status: 503, headers: { get: () => null }, async json() { return []; } };
      },
    }),
    /UPBIT_HISTORY_HTTP_503/,
  );
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [100, 200]);
});

test("collector does not retry a non-retryable 4xx response", async () => {
  let attempts = 0;
  await assert.rejects(
    collectUpbitSpotHistory({
      symbol: "ETH", startTime: Date.UTC(2026, 0, 1), endTime: Date.UTC(2026, 7, 1), minIntervalMs: 0,
      sleepImpl: async () => { throw new Error("should not sleep"); },
      fetchImpl: async () => {
        attempts += 1;
        return { ok: false, status: 400, headers: { get: () => null }, async json() { return []; } };
      },
    }),
    /UPBIT_HISTORY_HTTP_400/,
  );
  assert.equal(attempts, 1);
});

test("collector retries a transient network error", async () => {
  const endTime = Date.UTC(2026, 7, 12, 0, 0);
  const all = Array.from({ length: 130 }, (_, index) => row(endTime - (index + 1) * 4 * 60 * 60 * 1000, 100 + index));
  let attempts = 0;
  const delays = [];
  const result = await collectUpbitSpotHistory({
    symbol: "BTC", startTime: endTime - 130 * 4 * 60 * 60 * 1000, endTime, minIntervalMs: 0,
    retryBaseBackoffMs: 50, sleepImpl: async (ms) => { delays.push(ms); },
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("ETIMEDOUT");
      return response(all);
    },
  });
  assert.equal(attempts, 2);
  assert.deepEqual(delays, [50]);
  assert.ok(result.candleCount >= 120);
});
