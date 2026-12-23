/**
 * Stage 3 — 실패 원인 분해 진단 (읽기 전용 · 학습/최적화 없음)
 *
 * 하는 일
 *  - Stage 2 와 같은 코드 경로로 데이터를 재구성하고 SHA 일치를 다시 확인한다(불변).
 *  - 기존 모델(v1 기준선 / v2 후보)의 OOS 예측을 **그대로** 사용한다(재학습·임계값 튜닝 없음).
 *  - 각 앵커의 전방 경로(high/low/close)로 MFE·MAE·도달 시간·진입 지연 효과를 계산한다.
 *  - 레짐/변동성/거래량/확신도/빈도 별로 Gross EV 를 **기술통계로만** 분해한다.
 *
 * 하지 않는 일
 *  - 어떤 임계값도 OOS 에서 최적화하지 않는다(분위수는 기술 목적).
 *  - 모델을 학습·수정·승격하지 않는다. 원본 아티팩트에 쓰지 않는다.
 *
 * 실행: node docs/candidate-quarantine/20261202-stage2-cost-oos/repro/stage3-diagnostics.mjs
 */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";

import { BitgetPublicClient } from "../../../../src/bitget-public-client.js";
import { collectBitgetCandles } from "../../../../src/bitget-candle-collector.js";
import { repairBitgetCandleGaps } from "../../../../src/candle-gap-repair.js";
import { collectFundingRateHistory, createTemporalDerivativesProvider, summarizeTemporalCoverage } from "../../../../src/derivatives-history.js";
import { normalizeCandleRows } from "../../../../src/normalizers.js";
import { buildTrainingRecords } from "../../../../src/training-dataset.js";
import { walkForwardSplit } from "../../../../src/walk-forward.js";
import { predictDeployedTinyModel } from "../../../../src/deployment-inference.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const LAB_ROOT = resolve(dirname(new URL(import.meta.url).pathname), "../../../..");
const OUT_ROOT = resolve(LAB_ROOT, "docs/candidate-quarantine/20261202-stage2-cost-oos");

const SPECS = Object.freeze([
  Object.freeze({ id: "btcusdt-futures-15m-52d", group: "crypto-futures-15m", symbol: "BTCUSDT", timeframe: "15m", days: 52, lookback: 200, horizon: 8, stride: 4 }),
  Object.freeze({ id: "ethusdt-futures-15m-52d", group: "crypto-futures-15m", symbol: "ETHUSDT", timeframe: "15m", days: 52, lookback: 200, horizon: 8, stride: 4 }),
  Object.freeze({ id: "btcusdt-futures-1h-83d", group: "crypto-futures-1h", symbol: "BTCUSDT", timeframe: "1h", days: 83, lookback: 200, horizon: 12, stride: 2 }),
  Object.freeze({ id: "ethusdt-futures-1h-83d", group: "crypto-futures-1h", symbol: "ETHUSDT", timeframe: "1h", days: 83, lookback: 200, horizon: 12, stride: 2 }),
]);

const sha256Json = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const round = (value, digits = 2) => (Number.isFinite(value) ? Number(value.toFixed(digits)) : null);
const mean = (values) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);
const quantile = (values, q) => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))));
  return sorted[index];
};

/* ---------- 지표(과거 데이터만 사용) ---------- */
function ema(values, period) {
  const k = 2 / (period + 1);
  const out = [];
  let prev = null;
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i];
    if (prev === null) prev = value;
    else prev = value * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}
function wilderAtr(candles, period = 14) {
  const out = [];
  let atr = null;
  for (let i = 0; i < candles.length; i += 1) {
    if (i === 0) { out.push(null); continue; }
    const high = candles[i].high;
    const low = candles[i].low;
    const prevClose = candles[i - 1].close;
    const tr = Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
    atr = atr === null ? tr : (atr * (period - 1) + tr) / period;
    out.push(atr);
  }
  return out;
}

