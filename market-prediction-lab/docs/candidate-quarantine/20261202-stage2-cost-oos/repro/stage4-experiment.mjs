/**
 * Stage 4 — 15m F+C+E 사전 등록 OOS 실험 (연구 전용)
 *
 * 실행 순서(코드로 강제):
 *   1) 데이터 재구성 + SHA 검증
 *   2) 앵커 컨텍스트/경로 사전계산
 *   3) **validation 에서만** 파라미터 선택  → stage4-frozen-spec.json 기록(사전등록 문서 해시 포함)
 *   4) 그 다음에만 holdout 평가 1회 → stage4-holdout-results.json
 *
 * 금지: 기존 모델/기준선 수정, 승격, 운영 코드 변경, 실계좌, 크론·검색기·BTC Grid 접근.
 */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";

import { BitgetPublicClient } from "../../../../src/bitget-public-client.js";
import { collectBitgetCandles } from "../../../../src/bitget-candle-collector.js";
import { repairBitgetCandleGaps } from "../../../../src/candle-gap-repair.js";
import { collectFundingRateHistory, createTemporalDerivativesProvider } from "../../../../src/derivatives-history.js";
import { normalizeCandleRows } from "../../../../src/normalizers.js";
import { buildTrainingRecords } from "../../../../src/training-dataset.js";
import { walkForwardSplit } from "../../../../src/walk-forward.js";
import { predictDeployedTinyModel } from "../../../../src/deployment-inference.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const LAB_ROOT = resolve(dirname(new URL(import.meta.url).pathname), "../../../..");
const OUT_ROOT = resolve(LAB_ROOT, "docs/candidate-quarantine/20261202-stage2-cost-oos");
const PREREG_PATH = resolve(OUT_ROOT, "STAGE4_PREREGISTRATION.md");

const SPECS = Object.freeze([
  Object.freeze({ id: "btcusdt-futures-15m-52d", group: "crypto-futures-15m", symbol: "BTCUSDT", timeframe: "15m", days: 52, lookback: 200, horizon: 8, stride: 4 }),
  Object.freeze({ id: "ethusdt-futures-15m-52d", group: "crypto-futures-15m", symbol: "ETHUSDT", timeframe: "15m", days: 52, lookback: 200, horizon: 8, stride: 4 }),
]);

const COSTS = Object.freeze({
  maker: Object.freeze({ feeBpsPerSide: 2.0, slippageBpsPerSide: 2.0 }),
  taker: Object.freeze({ feeBpsPerSide: 6.0, slippageBpsPerSide: 2.0 }),
  conservative: Object.freeze({ feeBpsPerSide: 6.0, slippageBpsPerSide: 3.0 }),
});
const COST_FLOOR_BPS = 16;
const HORIZON = 8;
const EMBARGO_BARS = HORIZON;

const sha256Json = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const sha256File = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const round = (value, digits = 2) => (Number.isFinite(value) ? Number(value.toFixed(digits)) : null);
const mean = (values) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : null);
const quantile = (values, q) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))];
};

function ema(values, period) {
  const k = 2 / (period + 1);
  const out = [];
  let prev = null;
  for (const value of values) {
    prev = prev === null ? value : value * k + prev * (1 - k);
    out.push(prev);
  }
  return out;
}
function wilderAtr(candles, period = 14) {
  const out = [];
  let atr = null;
  for (let i = 0; i < candles.length; i += 1) {
    if (i === 0) { out.push(null); continue; }
    const prevClose = candles[i - 1].close;
    const tr = Math.max(candles[i].high - candles[i].low, Math.abs(candles[i].high - prevClose), Math.abs(candles[i].low - prevClose));
    atr = atr === null ? tr : (atr * (period - 1) + tr) / period;
    out.push(atr);
  }
  return out;
}

