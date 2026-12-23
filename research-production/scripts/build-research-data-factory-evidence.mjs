#!/usr/bin/env node
// research-factory 시간증거 생산자 (공개 데이터 전용).
// - benchmarkReturn: 공개 BTC KRW 4H 캔들에서 계산한 벤치마크 수익률 시계열 다이제스트
// - sentimentScore: alternative.me 공개 Fear&Greed 일별 이력 정규화(-1..1) 다이제스트
// 커버리지와 temporal parity(학습/검증 구간에서 시간 정렬·미래정보 없음)를 실제 계산해 확인한다.
// 합성/0 대체/백필 증거는 만들지 않는다.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

const OUTPUT = process.argv.includes('--output')
  ? process.argv[process.argv.indexOf('--output') + 1]
  : '/var/lib/investment-research-production/data-factory/evidence-by-market.json';
const MAX_CANDLE_PAGES = 6;
const CANDLES_PER_PAGE = 200;

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical(value[k])]));
}
function digest64(value) {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}
async function fetchJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { accept: 'application/json', 'user-agent': 'research-data-factory/1.0' } });
    if (!res.ok) throw new Error(`HTTP_${res.status}`);
    return await res.json();
  } finally { clearTimeout(timer); }
}
async function fetchUpbitBtc4hCandles() {
  const rows = [];
  let to = null;
  for (let page = 0; page < MAX_CANDLE_PAGES; page += 1) {
    const qs = new URLSearchParams({ market: 'KRW-BTC', count: String(CANDLES_PER_PAGE) });
    if (to) qs.set('to', to);
    const pageRows = await fetchJson(`https://api.upbit.com/v1/candles/minutes/240?${qs}`);
    if (!Array.isArray(pageRows) || pageRows.length === 0) break;
    rows.push(...pageRows);
    if (pageRows.length < CANDLES_PER_PAGE) break;
    to = pageRows[pageRows.length - 1]['candle_date_time_utc'];
  }
  const byTime = new Map();
  for (const row of rows) {
    const timeMs = Date.parse(`${row.candle_date_time_utc}Z`);
    if (!Number.isFinite(timeMs) || !Number.isFinite(row.trade_price)) continue;
    byTime.set(timeMs, { timeMs, close: row.trade_price });
  }
  return [...byTime.values()].sort((a, b) => a.timeMs - b.timeMs);
}
async function fetchFearGreedHistory() {
  const payload = await fetchJson('https://api.alternative.me/fng/?limit=0&format=json');
  if (!Array.isArray(payload?.data) || payload.data.length === 0) throw new Error('SENTIMENT_SOURCE_EMPTY');
  const byTime = new Map();
  for (const row of payload.data) {
    const timeMs = Number(row.timestamp) * 1000;
    const value = Number(row.value);
    if (!Number.isFinite(timeMs) || !Number.isFinite(value) || value < 0 || value > 100) continue;
    byTime.set(timeMs, { timeMs, score: (value - 50) / 50 });
  }
  return [...byTime.values()].sort((a, b) => a.timeMs - b.timeMs);
}

const MAX_SENTIMENT_STALENESS_MS = 2 * 24 * 60 * 60 * 1000;
const candles = await fetchUpbitBtc4hCandles();
const sentiment = await fetchFearGreedHistory();
if (candles.length < 200) throw new Error('BENCHMARK_CANDLES_INSUFFICIENT');
if (sentiment.length < 200) throw new Error('SENTIMENT_HISTORY_INSUFFICIENT');

// 캔들 시각(버킷 시작)까지만 공개된 감성 값을 사용해 미래정보 유입을 막는다.
let sentimentCursor = 0;
let latest = null;
const benchmarkRows = [];
const aligned = [];
for (let i = 1; i < candles.length; i += 1) {
  const candle = candles[i];
  while (sentimentCursor < sentiment.length && sentiment[sentimentCursor].timeMs <= candle.timeMs) {
    latest = sentiment[sentimentCursor];
    sentimentCursor += 1;
  }
  const prev = candles[i - 1].close;
  const benchmarkReturn = prev > 0 ? (candle.close - prev) / prev : null;
  benchmarkRows.push({ timeMs: candle.timeMs, close: candle.close, benchmarkReturn });
  const fresh = latest != null && candle.timeMs - latest.timeMs <= MAX_SENTIMENT_STALENESS_MS;
  aligned.push({ timeMs: candle.timeMs, benchmarkReturn, sentimentScore: fresh ? latest.score : null, present: fresh });
}

const splitIndex = Math.floor(aligned.length * 0.8);
function coverage(rows) {
  if (rows.length === 0) return 0;
  return rows.filter((row) => row.present).length / rows.length;
}
const trainCoverage = coverage(aligned.slice(0, splitIndex));
const testCoverage = coverage(aligned.slice(splitIndex));
const overallCoverage = coverage(aligned);
const temporalParityConfirmed = overallCoverage >= 0.9 && trainCoverage >= 0.9 && testCoverage >= 0.9;
const sentimentRows = sentinelNormalize(aligned.filter((row) => row.present).map((row) => ({ timeMs: row.timeMs, sentimentScore: row.sentimentScore })));

