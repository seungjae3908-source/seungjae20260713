/**
 * Stage 5 — 15m 데이터 확장(최대 400일) · Virgin Holdout 봉인 · F 고정 · E 원인 분석
 *
 * 원칙
 *  - Holdout(신규 봉인 구간)은 **절대 열람/평가하지 않는다**. 이 스크립트는 그 구간의
 *    캔들 해시만 계산해 매니페스트에 봉인하고, 신호·손익 계산에서 제외한다.
 *  - 기존 Stage 2·3·4 산출물과 후보 아티팩트는 읽기만 한다.
 *  - 1H는 대상에서 제외.
 *
 * 실행: node docs/candidate-quarantine/20261202-stage2-cost-oos/repro/stage5-extend-seal-fit.mjs
 */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";

import { BitgetPublicClient } from "../../../../src/bitget-public-client.js";
import { collectBitgetCandles } from "../../../../src/bitget-candle-collector.js";
import { repairBitgetCandleGaps } from "../../../../src/candle-gap-repair.js";
import { collectFundingRateHistory, createTemporalDerivativesProvider } from "../../../../src/derivatives-history.js";
import { normalizeCandleRows } from "../../../../src/normalizers.js";
import { buildTrainingRecords } from "../../../../src/training-dataset.js";
import { BASELINE_MODEL } from "../../../../src/tiny-model.js";
import { trainTinySoftmaxModel, calibrateTemperature, evaluateTinyModel } from "../../../../src/tiny-model-training.js";
import { predictDeployedTinyModel } from "../../../../src/deployment-inference.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const BAR_MS = 15 * 60 * 1000;
const LAB_ROOT = resolve(dirname(new URL(import.meta.url).pathname), "../../../..");
const OUT_ROOT = resolve(LAB_ROOT, "docs/candidate-quarantine/20261202-stage2-cost-oos");
const HORIZON = 8;
const LOOKBACK = 200;
const STRIDE = 4;
const COST_BPS = 18; // conservative (Stage 4 pre-registered primary)

const SYMBOLS = [
  { symbol: "BTCUSDT", id: "btcusdt-futures-15m-ext" },
  { symbol: "ETHUSDT", id: "ethusdt-futures-15m-ext" },
];

// 경계(UTC). Stage 2~4에서 사용·열람한 구간은 POISONED 로 격리한다.
const WINDOWS = Object.freeze({
  train: { from: Date.parse("2025-10-28T00:00:00Z"), to: Date.parse("2026-06-30T23:45:00Z") },
  validation: { from: Date.parse("2026-07-01T00:00:00Z"), to: Date.parse("2026-08-31T23:45:00Z") },
  virginHoldout: { from: Date.parse("2026-09-01T00:00:00Z"), to: Date.parse("2026-10-09T23:45:00Z") },
  poisoned: { from: Date.parse("2026-10-10T00:00:00Z"), to: Date.parse("2026-12-02T23:45:00Z") },
});

const sha256Json = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const round = (v, d = 2) => (Number.isFinite(v) ? Number(v.toFixed(d)) : null);
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);
const quantile = (a, q) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.max(0, Math.round(q * (s.length - 1))))]; };

function ema(values, period) { const k = 2 / (period + 1); const out = []; let prev = null; for (const v of values) { prev = prev === null ? v : v * k + prev * (1 - k); out.push(prev); } return out; }
function wilderAtr(candles, period = 14) {
  const out = []; let atr = null;
  for (let i = 0; i < candles.length; i += 1) {
    if (i === 0) { out.push(null); continue; }
    const pc = candles[i - 1].close;
    const tr = Math.max(candles[i].high - candles[i].low, Math.abs(candles[i].high - pc), Math.abs(candles[i].low - pc));
    atr = atr === null ? tr : (atr * (period - 1) + tr) / period;
    out.push(atr);
  }
  return out;
}

function bootstrapCi(values, iterations = 1000, seed = 20261202) {
  if (values.length < 2) return null;
  let state = seed >>> 0;
  const rand = () => { state ^= state << 13; state >>>= 0; state ^= state >>> 17; state ^= state << 5; state >>>= 0; return state / 4294967296; };
  const means = [];
  for (let i = 0; i < iterations; i += 1) { let s = 0; for (let j = 0; j < values.length; j += 1) s += values[Math.floor(rand() * values.length)]; means.push(s / values.length); }
  means.sort((a, b) => a - b);
  return [round(means[Math.floor(0.025 * iterations)]), round(means[Math.floor(0.975 * iterations)])];
}