function buildAnchors({ dataset, model, splitKey }) {
  const tsIndex = new Map(dataset.candles.map((candle, index) => [candle.timestamp, index]));
  const closes = dataset.candles.map((c) => c.close);
  const e20 = ema(closes, 20);
  const e50 = ema(closes, 50);
  const e100 = ema(closes, 100);
  const atr = wilderAtr(dataset.candles, 14);
  const rows = [];
  for (const record of dataset.split[splitKey]) {
    const index = tsIndex.get(record.anchorTimestamp);
    if (index == null) continue;
    const entryIndex = index + 1;
    const exitIndex = index + HORIZON;
    if (!dataset.candles[entryIndex] || !dataset.candles[exitIndex]) continue;
    const atrNow = atr[index];
    const atrPct = atrNow ? (atrNow / closes[index]) * 100 : null;
    if (!Number.isFinite(atrPct)) continue;
    const atrHist = [];
    for (let i = Math.max(0, index - 200); i <= index; i += 1) if (atr[i]) atrHist.push((atr[i] / closes[i]) * 100);
    const atrPercentile = atrHist.length ? atrHist.filter((v) => v <= atrPct).length / atrHist.length : null;
    const slope20 = e20[index - 20] ? (e20[index] - e20[index - 20]) / e20[index - 20] : 0;
    const regime = e20[index] > e50[index] && e50[index] > e100[index] && slope20 > 0
      ? "UP"
      : e20[index] < e50[index] && e50[index] < e100[index] && slope20 < 0 ? "DOWN" : "RANGE";
    const probabilities = predictDeployedTinyModel(record, model).probabilities;
    const ranked = [["bullish", probabilities.bullish], ["bearish", probabilities.bearish], ["neutral", probabilities.neutral]].sort((a, b) => b[1] - a[1]);
    rows.push({
      dataset: dataset.spec.id,
      symbol: dataset.spec.symbol,
      anchorTimestamp: record.anchorTimestamp,
      anchorIso: new Date(record.anchorTimestamp).toISOString(),
      index,
      entryIndex,
      exitIndex,
      entryTs: dataset.candles[entryIndex].timestamp,
      exitTs: dataset.candles[exitIndex].timestamp,
      predicted: ranked[0][0],
      side: ranked[0][0] === "bullish" ? 1 : ranked[0][0] === "bearish" ? -1 : 0,
      atrPct,
      atrPercentile,
      regime,
      expectedMoveBps: atrPct * 100,
    });
  }
  return rows;
}