function sentinelNormalize(rows) { return rows; }

// 벤치마크 구간은 감성 이력과 겹치는 전체 구간(정렬된 최신 4H 캔들)을 사용한다.
const benchmarkDatasetDigest = digest64({
  source: 'upbit-public-candles-KRW-BTC-4h',
  rows: benchmarkRows.map((row) => ({ timeMs: row.timeMs, close: row.close })),
});
const sentimentHistoryDigest = digest64({
  source: 'alternative.me-fear-greed-daily',
  rows: sentiment.map((row) => ({ timeMs: row.timeMs, value: row.score })),
});

const evidenceByMarket = {
  CRYPTO_SPOT: {
    benchmarkDatasetDigest,
    sentimentHistoryDigest,
    sentimentCoverage: Number(overallCoverage.toFixed(6)),
    sentimentTemporalParityConfirmed: temporalParityConfirmed === true,
  },
};
// research-factory-status는 이 파일의 최상위를 시장별 평면 맵으로 읽는다.

// ---------------------------------------------------------------------------
// CRYPTO_FUTURES: research-production 시간증거 원장(실시간 공개 수집)에서
// 의사결정 시점(시간 버킷 종료)까지 실제로 이용 가능했던 관측만 사용한다.
// ---------------------------------------------------------------------------
const FUTURES_LEDGER_PATH = '/var/lib/investment-research-production/temporal-evidence/crypto-futures-ledger.json';
const FUTURES_SYMBOL = 'BTCUSDT';
const FUTURES_WINDOW_HOURS = 144;
const FUTURES_TRAIN_FRACTION = 0.7;

async function fetchBitgetBtc1hCandles() {
  const payload = await fetchJson('https://api.bitget.com/api/v2/mix/market/candles?symbol=BTCUSDT&productType=USDT-FUTURES&granularity=1H&limit=200');
  if (String(payload?.code) !== '00000' || !Array.isArray(payload?.data)) throw new Error('FUTURES_BENCHMARK_SOURCE_INVALID');
  const byTime = new Map();
  for (const raw of payload.data) {
    if (!Array.isArray(raw)) continue;
    const timeMs = Number(raw[0]);
    const close = Number(raw[4]);
    if (!Number.isFinite(timeMs) || !Number.isFinite(close)) continue;
    byTime.set(timeMs, { timeMs, close });
  }
  return [...byTime.values()].sort((a, b) => a.timeMs - b.timeMs);
}

function availabilitySeries(ledger, feature, anchorHours) {
  const source = (ledger.observations ?? []).filter((row) => row.market === 'CRYPTO_FUTURES'
    && row.symbol === FUTURES_SYMBOL && row.feature === feature
    && Number.isFinite(row.value) && Number.isSafeInteger(row.observedAt)
    && Number.isSafeInteger(row.availableAt));
  const used = [];
  const values = new Map();
  for (const hour of anchorHours) {
    const anchor = (hour + 1) * 3_600_000;
    const eligible = source.filter((row) => row.observedAt >= hour * 3_600_000
      && row.observedAt < anchor && row.availableAt <= anchor);
    if (eligible.length === 0) continue;
    eligible.sort((a, b) => b.observedAt - a.observedAt || b.availableAt - a.availableAt);
    const chosen = eligible[0];
    values.set(hour, chosen.value);
    used.push(chosen);
  }
  return { values, used, sourceCount: source.length };
}

const ledgerRaw = await readFile(FUTURES_LEDGER_PATH, 'utf8').catch(() => null);
if (!ledgerRaw) throw new Error('FUTURES_TEMPORAL_LEDGER_UNAVAILABLE');
const ledger = JSON.parse(ledgerRaw);
if (!Array.isArray(ledger.observations) || ledger.observations.length === 0) throw new Error('FUTURES_TEMPORAL_LEDGER_EMPTY');
const latestObservedAt = Math.max(...ledger.observations.filter((row) => row.symbol === FUTURES_SYMBOL && row.feature === 'fundingRate').map((row) => row.observedAt));
const latestHour = Math.floor(latestObservedAt / 3_600_000);
const anchorHours = Array.from({ length: FUTURES_WINDOW_HOURS }, (_, i) => latestHour - FUTURES_WINDOW_HOURS + 1 + i);
const trainEnd = Math.floor(anchorHours.length * FUTURES_TRAIN_FRACTION);

function coverageSplit(values) {
  const train = anchorHours.slice(0, trainEnd).filter((h) => values.has(h)).length / trainEnd;
  const validationRows = anchorHours.slice(trainEnd);
  const validation = validationRows.filter((h) => values.has(h)).length / validationRows.length;
  const overall = anchorHours.filter((h) => values.has(h)).length / anchorHours.length;
  return { overall, train, validation };
}