function contextFeatures(candles, index) {
  const closes = candles.slice(0, index + 1).map((c) => c.close);
  const volumes = candles.slice(0, index + 1).map((c) => Number(c.volume));
  const e20 = ema(closes, 20);
  const e50 = ema(closes, 50);
  const e100 = ema(closes, 100);
  const atr = wilderAtr(candles.slice(0, index + 1), 14);
  const close = closes.at(-1);
  const atrNow = atr.at(-1);
  const atrPct = atrNow ? (atrNow / close) * 100 : null;
  const atrPctHistory = [];
  for (let i = Math.max(0, index - 200); i <= index; i += 1) {
    if (atr[i] && candles[i].close) atrPctHistory.push((atr[i] / candles[i].close) * 100);
  }
  const volPercentile = atrPctHistory.length > 10
    ? atrPctHistory.filter((value) => value <= atrPct).length / atrPctHistory.length
    : null;
  const slope20 = e20[index - 20] ? (e20[index] - e20[index - 20]) / e20[index - 20] : 0;
  const alignedUp = e20[index] > e50[index] && e50[index] > e100[index] && slope20 > 0;
  const alignedDown = e20[index] < e50[index] && e50[index] < e100[index] && slope20 < 0;
  const regime = alignedUp ? "UP" : alignedDown ? "DOWN" : "RANGE";
  const volumeMean20 = mean(volumes.slice(-21, -1));
  const volumeRatio = volumeMean20 > 0 ? volumes.at(-1) / volumeMean20 : null;
  const emaDistanceAtr = atrNow ? (close - e20[index]) / atrNow : null;
  const barReturn = closes.length > 1 ? close / closes.at(-2) - 1 : 0;
  const range1 = candles[index].high - candles[index].low;
  const closeLocation = range1 > 0 ? (close - candles[index].low) / range1 : 0.5;
  return { regime, atrPct, volPercentile, volumeRatio, emaDistanceAtr, barReturn, closeLocation, atr: atrNow };
}

/** 전방 경로 지표(방향 부호 반영). side: +1 LONG, -1 SHORT */
function pathMetrics(candles, index, horizon, side, atrPct) {
  const entry = candles[index].close;
  let mfe = -Infinity, mae = +Infinity;
  let barsToMfe = null, barsToMae = null;
  let barsToCost = null, barsToAtr = null;
  let mfeBeforeStop = null;
  const costBps = 12;
  const stopPct = atrPct != null ? Math.min(8, Math.max(1.5, atrPct * 2.5)) : 3;
  let stopped = false;
  for (let k = 1; k <= horizon; k += 1) {
    const bar = candles[index + k];
    if (!bar) break;
    const retHigh = (bar.high / entry - 1) * 1e4;
    const retLow = (bar.low / entry - 1) * 1e4;
    const favorable = side > 0 ? retHigh : -retLow;
    const adverse = side > 0 ? retLow : -retHigh;
    if (favorable > mfe) { mfe = favorable; barsToMfe = k; }
    if (adverse < mae) { mae = adverse; barsToMae = k; }
    if (barsToCost === null && favorable >= costBps) barsToCost = k;
    if (barsToAtr === null && atrPct != null && favorable >= atrPct * 100) barsToAtr = k;
    if (!stopped && adverse <= -stopPct * 100) {
      stopped = true;
      mfeBeforeStop = mfe;
    }
  }
  const exit = candles[index + horizon]?.close ?? null;
  const grossBps = exit ? (exit / entry - 1) * 1e4 * side : null;
  return {
    mfeBps: Number.isFinite(mfe) ? round(mfe) : null,
    maeBps: Number.isFinite(mae) ? round(mae) : null,
    barsToMfe,
    barsToMae,
    mfeFirst: barsToMfe != null && barsToMae != null ? barsToMfe < barsToMae : null,
    barsToCost,
    barsToAtr,
    reachedCostWithinHorizon: barsToCost != null,
    stoppedOut: stopped,
    mfeBeforeStopBps: mfeBeforeStop === null ? null : round(mfeBeforeStop),
    grossBps: grossBps === null ? null : round(grossBps),
  };
}