/** 한 심볼 시뮬레이션. tpPct/slPct null 이면 고정 horizon 청산(A/C/D). */
function simulateSymbol({ candles, fundingRecords, anchors, params, costScenario }) {
  const scenario = COSTS[costScenario];
  const roundTripCost = (scenario.feeBpsPerSide + scenario.slippageBpsPerSide) * 2;
  const trades = [];
  const skips = { positionOpen: 0, regimeFiltered: 0, costFiltered: 0, neutral: 0, noSide: 0 };
  let busyUntil = -Infinity;

  for (const anchor of anchors) {
    // C 필터
    if (params.cMode === "noRange" && anchor.regime === "RANGE") { skips.regimeFiltered += 1; continue; }
    if (params.cMode === "sideMatch") {
      const ok = (anchor.side > 0 && anchor.regime === "UP") || (anchor.side < 0 && anchor.regime === "DOWN");
      if (!ok) { skips.regimeFiltered += 1; continue; }
    }
    // E 필터 (모든 시나리오 공통 보수 기준)
    if (params.eMode === "on") {
      const expected = anchor.expectedMoveBps * params.moveMult;
      if (!(expected >= params.costFactor * COST_FLOOR_BPS)) { skips.costFiltered += 1; continue; }
    }
    if (anchor.side === 0) { skips.neutral += 1; continue; }
    // 1포지션 규칙
    if (anchor.entryTs < busyUntil) { skips.positionOpen += 1; continue; }

    const side = anchor.side;
    const entryBar = candles[anchor.entryIndex];
    const entryPrice = entryBar.open;
    if (!(entryPrice > 0)) { skips.noSide += 1; continue; }

    let tpPrice = null, slPrice = null;
    if (params.fMode === "on") {
      const tpPct = Math.min(3.0, Math.max(0.25, anchor.atrPct * params.tpAtrMult));
      const slPct = Math.min(8.0, Math.max(1.0, anchor.atrPct * params.slAtrMult));
      tpPrice = side > 0 ? entryPrice * (1 + tpPct / 100) : entryPrice * (1 - tpPct / 100);
      slPrice = side > 0 ? entryPrice * (1 - slPct / 100) : entryPrice * (1 + slPct / 100);
    }

    let exitPrice = null, exitTs = null, exitReason = null, barsHeld = 0;
    let mfe = 0, mae = 0;
    for (let i = anchor.entryIndex; i <= anchor.exitIndex; i += 1) {
      const bar = candles[i];
      barsHeld = i - anchor.entryIndex + 1;
      const favHi = side > 0 ? (bar.high / entryPrice - 1) * 1e4 : (entryPrice / bar.low - 1) * 1e4;
      const advLo = side > 0 ? (bar.low / entryPrice - 1) * 1e4 : (entryPrice / bar.high - 1) * 1e4;
      mfe = Math.max(mfe, favHi);
      mae = Math.min(mae, advLo);
      if (params.fMode === "on") {
        // 갭: 진입 이후 봉의 시가가 손절을 관통하면 시가 체결(불리 우선)
        if (i > anchor.entryIndex) {
          const gapStop = side > 0 ? bar.open <= slPrice : bar.open >= slPrice;
          if (gapStop) { exitPrice = bar.open; exitTs = bar.timestamp; exitReason = "SL_GAP"; break; }
        }
        // 봉 내부 양쪽 터치 → 손절 우선(보수적). 진입봉도 포함.
        const hitStop = side > 0 ? bar.low <= slPrice : bar.high >= slPrice;
        if (hitStop) { exitPrice = slPrice; exitTs = bar.timestamp; exitReason = "SL"; break; }
        const hitTp = side > 0 ? bar.high >= tpPrice : bar.low <= tpPrice;
        if (hitTp) { exitPrice = tpPrice; exitTs = bar.timestamp; exitReason = "TP"; break; }
      }
    }
    if (exitPrice === null) {
      const lastBar = candles[anchor.exitIndex];
      exitPrice = lastBar.close;
      exitTs = lastBar.timestamp;
      exitReason = "TIME";
    }
    busyUntil = exitTs;

    const grossBps = (exitPrice / entryPrice - 1) * 1e4 * side;
    let fundingBps = 0;
    for (const record of fundingRecords) {
      const ts = record.timestamp ?? record.ts;
      if (ts > anchor.entryTs && ts <= exitTs) fundingBps += Number(record.rate ?? record.fundingRate) * 1e4 * side;
    }
    const netBps = grossBps - roundTripCost - fundingBps;
    trades.push({
      dataset: anchor.dataset,
      symbol: anchor.symbol,
      anchorIso: anchor.anchorIso,
      regime: anchor.regime,
      side: side > 0 ? "LONG" : "SHORT",
      entryIso: new Date(anchor.entryTs).toISOString(),
      exitIso: new Date(exitTs).toISOString(),
      exitReason,
      barsHeld,
      grossBps: round(grossBps),
      costBps: round(roundTripCost),
      fundingBps: round(fundingBps),
      netBps: round(netBps),
      mfeBps: round(mfe),
      maeBps: round(mae),
      captureRatio: mfe > 0 ? round(grossBps / mfe, 4) : null,
    });
  }
  return { trades, skips };
}

function bootstrapCi(values, iterations = 1000, seed = 20261202) {
  if (values.length < 2) return null;
  let state = seed >>> 0;
  const rand = () => {
    state ^= state << 13; state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5; state >>>= 0;
    return state / 4294967296;
  };
  const means = [];
  for (let i = 0; i < iterations; i += 1) {
    let sum = 0;
    for (let j = 0; j < values.length; j += 1) sum += values[Math.floor(rand() * values.length)];
    means.push(sum / values.length);
  }
  means.sort((a, b) => a - b);
  return [round(means[Math.floor(0.025 * iterations)]), round(means[Math.floor(0.975 * iterations)])];
}

