import { PredictionInputError } from "./contracts.js";

const BASE_URL = "https://api.upbit.com";
const PAGE_SIZE = 200;
const TIMEFRAMES = Object.freeze({
  "4h": Object.freeze({ unit: 240, intervalMs: 4 * 60 * 60 * 1000 }),
  "60m": Object.freeze({ unit: 60, intervalMs: 60 * 60 * 1000 }),
});

function marketCode(symbol) {
  const clean = String(symbol ?? "").trim().toUpperCase();
  if (/^KRW-[A-Z0-9]{1,20}$/.test(clean)) return clean;
  if (/^[A-Z0-9]{1,20}$/.test(clean)) return `KRW-${clean}`;
  throw new PredictionInputError("invalid Upbit KRW spot symbol", { symbol });
}

function finite(value) { const parsed = Number(value); return Number.isFinite(parsed) ? parsed : null; }
function parseUtcBoundary(value) { const text = String(value ?? "").trim(); if (!text) return Number.NaN; return Date.parse(/[zZ]|[+-]\d\d:\d\d$/u.test(text) ? text : `${text}Z`); }
function parseRow(row) {
  const candleBoundary = parseUtcBoundary(row?.candle_date_time_utc);
  const timestamp = Number.isFinite(candleBoundary) ? candleBoundary : finite(row?.timestamp);
  const open = finite(row?.opening_price); const high = finite(row?.high_price); const low = finite(row?.low_price); const close = finite(row?.trade_price); const volume = finite(row?.candle_acc_trade_volume); const quoteVolume = finite(row?.candle_acc_trade_price);
  if (!Number.isFinite(timestamp) || timestamp <= 0 || open == null || high == null || low == null || close == null || volume == null) return null;
  if (open <= 0 || high <= 0 || low <= 0 || close <= 0 || volume < 0) return null;
  if (high < Math.max(open, close) || low > Math.min(open, close) || high < low) return null;
  return Object.freeze({ timestamp: Math.floor(timestamp), open, high, low, close, volume, quoteVolume: quoteVolume != null && quoteVolume >= 0 ? quoteVolume : null });
}
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
const UPBIT_RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const UPBIT_RETRY_MAX_ATTEMPTS = 4;
const UPBIT_RETRY_BASE_BACKOFF_MS = 750;
const UPBIT_RETRY_MAX_WAIT_MS = 60_000;

function parseRetryAfterMs(response) {
  try {
    const header = response?.headers?.get?.("retry-after");
    if (!header) return null;
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1_000, UPBIT_RETRY_MAX_WAIT_MS);
    const at = Date.parse(header);
    if (Number.isFinite(at)) return Math.min(Math.max(0, at - Date.now()), UPBIT_RETRY_MAX_WAIT_MS);
  } catch { /* 헤더 없음/해석 불가 */ }
  return null;
}