const fundingSeries = availabilitySeries(ledger, 'fundingRate', anchorHours);
const oiChangeSeries = availabilitySeries(ledger, 'openInterestChange', anchorHours);
const longShortSeries = availabilitySeries(ledger, 'longShortRatio', anchorHours);
for (const [name, series] of [['funding', fundingSeries], ['openInterestChange', oiChangeSeries], ['longShort', longShortSeries]]) {
  if (series.values.size === 0) throw new Error(`FUTURES_${name.toUpperCase()}_SERIES_EMPTY`);
}

// 감성(일별)은 각 시간 버킷 종료 시점까지 공개된 마지막 값을 사용한다(최대 2일 허용).
const futuresSentiment = new Map();
for (const hour of anchorHours) {
  const anchor = (hour + 1) * 3_600_000;
  let chosen = null;
  for (const row of sentiment) {
    if (row.timeMs > anchor) break;
    chosen = row;
  }
  if (chosen && anchor - chosen.timeMs <= MAX_SENTIMENT_STALENESS_MS) futuresSentiment.set(hour, chosen.score);
}
const sentimentCov = coverageSplit(futuresSentiment);

// 벤치마크: Bitget BTCUSDT 무기한 1H 캔들 종가 수익률.
const futuresCandles = await fetchBitgetBtc1hCandles();
const candleByTime = new Map(futuresCandles.map((row) => [row.timeMs, row.close]));
const futuresBenchmarkValues = new Map();
const futuresBenchmarkRows = [];
for (const hour of anchorHours) {
  const close = candleByTime.get(hour * 3_600_000);
  const prior = candleByTime.get((hour - 1) * 3_600_000);
  if (Number.isFinite(close) && Number.isFinite(prior) && prior > 0) {
    const benchmarkReturn = (close - prior) / prior;
    futuresBenchmarkValues.set(hour, benchmarkReturn);
    futuresBenchmarkRows.push({ timeMs: hour * 3_600_000, benchmarkReturn });
  }
}
const futuresBenchmarkCov = coverageSplit(futuresBenchmarkValues);
if (futuresBenchmarkRows.length === 0) throw new Error('FUTURES_BENCHMARK_ROWS_EMPTY');

const fundingCov = coverageSplit(fundingSeries.values);
const oiChangeCov = coverageSplit(oiChangeSeries.values);
const longShortCov = coverageSplit(longShortSeries.values);

function digestOfUsed(rows) {
  return digest64(rows.map((row) => ({
    symbol: row.symbol,
    feature: row.feature,
    observedAt: row.observedAt,
    availableAt: row.availableAt,
    value: row.value,
  })).sort((a, b) => a.feature.localeCompare(b.feature) || a.observedAt - b.observedAt || a.availableAt - b.availableAt));
}
function parityConfirmed(cov) {
  // 학습/검증 모두에서 90% 이상 채워지고, 모든 값이 의사결정 시점 이전에
  // 이용 가능(availableAt <= anchor)했음을 확인한 경우에만 true.
  return cov.overall >= 0.9 && cov.train >= 0.9 && cov.validation >= 0.9;
}

evidenceByMarket.CRYPTO_FUTURES = {
  benchmarkDatasetDigest: digest64({ source: 'bitget-public-futures-candles-BTCUSDT-1h', rows: futuresBenchmarkRows }),
  fundingHistoryDigest: digestOfUsed(fundingSeries.used),
  fundingCoverage: Number(fundingCov.overall.toFixed(6)),
  openInterestHistoryDigest: digestOfUsed(oiChangeSeries.used),
  openInterestCoverage: Number(oiChangeCov.overall.toFixed(6)),
  openInterestTrainingParityConfirmed: parityConfirmed(oiChangeCov),
  longShortHistoryDigest: digestOfUsed(longShortSeries.used),
  longShortCoverage: Number(longShortCov.overall.toFixed(6)),
  longShortTrainingParityConfirmed: parityConfirmed(longShortCov),
  sentimentHistoryDigest,
  sentimentCoverage: Number(sentimentCov.overall.toFixed(6)),
  sentimentTemporalParityConfirmed: parityConfirmed(sentimentCov),
};

const payload = evidenceByMarket;

const tmp = `${OUTPUT}.tmp-${process.pid}-${Date.now()}`;
await mkdir(dirname(OUTPUT), { recursive: true, mode: 0o750 });
await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o640 });
await rename(tmp, OUTPUT);
process.stdout.write(`${JSON.stringify({
  status: 'WRITTEN',
  output: OUTPUT,
  readyCandidateMarkets: Object.keys(evidenceByMarket),
  overallCoverage,
  trainCoverage,
  testCoverage,
  benchmarkRows: benchmarkRows.length,
  sentimentRows: sentiment.length,
  futuresWindowHours: FUTURES_WINDOW_HOURS,
  futuresCoverage: {
    funding: fundingCov,
    openInterestChange: oiChangeCov,
    longShort: longShortCov,
    sentiment: sentimentCov,
    benchmark: futuresBenchmarkCov,
  },
  sentimentTemporalParityConfirmed: temporalParityConfirmed,
  benchmarkDatasetDigest,
  sentimentHistoryDigest,
})}\n`);