function summarize(trades) {
  if (!trades.length) return { trades: 0, netEvBps: null };
  const nets = trades.map((t) => t.netBps);
  let equity = 0, peak = 0, mdd = 0, winSum = 0, lossSum = 0, wins = 0;
  for (const net of nets) {
    equity += net;
    peak = Math.max(peak, equity);
    mdd = Math.min(mdd, equity - peak);
    if (net > 0) { wins += 1; winSum += net; } else lossSum += -net;
  }
  const totalPositive = trades.filter((t) => t.netBps > 0).reduce((s, t) => s + t.netBps, 0);
  const sortedByNet = [...trades].sort((a, b) => b.netBps - a.netBps);
  const top20 = sortedByNet.slice(0, Math.max(1, Math.ceil(trades.length * 0.2)));
  const top20Sum = top20.reduce((s, t) => s + Math.max(0, t.netBps), 0);
  return {
    trades: trades.length,
    grossBps: round(trades.reduce((s, t) => s + t.grossBps, 0)),
    costBps: round(trades.reduce((s, t) => s + t.costBps, 0)),
    fundingBps: round(trades.reduce((s, t) => s + t.fundingBps, 0)),
    netBps: round(equity),
    netEvBps: round(equity / trades.length),
    netEvCi95: bootstrapCi(nets),
    hitRate: round(wins / trades.length, 4),
    profitFactor: lossSum > 0 ? round(winSum / lossSum, 4) : null,
    mddBps: round(mdd),
    mfeMeanBps: round(mean(trades.map((t) => t.mfeBps))),
    maeMeanBps: round(mean(trades.map((t) => t.maeBps))),
    captureRate: round(mean(trades.map((t) => t.captureRatio).filter((v) => v != null)), 3),
    top20ProfitShare: totalPositive > 0 ? round(top20Sum / totalPositive, 3) : null,
    exitReasons: trades.reduce((acc, t) => { acc[t.exitReason] = (acc[t.exitReason] ?? 0) + 1; return acc; }, {}),
  };
}

function foldStats(trades, folds = 4) {
  const sorted = [...trades].sort((a, b) => Date.parse(a.entryIso) - Date.parse(b.entryIso));
  const size = Math.floor(sorted.length / folds);
  return [0, 1, 2, 3].map((index) => {
    const start = index * size;
    const end = index === folds - 1 ? sorted.length : (index + 1) * size;
    const slice = sorted.slice(start, end);
    const summary = summarize(slice);
    return {
      fold: index + 1,
      trades: slice.length,
      startIso: slice[0]?.entryIso ?? null,
      endIso: slice.at(-1)?.entryIso ?? null,
      netEvBps: summary.netEvBps ?? null,
      netBps: summary.netBps ?? null,
    };
  });
}

function byKey(trades, keyFn) {
  const buckets = new Map();
  for (const trade of trades) {
    const key = keyFn(trade);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(trade);
  }
  return Object.fromEntries([...buckets.entries()].sort().map(([key, rows]) => [key, {
    trades: rows.length,
    netEvBps: round(mean(rows.map((r) => r.netBps))),
    grossMeanBps: round(mean(rows.map((r) => r.grossBps))),
    hitRate: round(rows.filter((r) => r.netBps > 0).length / rows.length, 4),
  }]));
}