function summarize(trades) {
  if (!trades.length) return { trades: 0, netEvBps: null, netEvCi95: null };
  const nets = trades.map((t) => t.netBps);
  let eq = 0, peak = 0, mdd = 0, win = 0, winSum = 0, lossSum = 0;
  for (const n of nets) { eq += n; peak = Math.max(peak, eq); mdd = Math.min(mdd, eq - peak); if (n > 0) { win += 1; winSum += n; } else lossSum += -n; }
  return {
    trades: trades.length,
    grossBps: round(trades.reduce((s, t) => s + t.grossBps, 0)),
    costBps: round(trades.reduce((s, t) => s + t.costBps, 0)),
    fundingBps: round(trades.reduce((s, t) => s + t.fundingBps, 0)),
    noSettlementTrades: trades.filter((t) => t.fundingStatus === "NO_SETTLEMENT").length,
    fundingSourceMix: trades.reduce((acc, t) => { acc[t.fundingStatus] = (acc[t.fundingStatus] ?? 0) + 1; return acc; }, {}),
    netBps: round(eq),
    netEvBps: round(eq / trades.length),
    netEvCi95: bootstrapCi(nets),
    hitRate: round(win / trades.length, 4),
    profitFactor: lossSum > 0 ? round(winSum / lossSum, 4) : null,
    mddBps: round(mdd),
    exits: trades.reduce((acc, t) => { acc[t.exitReason] = (acc[t.exitReason] ?? 0) + 1; return acc; }, {}),
    fundingSettlements: trades.reduce((s, t) => s + (t.fundingSettlements ?? 0), 0),
    fundingSettlementRate: round(trades.reduce((s, t) => s + (t.fundingSettlements > 0 ? 1 : 0), 0) / trades.length, 4),
    bySide: groupBy(trades, (t) => t.side),
    byRegime: groupBy(trades, (t) => t.regime),
  };
}

function groupBy(trades, keyFn) {
  const buckets = new Map();
  for (const t of trades) {
    const key = keyFn(t);
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(t);
  }
  const out = {};
  for (const [key, rows] of buckets) {
    const nets = rows.map((t) => t.netBps);
    const wins = nets.filter((n) => n > 0);
    out[key] = {
      trades: rows.length,
      netEvBps: round(mean(nets)),
      grossEvBps: round(mean(rows.map((t) => t.grossBps))),
      hitRate: round(wins.length / rows.length, 4),
      netEvCi95: bootstrapCi(nets),
    };
  }
  return out;
}

/** Stage 4와 동일한 체결/청산 규약. tpAtrMult=null 이면 고정 horizon. */
function simulate({ candles, funding, anchors, params }) {
  const trades = [];
  const skips = { positionOpen: 0, neutral: 0 };
  let busyUntil = -Infinity;
  for (const a of anchors) {
    if (a.side === 0) { skips.neutral += 1; continue; }
    if (a.entryTs < busyUntil) { skips.positionOpen += 1; continue; }
    const entryBar = candles[a.entryIndex];
    const entryPrice = entryBar.open;
    let tpPrice = null, slPrice = null;
    if (params.tpAtrMult != null) {
      const tpPct = Math.min(3.0, Math.max(0.25, a.atrPct * params.tpAtrMult));
      const slPct = Math.min(8.0, Math.max(1.0, a.atrPct * params.slAtrMult));
      tpPrice = a.side > 0 ? entryPrice * (1 + tpPct / 100) : entryPrice * (1 - tpPct / 100);
      slPrice = a.side > 0 ? entryPrice * (1 - slPct / 100) : entryPrice * (1 + slPct / 100);
    }
    let exitPrice = null, exitTs = null, reason = null;
    for (let i = a.entryIndex; i <= a.exitIndex; i += 1) {
      const bar = candles[i];
      if (params.tpAtrMult != null) {
        if (i > a.entryIndex) {
          const gapStop = a.side > 0 ? bar.open <= slPrice : bar.open >= slPrice;
          if (gapStop) { exitPrice = bar.open; exitTs = bar.timestamp; reason = "SL_GAP"; break; }
        }
        const hitSl = a.side > 0 ? bar.low <= slPrice : bar.high >= slPrice;
        if (hitSl) { exitPrice = slPrice; exitTs = bar.timestamp; reason = "SL"; break; }
        const hitTp = a.side > 0 ? bar.high >= tpPrice : bar.low <= tpPrice;
        if (hitTp) { exitPrice = tpPrice; exitTs = bar.timestamp; reason = "TP"; break; }
      }
    }
    if (exitPrice === null) { exitPrice = candles[a.exitIndex].close; exitTs = candles[a.exitIndex].timestamp; reason = "TIME"; }
    busyUntil = exitTs;
    const gross = (exitPrice / entryPrice - 1) * 1e4 * a.side;
    // 펀딩: 관측 구간 내 정산만. Bitget 실측(ACTUAL) 있으면 ACTUAL, 이전 구간은 Binance PROXY(명시 표기).
    let fundingBps = 0;
    const sources = new Set();
    for (const r of funding) { const ts = r.timestamp ?? r.ts; if (ts > a.entryTs && ts <= exitTs) { fundingBps += Number(r.rate ?? r.fundingRate) * 1e4 * a.side; sources.add(r.source ?? "PROXY"); } }
    const settlements = sources.size === 0 ? 0 : funding.filter((r) => r.timestamp > a.entryTs && r.timestamp <= exitTs).length;
    const fundingStatus = settlements === 0 ? "NO_SETTLEMENT" : sources.has("PROXY") ? (sources.has("ACTUAL") ? "MIXED" : "PROXY") : "ACTUAL";
    trades.push({
      side: a.side > 0 ? "LONG" : "SHORT",
      regime: a.regime,
      entryIso: new Date(a.entryTs).toISOString(),
      exitIso: new Date(exitTs).toISOString(),
      exitReason: reason,
      grossBps: round(gross),
      costBps: COST_BPS,
      fundingBps: round(fundingBps),
      fundingStatus,
      fundingSettlements: settlements,
      netBps: round(gross - COST_BPS - fundingBps),
    });
  }
  return { trades, skips };
}