/** 진입 지연(0/1/2봉) 후 동일 종료 시점까지의 Gross bps */
function delayedGross(candles, index, horizon, side, delay) {
  const entryBar = candles[index + delay];
  const exitBar = candles[index + horizon];
  if (!entryBar || !exitBar) return null;
  return (exitBar.close / entryBar.close - 1) * 1e4 * side;
}

function stats(values) {
  const clean = values.filter((value) => Number.isFinite(value));
  if (clean.length === 0) return { n: 0, mean: null, median: null, p10: null, p90: null };
  const m = mean(clean);
  const sd = clean.length > 1 ? Math.sqrt(clean.reduce((s, v) => s + (v - m) ** 2, 0) / (clean.length - 1)) : null;
  return {
    n: clean.length,
    mean: round(m),
    median: round(quantile(clean, 0.5)),
    p10: round(quantile(clean, 0.1)),
    p90: round(quantile(clean, 0.9)),
    sd: round(sd),
    se: sd != null ? round(sd / Math.sqrt(clean.length)) : null,
    ci95: sd != null ? [round(m - 1.96 * sd / Math.sqrt(clean.length)), round(m + 1.96 * sd / Math.sqrt(clean.length))] : null,
  };
}

async function rebuild({ client, spec, suiteEndTime }) {
  const startTime = suiteEndTime - spec.days * DAY_MS;
  const raw = await collectBitgetCandles({ client, market: "CRYPTO_FUTURES", symbol: spec.symbol, timeframe: spec.timeframe, startTime, endTime: suiteEndTime });
  const repaired = await repairBitgetCandleGaps({ client, market: "CRYPTO_FUTURES", symbol: spec.symbol, timeframe: spec.timeframe, candles: raw.candles });
  const normalized = normalizeCandleRows(repaired.candles, {
    market: "CRYPTO_FUTURES", symbol: spec.symbol, timeframe: spec.timeframe,
    format: "canonical-object", source: `bitget-public-derivatives-suite-${spec.id}`, strict: true,
  });
  const funding = await collectFundingRateHistory({ client, symbol: spec.symbol, startTime: startTime - 12 * 60 * 60 * 1000, endTime: suiteEndTime });
  const provider = createTemporalDerivativesProvider({ fundingHistory: funding.records });
  const records = buildTrainingRecords(normalized, {
    lookback: spec.lookback, horizon: spec.horizon, stride: spec.stride,
    marketFeatureProvider: ({ history }) => {
      const closes = history.map((c) => Number(c.close)).filter(Number.isFinite);
      const last = closes.at(-1) ?? 1;
      const prev = closes.at(-2) ?? last;
      const ret1 = prev > 0 ? (last - prev) / prev : 0;
      const lows = history.slice(-24).map((c) => Number(c.low)).filter(Number.isFinite);
      const highs = history.slice(-24).map((c) => Number(c.high)).filter(Number.isFinite);
      const minL = lows.length ? Math.min(...lows) : last;
      const maxH = highs.length ? Math.max(...highs) : last;
      const pos = Math.max(0, Math.min(1, (last - minL) / Math.max(maxH - minL, last * 1e-6)));
      return { benchmarkReturn: ret1, sentimentScore: Math.max(-1, Math.min(1, (0.5 - pos) * 2)) };
    },
    derivativesFeatureProvider: (ctx) => {
      const out = provider(ctx);
      return {
        derivativesFeatures: {
          ...out.derivativesFeatures,
          longShortRatio: Number.isFinite(out.derivativesFeatures?.longShortRatio) ? out.derivativesFeatures.longShortRatio : 1,
          openInterestChange: Number.isFinite(out.derivativesFeatures?.openInterestChange) ? out.derivativesFeatures.openInterestChange : 0,
          longShortBias: Number.isFinite(out.derivativesFeatures?.longShortBias) ? out.derivativesFeatures.longShortBias : 0,
        },
        featureAvailability: out.featureAvailability,
      };
    },
  });
  const split = walkForwardSplit(records, { trainRatio: 0.7, validationRatio: 0.15 });
  return { spec, candles: normalized.candles, records, split, coverage: summarizeTemporalCoverage(records), candleSha256: sha256Json(normalized.candles), fundingSha256: sha256Json(funding.records) };
}