export async function collectUpbitSpotHistory(raw = {}) {
  const market = marketCode(raw.symbol);
  const timeframe = String(raw.timeframe ?? "4h").trim();
  const timeframeConfig = TIMEFRAMES[timeframe];
  if (!timeframeConfig) throw new PredictionInputError("unsupported Upbit history timeframe", { timeframe });
  const endTime = Number(raw.endTime ?? Date.now());
  const startTime = Number(raw.startTime ?? endTime - 240 * 24 * 60 * 60 * 1000);
  const fetchImpl = raw.fetchImpl ?? fetch;
  const minIntervalMs = Number(raw.minIntervalMs ?? 120);
  const maxPages = Number(raw.maxPages ?? 40);
  const retryMaxAttempts = Number.isInteger(raw.retryMaxAttempts) && raw.retryMaxAttempts >= 1
    ? Math.min(raw.retryMaxAttempts, 6) : UPBIT_RETRY_MAX_ATTEMPTS;
  const retryBaseBackoffMs = Number.isFinite(Number(raw.retryBaseBackoffMs))
    ? Math.max(0, Number(raw.retryBaseBackoffMs)) : UPBIT_RETRY_BASE_BACKOFF_MS;
  const sleepImpl = typeof raw.sleepImpl === "function" ? raw.sleepImpl : sleep;
  if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || startTime <= 0 || endTime <= startTime) throw new PredictionInputError("invalid Upbit history range", { startTime, endTime });
  if (typeof fetchImpl !== "function") throw new TypeError("fetchImpl must be a function");
  if (!Number.isInteger(maxPages) || maxPages < 1 || maxPages > 100) throw new PredictionInputError("maxPages must be 1..100");
  const byTimestamp = new Map(); let cursor = endTime; let pages = 0;
  while (cursor > startTime && pages < maxPages) {
    const to = new Date(cursor).toISOString();
    const url = `${BASE_URL}/v1/candles/minutes/${timeframeConfig.unit}?market=${encodeURIComponent(market)}&to=${encodeURIComponent(to)}&count=${PAGE_SIZE}`;
    let response = null;
    let networkError = null;
    // 2026-12-21 fast-historical 실패(UPBIT_HISTORY_HTTP_429): 429/408/5xx 는 Retry-After·지수 백오프로
    // 제한적으로 재시도한다. 재시도 소진 시 기존과 동일한 상태 코드 오류로 실패한다.
    for (let attempt = 1; attempt <= retryMaxAttempts; attempt += 1) {
      networkError = null;
      try {
        response = await fetchImpl(url, { signal: raw.signal, headers: { accept: "application/json", "user-agent": "seungjae-prediction-lab/1.0" } });
      } catch (error) {
        if (raw.signal?.aborted) throw error;
        response = null;
        networkError = error;
      }
      if (response?.ok) break;
      const retryable = response == null || UPBIT_RETRYABLE_STATUS.has(response.status);
      if (!retryable || attempt >= retryMaxAttempts) break;
      const retryAfterMs = parseRetryAfterMs(response);
      const waitMs = retryAfterMs != null ? retryAfterMs : retryBaseBackoffMs * attempt;
      if (waitMs > 0) await sleepImpl(waitMs);
    }
    if (!response) throw networkError ?? new Error("UPBIT_HISTORY_NETWORK_ERROR");
    if (!response.ok) {
      const error = Object.assign(new Error(`UPBIT_HISTORY_HTTP_${response.status}`), { status: response.status });
      const retryAfterMs = parseRetryAfterMs(response);
      if (retryAfterMs != null) error.retryAfterMs = retryAfterMs;
      throw error;
    }
    const rows = await response.json(); if (!Array.isArray(rows)) throw new Error("UPBIT_HISTORY_INVALID_RESPONSE"); if (!rows.length) break;
    let oldest = Number.POSITIVE_INFINITY;
    for (const rawRow of rows) { const candle = parseRow(rawRow); if (!candle) continue; oldest = Math.min(oldest, candle.timestamp); if (candle.timestamp >= startTime && candle.timestamp < endTime) byTimestamp.set(candle.timestamp, candle); }
    pages += 1; if (!Number.isFinite(oldest) || oldest <= startTime) break;
    const nextCursor = oldest - 1; if (nextCursor >= cursor) break; cursor = nextCursor; if (minIntervalMs > 0) await sleepImpl(minIntervalMs);
  }
  const candles = [...byTimestamp.values()].sort((left, right) => left.timestamp - right.timestamp);
  if (candles.length < 120) throw new Error(`UPBIT_HISTORY_INSUFFICIENT_${candles.length}`);
  return Object.freeze({ schemaVersion: 1, market: "CRYPTO_SPOT", exchange: "UPBIT", providerMarket: market, symbol: market.replace(/^KRW-/, ""), timeframe, intervalMs: timeframeConfig.intervalMs, source: "upbit-public-candles", requestedStartTime: startTime, requestedEndTime: endTime, pageCount: pages, candleCount: candles.length, firstTimestamp: candles[0].timestamp, lastTimestamp: candles.at(-1).timestamp, candles: Object.freeze(candles), liveOrderAllowed: false, privateAccountRequestAllowed: false });
}

export { marketCode as upbitKrwMarketCode };