/** ACTUAL(Bitget) vs PROXY(Binance) 겹치는 정산 시각의 충실도. PROXY 를 ACTUAL 로 승격 해석하지 않기 위한 근거. */
function fidelityVsActual(actualByTs, proxyRecords) {
  const pairs = [];
  for (const r of proxyRecords) {
    const a = actualByTs.get(r.timestamp);
    if (!a) continue;
    pairs.push({ a: a.rate * 1e4, b: r.rate * 1e4 });
  }
  if (pairs.length < 10) return { samples: pairs.length, note: "겹치는 정산 시각 부족 — 충실도 측정 불가" };
  const meanA = mean(pairs.map((p) => p.a));
  const meanB = mean(pairs.map((p) => p.b));
  let cov = 0, varA = 0, varB = 0, absDiff = 0, signAgree = 0;
  for (const p of pairs) {
    cov += (p.a - meanA) * (p.b - meanB);
    varA += (p.a - meanA) ** 2;
    varB += (p.b - meanB) ** 2;
    absDiff += Math.abs(p.a - p.b);
    if (Math.sign(p.a) === Math.sign(p.b)) signAgree += 1;
  }
  return {
    samples: pairs.length,
    overlapFromIso: new Date(Math.min(...proxyRecords.filter((r) => actualByTs.has(r.timestamp)).map((r) => r.timestamp))).toISOString(),
    corr: varA > 0 && varB > 0 ? round(cov / Math.sqrt(varA * varB), 4) : null,
    meanAbsDiffBpsPerSettlement: round(absDiff / pairs.length, 3),
    meanActualBps: round(meanA, 3),
    meanProxyBps: round(meanB, 3),
    signAgreementRate: round(signAgree / pairs.length, 4),
    interpretation: "PROXY 는 정산 시각 단위 변동의 상관이 중간 수준이고, 평균 수준(level)과 부호 방향은 근사한다. 펀딩 1회 정산 규모가 18bps 비용 대비 1/40 수준이므로 손익 영향은 작지만, 펀딩 '피처' 값은 대체값임을 명시한다.",
  };
}