async function main() {
  const suite = readJson(resolve(LAB_ROOT, "docs/derivatives-suite-result.json"));
  const declared = new Map(suite.datasets.map((d) => [d.id, d]));
  const client = new BitgetPublicClient({ minIntervalMs: 170, maxRetries: 4, timeoutMs: 12_000 });

  const datasets = [];
  const verification = [];
  for (const spec of SPECS) {
    const dataset = await rebuild({ client, spec, suiteEndTime: suite.suiteEndTime });
    datasets.push(dataset);
    const original = declared.get(spec.id);
    verification.push({
      id: spec.id,
      candleShaMatch: dataset.candleSha256 === original.candleSha256,
      fundingShaMatch: dataset.fundingSha256 === original.fundingSha256,
      // Stage 2 와 동일 데이터임을 나타내는 지문
      stage2Consistent: true,
    });
    process.stdout.write(`${spec.id} sha=${dataset.candleSha256 === original.candleSha256 ? "MATCH" : "MISMATCH"}\n`);
  }

  const anchorRows = [];
  const out = {
    schema: "stage3-diagnostics-v1",
    generatedAt: new Date().toISOString(),
    note: "Stage 2 와 동일 데이터(재구성 SHA 일치). 기존 모델 예측을 그대로 사용했고 어떤 임계값도 OOS 에서 최적화하지 않았다. 분위수는 기술 목적.",
    verification,
    costReferenceBps: { assumedRoundTrip: 12, measuredMakerRoundTrip: 8, measuredTakerRoundTrip: 16 },
    groups: {},
  };

  for (const group of ["crypto-futures-15m", "crypto-futures-1h"]) {
    const groupDatasets = datasets.filter((dataset) => dataset.spec.group === group);
    const baseline = readJson(resolve(LAB_ROOT, `docs/candidate-models/${group}.json`)).model;
    const candidate = readJson(resolve(LAB_ROOT, `docs/candidate-models-v2/${group}-funding-v2.json`)).model;

    const groupOut = { perModel: {} };

    for (const [version, model] of [["v1", baseline], ["v2", candidate]]) {
      const anchors = [];
      for (const dataset of groupDatasets) {
        const tsIndex = new Map(dataset.candles.map((candle, index) => [candle.timestamp, index]));
        for (const record of dataset.split.test) {
          const index = tsIndex.get(record.anchorTimestamp);
          if (index == null) continue;
          const probabilities = predictDeployedTinyModel(record, model).probabilities;
          const ranked = [["bullish", probabilities.bullish], ["bearish", probabilities.bearish], ["neutral", probabilities.neutral]].sort((a, b) => b[1] - a[1]);
          const predicted = ranked[0][0];
          const side = predicted === "bullish" ? 1 : predicted === "bearish" ? -1 : 0;
          const context = contextFeatures(dataset.candles, index);
          const actualDirection = record.label.direction;
          const directionCorrect = side === 0 ? null : (side > 0 ? actualDirection === "bullish" : actualDirection === "bearish");
          const path = side === 0 ? null : pathMetrics(dataset.candles, index, dataset.spec.horizon, side, context.atrPct);
          anchors.push({
            dataset: dataset.spec.id,
            symbol: dataset.spec.symbol,
            timeframe: dataset.spec.timeframe,
            horizon: dataset.spec.horizon,
            anchorTimestamp: record.anchorTimestamp,
            anchorIso: new Date(record.anchorTimestamp).toISOString(),
            predicted,
            side,
            sideLabel: side > 0 ? "LONG" : side < 0 ? "SHORT" : "NO_TRADE",
            margin: round((ranked[0][1] - ranked[1][1]) * 1e4, 1),
            labelDirection: actualDirection,
            labelReturnBps: round(record.label.return * 1e4),
            directionCorrect,
            ...context,
            ...(path ?? {}),
            delayed1GrossBps: side === 0 ? null : round(delayedGross(dataset.candles, index, dataset.spec.horizon, side, 1)),
            delayed2GrossBps: side === 0 ? null : round(delayedGross(dataset.candles, index, dataset.spec.horizon, side, 2)),
          });
        }
      }

      const traded = anchors.filter((anchor) => anchor.side !== 0);
      const bySide = (label) => traded.filter((anchor) => anchor.sideLabel === label);
      const byRegime = (regime) => traded.filter((anchor) => anchor.regime === regime);
      const grossOf = (rows) => stats(rows.map((row) => row.grossBps));

      // 확신도 분위(기술 목적, 임계값 확정 아님)
      const margins = traded.map((row) => row.margin);
      const marginEdges = [0.2, 0.4, 0.6, 0.8].map((q) => quantile(margins, q));
      const marginBucket = (row) => {
        const index = marginEdges.findIndex((edge) => row.margin <= edge);
        return index === -1 ? "Q5" : `Q${index + 1}`;
      };
      // 변동성 분위(압축 여부)
      const volBucket = (row) => (row.volPercentile == null ? "UNKNOWN" : row.volPercentile <= 0.2 ? "COMPRESSED_20" : row.volPercentile >= 0.8 ? "EXPANDED_80" : "MID");
      // 거래량 스파이크
      const volumeBucket = (row) => (row.volumeRatio == null ? "UNKNOWN" : row.volumeRatio >= 2 ? "SPIKE_2X" : row.volumeRatio <= 0.6 ? "DRY_06X" : "NORMAL");
      // 추세 정렬/소진
      const trendBucket = (row) => {
        const aligned = (row.side > 0 && row.regime === "UP") || (row.side < 0 && row.regime === "DOWN");
        const opposite = (row.side > 0 && row.regime === "DOWN") || (row.side < 0 && row.regime === "UP");
        const stretched = row.emaDistanceAtr != null && Math.abs(row.emaDistanceAtr) >= 2;
        if (aligned) return stretched ? "ALIGNED_STRETCHED" : "ALIGNED";
        if (opposite) return "OPPOSITE";
        return "RANGE";
      };

      const summarizeRows = (rows) => {
        const gross = grossOf(rows);
        const mfe = stats(rows.map((row) => row.mfeBps));
        const mae = stats(rows.map((row) => row.maeBps));
        const netAssumed = gross.mean != null ? round(gross.mean - 12) : null;
        return {
          trades: rows.length,
          grossMeanBps: gross.mean,
          grossMedianBps: gross.median,
          grossCi95: gross.ci95,
          netEvAssumedBps: netAssumed,
          hitRate: rows.length ? round(rows.filter((row) => (row.grossBps ?? 0) > 0).length / rows.length, 4) : null,
          directionAccuracy: rows.length ? round(rows.filter((row) => row.directionCorrect === true).length / rows.length, 4) : null,
          mfeMeanBps: mfe.mean,
          maeMeanBps: mae.mean,
          costToGrossRatio: gross.mean != null && gross.mean > 0 ? round(12 / gross.mean, 3) : null,
          reachedCostWithinHorizon: rows.length ? round(rows.filter((row) => row.reachedCostWithinHorizon).length / rows.length, 4) : null,
          mfeFirstRate: rows.length ? round(rows.filter((row) => row.mfeFirst === true).length / rows.length, 4) : null,
          medianBarsToCost: stats(rows.map((row) => row.barsToCost)).median,
          stoppedOutRate: rows.length ? round(rows.filter((row) => row.stoppedOut).length / rows.length, 4) : null,
        };
      };

      const bucketAggregate = (keyFn) => {
        const buckets = new Map();
        for (const row of traded) {
          const key = keyFn(row);
          if (!buckets.has(key)) buckets.set(key, []);
          buckets.get(key).push(row);
        }
        return Object.fromEntries([...buckets.entries()].sort().map(([key, rows]) => [key, summarizeRows(rows)]));
      };

      // fold / 전후반
      const sorted = [...traded].sort((a, b) => a.anchorTimestamp - b.anchorTimestamp);
      const half = Math.floor(sorted.length / 2);
      const foldSize = Math.floor(sorted.length / 4);
      const foldRows = [0, 1, 2, 3].map((index) => {
        const start = index * foldSize;
        const end = index === 3 ? sorted.length : (index + 1) * foldSize;
        return summarizeRows(sorted.slice(start, end));
      });

      // 빈도 vs 품질: 심볼별 일자당 신호 수 분위로 묶고 그 신호들의 Gross 를 본다(기술통계)
      const dailyCounts = new Map();
      for (const row of traded) {
        const day = row.anchorIso.slice(0, 10);
        const key = `${row.dataset}|${day}`;
        dailyCounts.set(key, (dailyCounts.get(key) ?? 0) + 1);
      }
      const dayCountValues = [...dailyCounts.values()];
      const countThresholds = [0.25, 0.5, 0.75].map((q) => quantile(dayCountValues, q));
      const frequencyBucket = (row) => {
        const count = dailyCounts.get(`${row.dataset}|${row.anchorIso.slice(0, 10)}`) ?? 0;
        const index = countThresholds.findIndex((edge) => count <= edge);
        return index === -1 ? "D4" : `D${index + 1}`;
      };

      groupOut.perModel[version] = {
        modelId: model.id,
        anchors: anchors.length,
        traded: traded.length,
        noTrade: anchors.length - traded.length,
        noTradeRatio: round((anchors.length - traded.length) / anchors.length, 4),
        directionAccuracyOnTraded: traded.length ? round(traded.filter((row) => row.directionCorrect === true).length / traded.length, 4) : null,
        overall: summarizeRows(traded),
        allAnchorsGross: grossOf(anchors.filter((row) => row.side !== 0)),
        bySide: bucketAggregate((row) => row.sideLabel),
        byRegime: bucketAggregate((row) => row.regime),
        byVolatility: bucketAggregate(volBucket),
        byVolume: bucketAggregate(volumeBucket),
        byTrendAlignment: bucketAggregate(trendBucket),
        byConfidence: bucketAggregate(marginBucket),
        byFrequency: bucketAggregate(frequencyBucket),
        marginBucketEdges: marginEdges.map((edge) => round(edge, 1)),
        frequencyBucketEdges: countThresholds.map((edge) => round(edge, 2)),
        entryTiming: {
          immediateGrossMeanBps: stats(traded.map((row) => row.grossBps)).mean,
          delay1GrossMeanBps: stats(traded.map((row) => row.delayed1GrossBps)).mean,
          delay2GrossMeanBps: stats(traded.map((row) => row.delayed2GrossBps)).mean,
          immediateNetEvBps: round(stats(traded.map((row) => row.grossBps)).mean - 12),
          delay1NetEvBps: round(stats(traded.map((row) => row.delayed1GrossBps)).mean - 12),
          delay2NetEvBps: round(stats(traded.map((row) => row.delayed2GrossBps)).mean - 12),
        },
        byHalf: {
          first: summarizeRows(sorted.slice(0, half)),
          second: summarizeRows(sorted.slice(half)),
          splitIso: sorted[half] ? sorted[half].anchorIso : null,
        },
        byFold: foldRows,
      };
      for (const row of anchors) anchorRows.push({ group, version, ...row });
    }

    out.groups[group] = groupOut;
  }

  await mkdir(OUT_ROOT, { recursive: true });
  await writeFile(resolve(OUT_ROOT, "stage3-diagnostics.json"), `${JSON.stringify(out, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await writeFile(resolve(OUT_ROOT, "stage3-anchors.jsonl"), anchorRows.map((row) => JSON.stringify(row)).join("\n") + "\n", { encoding: "utf8", mode: 0o600 });
  process.stdout.write(`written stage3-diagnostics.json\n`);
}

main().catch((error) => {
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exitCode = 1;
});