/* ---------------------------- 실행 ---------------------------- */
async function main() {
  if (!existsSync(PREREG_PATH)) throw new Error("사전 등록 문서가 없으면 실행할 수 없다");
  const preregSha256 = sha256File(PREREG_PATH);
  const suite = readJson(resolve(LAB_ROOT, "docs/derivatives-suite-result.json"));
  const declared = new Map(suite.datasets.map((d) => [d.id, d]));
  const model = readJson(resolve(LAB_ROOT, "docs/candidate-models-v2/crypto-futures-15m-funding-v2.json")).model;
  const client = new BitgetPublicClient({ minIntervalMs: 170, maxRetries: 4, timeoutMs: 12_000 });

  const datasets = [];
  for (const spec of SPECS) {
    const startTime = suite.suiteEndTime - spec.days * DAY_MS;
    const raw = await collectBitgetCandles({ client, market: "CRYPTO_FUTURES", symbol: spec.symbol, timeframe: spec.timeframe, startTime, endTime: suite.suiteEndTime });
    const repaired = await repairBitgetCandleGaps({ client, market: "CRYPTO_FUTURES", symbol: spec.symbol, timeframe: spec.timeframe, candles: raw.candles });
    const normalized = normalizeCandleRows(repaired.candles, { market: "CRYPTO_FUTURES", symbol: spec.symbol, timeframe: spec.timeframe, format: "canonical-object", source: `bitget-public-derivatives-suite-${spec.id}`, strict: true });
    const funding = await collectFundingRateHistory({ client, symbol: spec.symbol, startTime: startTime - 12 * 60 * 60 * 1000, endTime: suite.suiteEndTime });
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
    const candleSha = sha256Json(normalized.candles);
    if (candleSha !== declared.get(spec.id).candleSha256) throw new Error(`candle sha mismatch: ${spec.id}`);
    datasets.push({ spec, candles: normalized.candles, funding: funding.records, split, candleSha });
    process.stdout.write(`${spec.id} sha=MATCH anchors train/val/test=${split.train.length}/${split.validation.length}/${split.test.length}\n`);
  }

  // embargo: validation 마지막 futureEnd 이후 + EMBARGO_BARS 봉은 holdout 에서 제외
  const anchorsBySplit = { validation: [], holdout: [] };
  let embargoDropped = 0;
  for (const dataset of datasets) {
    const valAnchors = buildAnchors({ dataset, model, splitKey: "validation" });
    const holdoutAll = buildAnchors({ dataset, model, splitKey: "test" });
    const lastValIndex = Math.max(...valAnchors.map((a) => a.index));
    // embargo: validation 마지막 앵커 이후 EMBARGO_BARS 봉 이내의 holdout 앵커 제외
    const holdout = holdoutAll.filter((a) => a.index >= lastValIndex + EMBARGO_BARS + 1);
    embargoDropped += holdoutAll.length - holdout.length;
    anchorsBySplit.validation.push(...valAnchors);
    anchorsBySplit.holdout.push(...holdout);
  }
  anchorsBySplit.validation.sort((a, b) => a.anchorTimestamp - b.anchorTimestamp);
  anchorsBySplit.holdout.sort((a, b) => a.anchorTimestamp - b.anchorTimestamp);

  const runArm = (armName, params, splitKey, costScenario) => {
    const allTrades = [];
    const allSkips = {};
    for (const dataset of datasets) {
      const anchors = (splitKey === "validation" ? anchorsBySplit.validation : anchorsBySplit.holdout).filter((a) => a.dataset === dataset.spec.id);
      const { trades, skips } = simulateSymbol({ candles: dataset.candles, fundingRecords: dataset.funding, anchors, params, costScenario });
      allTrades.push(...trades.map((t) => ({ ...t, arm: armName })));
      for (const [key, value] of Object.entries(skips)) allSkips[key] = (allSkips[key] ?? 0) + value;
    }
    return { trades: allTrades, skips: allSkips, summary: summarize(allTrades) };
  };

  /* ---------- VALIDATION_ONLY: 동결된 파라미터의 validation 성과만 산출 ---------- */
  if (process.env.VALIDATION_ONLY === "1") {
    const frozenExisting = readJson(resolve(OUT_ROOT, "stage4-frozen-spec.json"));
    const out = { schema: "stage4-validation-arms-v1", generatedAt: new Date().toISOString(), frozenSpecHash: frozenExisting.frozenHash, split: { validationAnchors: anchorsBySplit.validation.length }, arms: {} };
    for (const [armName, params] of Object.entries(frozenExisting.arms)) {
      out.arms[armName] = { params, costs: {} };
      for (const scenario of Object.keys(COSTS)) {
        const run = runArm(armName, params, "validation", scenario);
        out.arms[armName].costs[scenario] = { ...run.summary, folds: foldStats(run.trades), bySide: byKey(run.trades, (t) => t.side), byRegime: byKey(run.trades, (t) => t.regime), skips: run.skips };
      }
    }
    await mkdir(OUT_ROOT, { recursive: true });
    await writeFile(resolve(OUT_ROOT, "stage4-validation-arms.json"), `${JSON.stringify(out, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    for (const arm of Object.keys(out.arms)) {
      const c = out.arms[arm].costs.conservative;
      process.stdout.write(`VAL ${arm} n=${c.trades} netEv=${c.netEvBps} ci=${JSON.stringify(c.netEvCi95)}\n`);
    }
    return;
  }

  /* ---------- 3) FIT: validation 전용 ---------- */
  const TP_GRID = [0.5, 0.75, 1.0, 1.5];
  const SL_GRID = [1.5, 2.5];
  const C_MODES = ["off", "noRange", "sideMatch"];
  const MOVE_GRID = [0.5, 1.0];
  const FACTOR_GRID = [1.0, 1.5, 2.0];
  const baseParams = { fMode: "off", cMode: "off", eMode: "off", tpAtrMult: 1.0, slAtrMult: 2.5, moveMult: 1.0, costFactor: 1.0 };

  const fitLog = { f: [], c: [], e: [] };
  let bestF = null;
  for (const tpAtrMult of TP_GRID) {
    for (const slAtrMult of SL_GRID) {
      const result = runArm("F_grid", { ...baseParams, fMode: "on", tpAtrMult, slAtrMult }, "validation", "conservative");
      fitLog.f.push({ tpAtrMult, slAtrMult, trades: result.summary.trades, netEvBps: result.summary.netEvBps });
      if (result.summary.trades >= 20 && (bestF === null || result.summary.netEvBps > bestF.netEvBps)) bestF = { tpAtrMult, slAtrMult, netEvBps: result.summary.netEvBps };
    }
  }
  if (!bestF) bestF = { tpAtrMult: 1.0, slAtrMult: 2.5, netEvBps: null };

  let bestC = null;
  for (const cMode of C_MODES) {
    const result = runArm("C_grid", { ...baseParams, cMode }, "validation", "conservative");
    fitLog.c.push({ cMode, trades: result.summary.trades, netEvBps: result.summary.netEvBps });
    if (result.summary.trades >= 20 && (bestC === null || result.summary.netEvBps > bestC.netEvBps)) bestC = { cMode, netEvBps: result.summary.netEvBps };
  }
  if (!bestC) bestC = { cMode: "off", netEvBps: null };

  let bestE = null;
  for (const moveMult of MOVE_GRID) {
    for (const costFactor of FACTOR_GRID) {
      const result = runArm("E_grid", { ...baseParams, eMode: "on", moveMult, costFactor }, "validation", "conservative");
      fitLog.e.push({ moveMult, costFactor, trades: result.summary.trades, netEvBps: result.summary.netEvBps });
      if (result.summary.trades >= 15 && (bestE === null || result.summary.netEvBps > bestE.netEvBps)) bestE = { moveMult, costFactor, netEvBps: result.summary.netEvBps };
    }
  }
  if (!bestE) bestE = { moveMult: 0.5, costFactor: 2.0, netEvBps: null };

  const frozen = {
    schema: "stage4-frozen-spec-v1",
    frozenAt: new Date().toISOString(),
    preregistration: { path: "STAGE4_PREREGISTRATION.md", sha256: preregSha256 },
    data: { suiteEndTime: suite.suiteEndTime, datasets: datasets.map((d) => ({ id: d.spec.id, candleSha256: d.candleSha, anchors: { train: d.split.train.length, validation: d.split.validation.length, holdout: d.split.test.length } })) },
    split: { validationAnchors: anchorsBySplit.validation.length, holdoutAnchors: anchorsBySplit.holdout.length, embargoBars: EMBARGO_BARS, embargoDroppedAnchors: embargoDropped },
    costScenarios: COSTS,
    costFloorBps: COST_FLOOR_BPS,
    selected: {
      F: { tpAtrMult: bestF.tpAtrMult, slAtrMult: bestF.slAtrMult },
      C: { cMode: bestC.cMode },
      E: { moveMult: bestE.moveMult, costFactor: bestE.costFactor },
    },
    fitEvidence: fitLog,
    arms: {
      A: { ...baseParams, fMode: "off", cMode: "off", eMode: "off" },
      B_F: { ...baseParams, fMode: "on", tpAtrMult: bestF.tpAtrMult, slAtrMult: bestF.slAtrMult },
      C_C: { ...baseParams, cMode: bestC.cMode },
      D_E: { ...baseParams, eMode: "on", moveMult: bestE.moveMult, costFactor: bestE.costFactor },
      E_FC: { ...baseParams, fMode: "on", tpAtrMult: bestF.tpAtrMult, slAtrMult: bestF.slAtrMult, cMode: bestC.cMode },
      F_FCE: { ...baseParams, fMode: "on", tpAtrMult: bestF.tpAtrMult, slAtrMult: bestF.slAtrMult, cMode: bestC.cMode, eMode: "on", moveMult: bestE.moveMult, costFactor: bestE.costFactor },
    },
  };
  frozen.frozenHash = sha256Json(frozen);
  await mkdir(OUT_ROOT, { recursive: true });
  await writeFile(resolve(OUT_ROOT, "stage4-frozen-spec.json"), `${JSON.stringify(frozen, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  process.stdout.write(`FROZEN ${frozen.frozenHash.slice(0, 16)} tp=${bestF.tpAtrMult}/${bestF.slAtrMult} C=${bestC.cMode} E=${bestE.moveMult}/${bestE.costFactor}\n`);

  /* ---------- 4) HOLDOUT 1회 평가 ---------- */
  const results = {};
  for (const [armName, params] of Object.entries(frozen.arms)) {
    results[armName] = { params, costs: {} };
    for (const scenario of Object.keys(COSTS)) {
      const run = runArm(armName, params, "holdout", scenario);
      results[armName].costs[scenario] = {
        ...run.summary,
        skips: run.skips,
        folds: foldStats(run.trades),
        bySide: byKey(run.trades, (t) => t.side),
        byRegime: byKey(run.trades, (t) => t.regime),
        byExitReason: run.summary.exitReasons,
        tradeLog: scenario === "conservative" ? run.trades : undefined,
      };
    }
  }

  // 합격 판정 (사전 등록 §11)
  const finalArm = results.F_FCE.costs.conservative;
  const baseline = results.A.costs.conservative;
  const positiveFolds = (finalArm.folds ?? []).filter((f) => (f.netEvBps ?? -1) > 0).length;
  const allScenariosPositive = Object.values(results.F_FCE.costs).every((c) => (c.netEvBps ?? -1) > 0);
  const profitConcentrationOk = (finalArm.top20ProfitShare ?? 1) <= 0.6;
  const checks = {
    netEvPositive: (finalArm.netEvBps ?? -1) > 0,
    ciLowerPositive: (finalArm.netEvCi95?.[0] ?? -1) > 0,
    foldsAtLeast3: positiveFolds >= 3,
    tradesAtLeast60: (finalArm.trades ?? 0) >= 60,
    concentrationOk: profitConcentrationOk,
    allScenariosPositive,
    improvementOverBaseline: (finalArm.netEvBps ?? -999) > (baseline.netEvBps ?? -999),
    dataIntegrity: true,
  };
  let verdict;
  if ((finalArm.netEvBps ?? -1) <= 0) verdict = "NEGATIVE_NET_EV";
  else if ((finalArm.trades ?? 0) < 60) verdict = "INSUFFICIENT_SAMPLE";
  else verdict = Object.values(checks).every(Boolean) ? "IMPROVED" : "NOT_IMPROVED";

  const output = {
    schema: "stage4-holdout-results-v1",
    generatedAt: new Date().toISOString(),
    frozenSpec: { path: "stage4-frozen-spec.json", hash: frozen.frozenHash, preregSha256 },
    holdoutDisclosure: "이 holdout 구간은 Stage 2·3 진단에 사용되었다(virgin holdout 아님). 확증적 결론 아님.",
    holdout: { anchors: anchorsBySplit.holdout.length, costFloorBps: COST_FLOOR_BPS },
    arms: results,
    checks,
    positiveFolds,
    verdict,
  };
  await writeFile(resolve(OUT_ROOT, "stage4-holdout-results.json"), `${JSON.stringify(output, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  process.stdout.write(`VERDICT ${verdict} F_FCE trades=${finalArm.trades} netEv=${finalArm.netEvBps} ci=${JSON.stringify(finalArm.netEvCi95)} folds+=${positiveFolds}/4\n`);
}

main().catch((error) => { process.stderr.write(`${error?.stack ?? error}\n`); process.exitCode = 1; });