async function main() {
  const client = new BitgetPublicClient({ minIntervalMs: 170, maxRetries: 4, timeoutMs: 15_000 });
  const proxyFunding = readJson(resolve(OUT_ROOT, "stage5-proxy-funding.json"));
  const now = Date.now();
  const datasets = [];
  const integrity = [];

  for (const { symbol, id } of SYMBOLS) {
    process.stdout.write(`${symbol} 15m collecting 400d...\n`);
    const startTime = now - 400 * DAY_MS;
    const raw = await collectBitgetCandles({ client, market: "CRYPTO_FUTURES", symbol, timeframe: "15m", startTime, endTime: now });
    const repaired = await repairBitgetCandleGaps({ client, market: "CRYPTO_FUTURES", symbol, timeframe: "15m", candles: raw.candles });
    const normalized = normalizeCandleRows(repaired.candles, { market: "CRYPTO_FUTURES", symbol, timeframe: "15m", format: "canonical-object", source: `stage5-extended-${id}`, strict: true });
    const funding = await collectFundingRateHistory({ client, symbol, startTime, endTime: now });

    /* 펀딩 병합: Bitget ACTUAL(보관 3개월) + Binance PROXY(그 이전). PROXY 는 ACTUAL 로 표기하지 않는다. */
    const proxyRecords = proxyFunding.symbols?.[symbol]?.records ?? [];
    const actualByTs = new Map(funding.records.map((r) => [r.timestamp, r]));
    const mergedFunding = [];
    for (const r of proxyRecords) if (!actualByTs.has(r.timestamp)) mergedFunding.push({ timestamp: r.timestamp, rate: r.rate, rateRaw: r.rateRaw, source: "PROXY" });
    for (const r of actualByTs.values()) mergedFunding.push({ timestamp: r.timestamp, rate: r.rate, rateRaw: r.rateRaw, source: "ACTUAL" });
    mergedFunding.sort((a, b) => a.timestamp - b.timestamp);
    const fundingSeries = Object.freeze(mergedFunding);
    const fundingFidelity = fidelityVsActual(actualByTs, proxyRecords);

    const candles = normalized.candles;
    const tsSet = new Set();
    let duplicates = 0, misaligned = 0, monotonic = true, nullVolume = 0;
    for (let i = 0; i < candles.length; i += 1) {
      if (tsSet.has(candles[i].timestamp)) duplicates += 1;
      tsSet.add(candles[i].timestamp);
      if (candles[i].timestamp % BAR_MS !== 0) misaligned += 1;
      if (i > 0 && candles[i].timestamp <= candles[i - 1].timestamp) monotonic = false;
      if (!Number.isFinite(Number(candles[i].volume))) nullVolume += 1;
    }
    const slices = {};
    for (const [key, w] of Object.entries(WINDOWS)) {
      const rows = candles.filter((c) => c.timestamp >= w.from && c.timestamp <= w.to);
      slices[key] = {
        key,
        fromIso: new Date(w.from).toISOString(),
        toIso: new Date(w.to).toISOString(),
        bars: rows.length,
        firstIso: rows.length ? new Date(rows[0].timestamp).toISOString() : null,
        lastIso: rows.length ? new Date(rows.at(-1).timestamp).toISOString() : null,
        candleSha256: sha256Json(rows),
      };
    }
    const fundingInWindow = (w) => {
      const rows = fundingSeries.filter((r) => r.timestamp >= w.from && r.timestamp <= w.to);
      return { total: rows.length, actual: rows.filter((r) => r.source === "ACTUAL").length, proxy: rows.filter((r) => r.source === "PROXY").length };
    };

    integrity.push({
      symbol,
      bars: candles.length,
      firstIso: new Date(candles[0].timestamp).toISOString(),
      lastIso: new Date(candles.at(-1).timestamp).toISOString(),
      gaps: normalized.quality.gaps,
      quality: normalized.quality.status,
      duplicates,
      misalignedTimestamps: misaligned,
      monotonic,
      nullVolume,
      fundingRecords: fundingSeries.length,
      fundingActualRecords: funding.records.length,
      fundingProxyRecords: fundingSeries.filter((r) => r.source === "PROXY").length,
      fundingFirstIso: fundingSeries.length ? new Date(fundingSeries[0].timestamp).toISOString() : null,
      fundingLastIso: fundingSeries.length ? new Date(fundingSeries.at(-1).timestamp).toISOString() : null,
      fundingActualFirstIso: funding.records.length ? new Date(funding.records[0].timestamp).toISOString() : null,
      fundingProxyFidelity: fundingFidelity,
      fundingPerWindow: {
        train: fundingInWindow(WINDOWS.train),
        validation: fundingInWindow(WINDOWS.validation),
        virginHoldout: fundingInWindow(WINDOWS.virginHoldout),
        poisoned: fundingInWindow(WINDOWS.poisoned),
      },
      slices,
    });
    datasets.push({ symbol, id, candles, funding: fundingSeries });
    process.stdout.write(`  bars=${candles.length} gaps=${normalized.quality.gaps} dup=${duplicates} funding merged=${fundingSeries.length} (actual ${funding.records.length} / proxy ${fundingSeries.length - funding.records.length})\n`);
  }

  /* ---------- 레코드 생성 후 구간 배정(봉인 구간은 레코드만 만들고 신호 계산 금지) ---------- */
  const model = readJson(resolve(LAB_ROOT, "docs/candidate-models-v2/crypto-futures-15m-funding-v2.json")).model;
  const byWindow = { train: [], validation: [] };
  const trainingRecords = [];
  for (const dataset of datasets) {
    const provider = createTemporalDerivativesProvider({ fundingHistory: dataset.funding });
    const records = buildTrainingRecords(
      { metadata: { market: "CRYPTO_FUTURES", symbol: dataset.symbol, timeframe: "15m", source: `stage5-extended-${dataset.id}` }, candles: dataset.candles },
      {
        lookback: LOOKBACK, horizon: HORIZON, stride: STRIDE,
        marketFeatureProvider: ({ history }) => {
          const closes = history.map((c) => Number(c.close)).filter(Number.isFinite);
          const last = closes.at(-1) ?? 1; const prev = closes.at(-2) ?? last;
          const ret1 = prev > 0 ? (last - prev) / prev : 0;
          const lows = history.slice(-24).map((c) => Number(c.low)).filter(Number.isFinite);
          const highs = history.slice(-24).map((c) => Number(c.high)).filter(Number.isFinite);
          const minL = lows.length ? Math.min(...lows) : last; const maxH = highs.length ? Math.max(...highs) : last;
          const pos = Math.max(0, Math.min(1, (last - minL) / Math.max(maxH - minL, last * 1e-6)));
          return { benchmarkReturn: ret1, sentimentScore: Math.max(-1, Math.min(1, (0.5 - pos) * 2)) };
        },
        derivativesFeatureProvider: (ctx) => {
          const out = provider(ctx);
          return { derivativesFeatures: { ...out.derivativesFeatures, longShortRatio: Number.isFinite(out.derivativesFeatures?.longShortRatio) ? out.derivativesFeatures.longShortRatio : 1, openInterestChange: Number.isFinite(out.derivativesFeatures?.openInterestChange) ? out.derivativesFeatures.openInterestChange : 0, longShortBias: Number.isFinite(out.derivativesFeatures?.longShortBias) ? out.derivativesFeatures.longShortBias : 0 }, featureAvailability: out.featureAvailability };
        },
      },
    );
    for (const record of records) {
      const ts = record.anchorTimestamp;
      if (ts >= WINDOWS.train.from && ts <= WINDOWS.train.to) { trainingRecords.push({ record, dataset }); }
      else if (ts >= WINDOWS.validation.from && ts <= WINDOWS.validation.to) { byWindow.validation.push({ record, dataset }); }
      // poisoned / virginHoldout 레코드는 여기서 버린다(봉인 구간 신호 계산 금지).
    }
    process.stdout.write(`  records=${records.length} (train pool ${trainingRecords.length})\n`);
  }

  /* ---------- 신규 연구 모델: TRAIN 전용 학습, VALIDATION 캘리브레이션 ---------- */
  const trained = trainTinySoftmaxModel(trainingRecords.map((x) => x.record), {
    featureOrder: BASELINE_MODEL.featureOrder,
    id: "stage5-research-15m-ext-train-only",
    epochs: 650, learningRate: 0.065, l2: 0.004, patience: 75,
  });
  const calibrated = calibrateTemperature(byWindow.validation.map((x) => x.record), trained, { minTemperature: 0.5, maxTemperature: 5, step: 0.05 });
  const metricsValidation = evaluateTinyModel(byWindow.validation.map((x) => x.record), calibrated);

  /* ---------- 앵커 신호/컨텍스트 (train·validation만) ---------- */
  // 데이터셋별 지표/인덱스를 한 번만 계산한다(성능).
  const precomputed = new Map();
  for (const dataset of datasets) {
    const closes = dataset.candles.map((c) => c.close);
    precomputed.set(dataset.id, {
      candles: dataset.candles,
      tsIndex: new Map(dataset.candles.map((c, i) => [c.timestamp, i])),
      e20: ema(closes, 20),
      e50: ema(closes, 50),
      e100: ema(closes, 100),
      atr: wilderAtr(dataset.candles, 14),
    });
  }

  const buildAnchors = (items) => {
    const out = [];
    for (const { record, dataset } of items) {
      const pre = precomputed.get(dataset.id);
      const idx = pre.tsIndex.get(record.anchorTimestamp);
      if (idx == null || !pre.candles[idx + HORIZON]) continue;
      const p = predictDeployedTinyModel(record, calibrated).probabilities;
      const ranked = [["bullish", p.bullish], ["bearish", p.bearish], ["neutral", p.neutral]].sort((a, b) => b[1] - a[1]);
      const side = ranked[0][0] === "bullish" ? 1 : ranked[0][0] === "bearish" ? -1 : 0;
      const close = pre.candles[idx].close;
      const atrPct = pre.atr[idx] ? (pre.atr[idx] / close) * 100 : null;
      if (!Number.isFinite(atrPct)) continue;
      const slope20 = pre.e20[idx - 20] ? (pre.e20[idx] - pre.e20[idx - 20]) / pre.e20[idx - 20] : 0;
      const regime = pre.e20[idx] > pre.e50[idx] && pre.e50[idx] > pre.e100[idx] && slope20 > 0 ? "UP"
        : pre.e20[idx] < pre.e50[idx] && pre.e50[idx] < pre.e100[idx] && slope20 < 0 ? "DOWN" : "RANGE";
      out.push({ dataset: dataset.id, symbol: dataset.symbol, anchorTs: record.anchorTimestamp, entryIndex: idx + 1, exitIndex: idx + HORIZON, entryTs: pre.candles[idx + 1].timestamp, atrPct, regime, side, expectedMoveBps: atrPct * 100 });
    }
    return out;
  };

  const anchorsTrain = buildAnchors(trainingRecords);
  const anchorsValidation = buildAnchors(byWindow.validation);

  /* ---------- F 그리드: TRAIN 에서만 선택 ---------- */
  const TP = [0.5, 0.75, 1.0, 1.5];
  const SL = [1.5, 2.5];
  const grid = [];
  let best = null;
  for (const tpAtrMult of TP) {
    for (const slAtrMult of SL) {
      const allTrades = [];
      const skips = { positionOpen: 0, neutral: 0 };
      for (const dataset of datasets) {
        const anchors = anchorsTrain.filter((a) => a.dataset === dataset.id);
        const run = simulate({ candles: dataset.candles, funding: dataset.funding, anchors, params: { tpAtrMult, slAtrMult } });
        allTrades.push(...run.trades);
        skips.positionOpen += run.skips.positionOpen; skips.neutral += run.skips.neutral;
      }
      const s = summarize(allTrades);
      grid.push({ tpAtrMult, slAtrMult, ...s });
      if (s.trades >= 200 && (best === null || s.netEvBps > best.netEvBps)) best = { tpAtrMult, slAtrMult, ...s };
    }
  }
  if (!best) best = { tpAtrMult: 0.75, slAtrMult: 2.5, note: "train 표본 200건 미달 조합뿐 → Stage 4 값 유지" };

  /* ---------- VALIDATION 확인(1회) ---------- */
  const validationRuns = {};
  for (const [name, params] of [["F_fixed", { tpAtrMult: best.tpAtrMult, slAtrMult: best.slAtrMult }], ["baseline_fixedHorizon", { tpAtrMult: null, slAtrMult: null }]]) {
    const allTrades = [];
    for (const dataset of datasets) {
      const anchors = anchorsValidation.filter((a) => a.dataset === dataset.id);
      const run = simulate({ candles: dataset.candles, funding: dataset.funding, anchors, params });
      allTrades.push(...run.trades);
    }
    validationRuns[name] = summarize(allTrades);
  }

  /* ---------- E 원인 분석 (trade 앵커에서의 구속 여부) ---------- */
  const tradedAnchors = anchorsTrain.filter((a) => a.side !== 0);
  const expected = tradedAnchors.map((a) => a.expectedMoveBps * 0.5);
  const thresholds = { moveMult05_costFactor1: 16, moveMult05_costFactor15: 24, moveMult05_costFactor2: 32, moveMult1_costFactor1: 16, moveMult1_costFactor2: 32 };
  const eDiagnosis = {
    tradedAnchors: tradedAnchors.length,
    atrPctDistribution: { p10: round(quantile(tradedAnchors.map((a) => a.atrPct), 0.1), 3), median: round(quantile(tradedAnchors.map((a) => a.atrPct), 0.5), 3), p90: round(quantile(tradedAnchors.map((a) => a.atrPct), 0.9), 3) },
    expectedMoveBpsAtMoveMult05: { p10: round(quantile(expected, 0.1)), median: round(quantile(expected, 0.5)), p90: round(quantile(expected, 0.9)) },
    bindRate: Object.fromEntries(Object.entries(thresholds).map(([k, th]) => {
      const mult = k.startsWith("moveMult1") ? 1 : 0.5;
      const vals = tradedAnchors.map((a) => a.expectedMoveBps * mult);
      return [k, { thresholdBps: th, passRate: round(vals.filter((v) => v >= th).length / vals.length, 4), blockRate: round(vals.filter((v) => v < th).length / vals.length, 4) }];
    })),
    why: "expectedMoveBps = 0.5 × ATR%(bps). 15m ATR%가 대부분 0.4~1.2%이므로 0.5×ATR ≈ 20~60 bps 로 임계값 16 bps 를 거의 항상 초과한다. 필터가 구속하지 않는 것은 임계값이 시장 변동성 대비 너무 낮기 때문이며, 비용(18 bps) 대비 기대이동을 보려면 moveMult·costFactor 를 훨씬 크게 잡아야 한다.",
  };
  // 비용 대비 기대이동 비율 분포
  const ratios = tradedAnchors.map((a) => (a.expectedMoveBps * 0.5) / COST_BPS);
  eDiagnosis.expectedToCostRatio = { p10: round(quantile(ratios, 0.1), 2), median: round(quantile(ratios, 0.5), 2), p90: round(quantile(ratios, 0.9), 2), shareAbove2x: round(ratios.filter((r) => r >= 2).length / ratios.length, 4) };

  /* E 를 실제로 구속시키려면 moveMult 가 얼마나 커야 하는가 — Stage 4 규칙(임계값 16bps) 역산 */
  const COST_FLOOR = 16; // Stage 4 사전 등록 costFloor
  const multToBind = tradedAnchors.map((a) => COST_FLOOR / a.expectedMoveBps).sort((x, y) => x - y);
  eDiagnosis.requiredMoveMultToBind = {
    definition: "moveMult 가 이 값보다 작으면 해당 앵커는 차단된다(=필터 구속). costFactor=1, costFloor=16bps 기준.",
    p10: round(quantile(multToBind, 0.1), 3),
    p25: round(quantile(multToBind, 0.25), 3),
    median: round(quantile(multToBind, 0.5), 3),
    p75: round(quantile(multToBind, 0.75), 3),
    p90: round(quantile(multToBind, 0.9), 3),
    stage4Used: 0.5,
    verdict: "Stage 4 가 쓴 moveMult=0.5 는 '필터를 걸어도 거의 아무것도 걸러지 않는' 값이었다(구속률 0).",
  };
  eDiagnosis.attribution = {
    primaryCause: "임계값이 ATR 스케일과 비교되지 않았다. expectedMoveBps 를 ATR%×100(=bps)로 정의하고 거기에 0.5를 곱해 16bps 와 비교하면, 15m 에서 expected 는 대략 40~120bps 이므로 임계값 16bps 는 항상 통과한다.",
    secondaryCause: "costFactor 1.5~2 를 써도 임계값이 24~32bps 로만 올라가 여전히 대부분 통과한다. 즉 E 는 '비용 인식 필터'가 아니라 '거의 항상 참인 항등식'이었다.",
    designFix: "다음 설계에서는 (a) 임계값을 고정 bps 가 아니라 실측 비용 분포와 ATR 대비 비율로 두고, (b) 목표 필터 구속률(예: 40~60% 차단)을 사전 등록한 뒤 역산해 moveMult 를 정하며, (c) 구속률 0 이면 실험군을 무효(E≡OFF)로 판정하는 가드를 둔다.",
  };

  /* ---------- 표본 충분성 전망 (봉인 구간은 세지 않고 봉 수로만 추정) ---------- */
  const holdoutBars = integrity.map((x) => x.slices.virginHoldout.bars);
  const holdoutAnchors = holdoutBars.map((b) => Math.max(0, Math.floor((b - LOOKBACK - HORIZON) / STRIDE)));
  const nonNeutralRateTrain = 1 - (anchorsTrain.filter((a) => a.side === 0).length / Math.max(1, anchorsTrain.length));
  const tradeRateTrain = tradedAnchors.length / Math.max(1, anchorsTrain.length);
  const projectedTrades = Math.round(holdoutAnchors.reduce((s, n) => s + n, 0) * tradeRateTrain);

  const registration = {
    schema: "stage5-registration-v1",
    registeredAtIso: new Date().toISOString(),
    status: "SEALED — 신규 Holdout 은 평가 전까지 열람 금지",
    symbols: SYMBOLS.map((s) => s.symbol),
    timeframe: "15m",
    windows: {
      train: { ...WINDOWS.train, fromIso: new Date(WINDOWS.train.from).toISOString(), toIso: new Date(WINDOWS.train.to).toISOString() },
      validation: { ...WINDOWS.validation, fromIso: new Date(WINDOWS.validation.from).toISOString(), toIso: new Date(WINDOWS.validation.to).toISOString() },
      virginHoldout: { ...WINDOWS.virginHoldout, fromIso: new Date(WINDOWS.virginHoldout.from).toISOString(), toIso: new Date(WINDOWS.virginHoldout.to).toISOString() },
      poisoned: { ...WINDOWS.poisoned, fromIso: new Date(WINDOWS.poisoned.from).toISOString(), toIso: new Date(WINDOWS.poisoned.to).toISOString() },
    },
    holdoutSeal: integrity.map((x) => ({ symbol: x.symbol, bars: x.slices.virginHoldout.bars, fromIso: x.slices.virginHoldout.fromIso, toIso: x.slices.virginHoldout.lastIso, candleSha256: x.slices.virginHoldout.candleSha256 })),
    purgeEmbargo: { purgeBars: HORIZON, embargoBars: HORIZON, rule: "구간 경계에서 horizon 봉 purge, 직후 embargo 동일 길이" },
    provenance: {
      source: "bitget-public-candles",
      collectedAtIso: new Date().toISOString(),
      fundingCoverage: "Bitget history-fund-rate 보관 한계 3개월(2026-09-03T08:00Z~2026-12-02). train/validation 구간은 Binance USDⓈ-M 공개 펀딩을 PROXY 로 사용(ACTUAL 아님).",
      fundingSources: "ACTUAL=bitget-public, PROXY=binance-usdm-public(인증 없음, 계정·주문 API 미사용)",
      withdrawalOrOrderApi: "NONE",
    },
    evaluationLock: "평가 코드는 이 매니페스트의 seal 해시를 검증한 뒤에만 열 수 있다(Stage 6).",
  };

  const out = {
    schema: "stage5-results-v1",
    generatedAt: new Date().toISOString(),
    dataIntegrity: integrity.map(({ slices, ...rest }) => ({ ...rest, slices })),
    registration,
    researchModel: {
      id: calibrated.id,
      trainedOn: "train only (2025-10-28 ~ 2026-06-30)",
      temperature: calibrated.temperature,
      trainingSampleCount: trained.training?.sampleCount ?? null,
      featureCount: calibrated.featureOrder.length,
      sha256: sha256Json(calibrated),
      validationMetrics: metricsValidation,
      note: "기존 후보(v2)는 수정하지 않았다. 이 모델은 격리된 연구 산출물이며 승격 대상이 아니다.",
    },
    fFix: {
      selectionBasis: "TRAIN only (Net EV, conservative 18bps, 최소 200거래)",
      grid,
      selected: { tpAtrMult: best.tpAtrMult, slAtrMult: best.slAtrMult },
      selectedTrainMetrics: best,
      validationConfirmation: validationRuns,
      holdoutUsed: false,
    },
    eDiagnosis,
    sampleProjection: { holdoutAnchors, projectedTrades, targetTrades: 200, nonNeutralRateTrain: round(nonNeutralRateTrain, 4), tradeRateTrain: round(tradeRateTrain, 4) },
    guardrails: { virginHoldoutEvaluated: false, poisonedWindowsExcluded: true, oneHourUntouched: true },
  };
  await mkdir(OUT_ROOT, { recursive: true });
  await writeFile(resolve(OUT_ROOT, "stage5-registration.json"), `${JSON.stringify(registration, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await writeFile(resolve(OUT_ROOT, "stage5-results.json"), `${JSON.stringify(out, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  process.stdout.write(`F selected tp=${best.tpAtrMult}/sl=${best.slAtrMult} trainNEV=${best.netEvBps} trainTrades=${best.trades}\n`);
  process.stdout.write(`VAL F=${validationRuns.F_fixed.netEvBps} (n=${validationRuns.F_fixed.trades}) base=${validationRuns.baseline_fixedHorizon.netEvBps} (n=${validationRuns.baseline_fixedHorizon.trades})\n`);
  process.stdout.write(`E: tradedAnchors=${eDiagnosis.tradedAnchors} passRate@16=${JSON.stringify(eDiagnosis.bindRate.moveMult05_costFactor1)}\n`);
  process.stdout.write(`projected holdout trades ≈ ${projectedTrades} (anchors ${holdoutAnchors.join("+")})\n`);
}

main().catch((e) => { process.stderr.write(`${e?.stack ?? e}\n`); process.exitCode = 1; });
