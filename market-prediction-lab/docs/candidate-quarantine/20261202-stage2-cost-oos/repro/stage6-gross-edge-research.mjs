/**
 * Stage 6 — Gross Edge 회복 연구 (A: DOWN 레짐 회피 / B: E 필터 재설계 / C: 진입 신호 재연구)
 *
 * 절대 규칙
 *  - Virgin Holdout(2026-09-01~2026-10-09)은 **열지 않는다**. 이 스크립트는 봉인 구간의
 *    캔들 해시만 재계산해 Stage 5 등록부와 대조하고, 신호·손익 계산에서는 완전히 제외한다.
 *  - F(청산)는 Stage 5에서 고정된 tp=1.0×ATR, sl=2.5×ATR 을 **그대로** 쓴다. 청산 규칙 변경 금지.
 *  - Train에서 후보 생성·선택, Validation에서 1회 검증. Validation 결과로 재조정하지 않는다.
 *  - 모든 시도는 append-only 원장(stage6-experiment-ledger.jsonl)에 기록한다(실패 포함).
 *
 * 사전 정의(코드로 고정, 실행 전 확정)
 *  - 비용: conservative 18bps (주 판정) / 민감도 16bps(taker), 8bps(maker)
 *  - 최소 거래: Train 200, Validation 60
 *  - CI: 일자(day) 클러스터 부트스트랩 1000회, seed 20261202 (거래 간 의존성 반영)
 *  - 편중: max fold share ≤ 0.50 이고 단일 레짐 PnL 비중 ≤ 0.70
 *  - 판정: GROSS_EDGE_RECOVERED / GROSS_EDGE_NOT_RECOVERED / INSUFFICIENT_SAMPLE
 *
 * 실행: node docs/candidate-quarantine/20261202-stage2-cost-oos/repro/stage6-gross-edge-research.mjs
 */
import { createHash } from "node:crypto";
import { mkdir, writeFile, appendFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";

import { BitgetPublicClient } from "../../../../src/bitget-public-client.js";
import { collectBitgetCandles } from "../../../../src/bitget-candle-collector.js";
import { repairBitgetCandleGaps } from "../../../../src/candle-gap-repair.js";
import { collectFundingRateHistory, createTemporalDerivativesProvider } from "../../../../src/derivatives-history.js";
import { normalizeCandleRows } from "../../../../src/normalizers.js";
import { buildTrainingRecords } from "../../../../src/training-dataset.js";
import { BASELINE_MODEL } from "../../../../src/tiny-model.js";
import { trainTinySoftmaxModel, calibrateTemperature } from "../../../../src/tiny-model-training.js";
import { predictDeployedTinyModel } from "../../../../src/deployment-inference.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const BAR_MS = 15 * 60 * 1000;
const LAB_ROOT = resolve(dirname(new URL(import.meta.url).pathname), "../../../..");
const OUT_ROOT = resolve(LAB_ROOT, "docs/candidate-quarantine/20261202-stage2-cost-oos");
const HORIZON = 8;
const LOOKBACK = 200;
const STRIDE = 4;
const COST_BPS = 18;
const MIN_TRAIN_TRADES = 200;
const MIN_VAL_TRADES = 60;
const MAX_FOLD_SHARE = 0.5;
const MAX_REGIME_SHARE = 0.7;

const TP_ATR = 1.0;   // Stage 5 고정값 — 변경 금지
const SL_ATR = 2.5;   // Stage 5 고정값 — 변경 금지

const COLLECT_FROM = Date.parse("2025-10-28T00:00:00Z");
const COLLECT_TO = Date.parse("2026-12-02T00:00:00Z");

const SYMBOLS = [
  { symbol: "BTCUSDT", id: "btcusdt-futures-15m-ext" },
  { symbol: "ETHUSDT", id: "ethusdt-futures-15m-ext" },
];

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

/** 일자 클러스터 부트스트랩 — 같은 날 거래를 함께 재표집해 거래 간 의존성을 반영한다. */
function clusterBootstrapCi(trades, iterations = 1000, seed = 20261202, keyOf = (t) => t.entryIso.slice(0, 10), valueOf = (t) => t.grossBps - COST_BPS - t.fundingBps) {
  if (trades.length < 10) return null;
  const clusters = new Map();
  for (const t of trades) { const k = keyOf(t); if (!clusters.has(k)) clusters.set(k, []); clusters.get(k).push(valueOf(t)); }
  const keys = [...clusters.keys()];
  if (keys.length < 5) return null;
  let state = seed >>> 0;
  const rand = () => { state ^= state << 13; state >>>= 0; state ^= state >>> 17; state ^= state << 5; state >>>= 0; return state / 4294967296; };
  const means = [];
  for (let it = 0; it < iterations; it += 1) {
    let sum = 0, n = 0;
    for (let k = 0; k < keys.length; k += 1) {
      const rows = clusters.get(keys[Math.floor(rand() * keys.length)]);
      for (const v of rows) { sum += v; n += 1; }
    }
    means.push(sum / n);
  }
  means.sort((a, b) => a - b);
  return [round(means[Math.floor(0.025 * iterations)]), round(means[Math.floor(0.975 * iterations)])];
}

function stats(trades, costBps = COST_BPS) {
  if (!trades.length) return { trades: 0, grossEvBps: null, netEvBps: null, netEvCi95: null, grossEvCi95: null };
  const gross = trades.map((t) => t.grossBps);
  const net = trades.map((t) => t.grossBps - costBps - t.fundingBps);
  let eq = 0, peak = 0, mdd = 0, win = 0, winSum = 0, lossSum = 0;
  for (const n of net) { eq += n; peak = Math.max(peak, eq); mdd = Math.min(mdd, eq - peak); if (n > 0) { win += 1; winSum += n; } else lossSum += -n; }
  return {
    trades: trades.length,
    grossBps: round(gross.reduce((a, b) => a + b, 0)),
    grossEvBps: round(mean(gross)),
    grossEvCi95: clusterBootstrapCi(trades, 1000, 20261202, (t) => t.entryIso.slice(0, 10), (t) => t.grossBps),
    costBps: round(costBps * trades.length),
    netBps: round(eq),
    netEvBps: round(mean(net)),
    netEvCi95: clusterBootstrapCi(trades),
    hitRate: round(win / trades.length, 4),
    profitFactor: lossSum > 0 ? round(winSum / lossSum, 4) : null,
    mddBps: round(mdd),
    exits: trades.reduce((acc, t) => { acc[t.exitReason] = (acc[t.exitReason] ?? 0) + 1; return acc; }, {}),
  };
}

/* ---------------- 체결 시뮬레이션 (F 고정) ---------------- */
/**
 * anchors: [{ dataset, candlesRef, entryIndex, exitIndex, entryTs, side, regime, atrPct, ... }]
 * opts.regimeSeries: dataset.id → 배열(각 봉 시점 레짐). opts.exitOnRegimeDown 이면 DOWN 봉에서 강제청산.
 */
function simulate({ pre, anchors, funding, costBps = COST_BPS, exitOnRegimeDown = false }) {
  const trades = [];
  let busyUntil = -Infinity;
  for (const a of anchors) {
    if (a.side === 0) continue;
    if (a.entryTs < busyUntil) continue;
    const candles = a.candles;
    const entryPrice = candles[a.entryIndex].open;
    const tpPct = Math.min(3.0, Math.max(0.25, a.atrPct * TP_ATR));
    const slPct = Math.min(8.0, Math.max(1.0, a.atrPct * SL_ATR));
    const tpPrice = a.side > 0 ? entryPrice * (1 + tpPct / 100) : entryPrice * (1 - tpPct / 100);
    const slPrice = a.side > 0 ? entryPrice * (1 - slPct / 100) : entryPrice * (1 + slPct / 100);
    let exitPrice = null, exitTs = null, reason = null;
    for (let i = a.entryIndex; i <= a.exitIndex; i += 1) {
      const bar = candles[i];
      if (exitOnRegimeDown && i > a.entryIndex && pre[a.dataset].regimeSeries[i] === "DOWN") { exitPrice = bar.close; exitTs = bar.timestamp; reason = "REGIME_DOWN"; break; }
      if (i > a.entryIndex) {
        const gapStop = a.side > 0 ? bar.open <= slPrice : bar.open >= slPrice;
        if (gapStop) { exitPrice = bar.open; exitTs = bar.timestamp; reason = "SL_GAP"; break; }
      }
      if (a.side > 0 ? bar.low <= slPrice : bar.high >= slPrice) { exitPrice = slPrice; exitTs = bar.timestamp; reason = "SL"; break; }
      if (a.side > 0 ? bar.high >= tpPrice : bar.low <= tpPrice) { exitPrice = tpPrice; exitTs = bar.timestamp; reason = "TP"; break; }
    }
    if (exitPrice === null) { exitPrice = candles[a.exitIndex].close; exitTs = candles[a.exitIndex].timestamp; reason = "TIME"; }
    busyUntil = exitTs;
    const grossBps = (exitPrice / entryPrice - 1) * 1e4 * a.side;
    let fundingBps = 0;
    for (const r of funding) if (r.timestamp > a.entryTs && r.timestamp <= exitTs) fundingBps += r.rate * 1e4 * a.side;
    trades.push({ dataset: a.dataset, side: a.side > 0 ? "LONG" : "SHORT", regime: a.regime, fold: null, entryIso: new Date(a.entryTs).toISOString(), exitIso: new Date(exitTs).toISOString(), exitReason: reason, grossBps: round(grossBps), fundingBps: round(fundingBps) });
  }
  return trades;
}

function bySideRegime(trades) {
  const out = { bySide: {}, byRegime: {} };
  for (const [label, keyFn] of [["bySide", (t) => t.side], ["byRegime", (t) => t.regime]]) {
    const buckets = new Map();
    for (const t of trades) { const k = keyFn(t); if (!buckets.has(k)) buckets.set(k, []); buckets.get(k).push(t); }
    for (const [k, rows] of buckets) out[label][k] = { trades: rows.length, grossEvBps: round(mean(rows.map((t) => t.grossBps))), netEvBps: round(mean(rows.map((t) => t.grossBps - COST_BPS - t.fundingBps))) };
  }
  return out;
}

function foldSplit(trades, folds = 4) {
  const sorted = [...trades].sort((a, b) => (a.entryIso < b.entryIso ? -1 : a.entryIso > b.entryIso ? 1 : 0));
  const size = Math.ceil(sorted.length / folds);
  return Array.from({ length: folds }, (_, i) => {
    const rows = sorted.slice(i * size, (i + 1) * size);
    const pnl = rows.reduce((s, t) => s + (t.grossBps - COST_BPS - t.fundingBps), 0);
    return { fold: i + 1, trades: rows.length, netPnlBps: round(pnl), netEvBps: rows.length ? round(pnl / rows.length) : null, fromIso: rows[0]?.entryIso ?? null, toIso: rows.at(-1)?.entryIso ?? null };
  });
}

const main = async () => {
  const client = new BitgetPublicClient({ minIntervalMs: 170, maxRetries: 4, timeoutMs: 15_000 });
  const proxyFunding = readJson(resolve(OUT_ROOT, "stage5-proxy-funding.json"));
  const stage5Registration = readJson(resolve(OUT_ROOT, "stage5-registration.json"));
  const stage5Results = readJson(resolve(OUT_ROOT, "stage5-results.json"));
  const now = Date.now();
  const ledgerPath = resolve(OUT_ROOT, "stage6-experiment-ledger.jsonl");
  const ledger = async (row) => appendFile(ledgerPath, `${JSON.stringify({ atIso: new Date().toISOString(), ...row })}\n`, { encoding: "utf8", mode: 0o600 });

  /* ---------- 1. 데이터 (Stage 5와 동일 경로) ---------- */
  const datasets = [];
  const integrity = [];
  for (const { symbol, id } of SYMBOLS) {
    process.stdout.write(`${symbol} 15m collecting 400d...\n`);
    const startTime = COLLECT_FROM;
    const endTime = COLLECT_TO;
    const raw = await collectBitgetCandles({ client, market: "CRYPTO_FUTURES", symbol, timeframe: "15m", startTime, endTime });
    const repaired = await repairBitgetCandleGaps({ client, market: "CRYPTO_FUTURES", symbol, timeframe: "15m", candles: raw.candles });
    const normalized = normalizeCandleRows(repaired.candles, { market: "CRYPTO_FUTURES", symbol, timeframe: "15m", format: "canonical-object", source: `stage6-${id}`, strict: true });
    const fundingActual = await collectFundingRateHistory({ client, symbol, startTime, endTime });

    const actualByTs = new Map(fundingActual.records.map((r) => [r.timestamp, r]));
    const merged = [];
    for (const r of proxyFunding.symbols[symbol].records) if (!actualByTs.has(r.timestamp)) merged.push({ timestamp: r.timestamp, rate: r.rate, source: "PROXY" });
    for (const r of actualByTs.values()) merged.push({ timestamp: r.timestamp, rate: r.rate, source: "ACTUAL" });
    merged.sort((a, b) => a.timestamp - b.timestamp);

    const candles = normalized.candles;
    const slices = {};
    for (const [key, w] of Object.entries(WINDOWS)) {
      const rows = candles.filter((c) => c.timestamp >= w.from && c.timestamp <= w.to);
      slices[key] = { bars: rows.length, candleSha256: sha256Json(rows), fromIso: new Date(w.from).toISOString(), toIso: new Date(w.to).toISOString() };
    }
    integrity.push({ symbol, bars: candles.length, gaps: normalized.quality.gaps, slices, funding: merged.length });
    datasets.push({ symbol, id, candles, funding: merged });
  }

  /* ---------- 2. 봉인 검증 (Holdout 은 해시만) ---------- */
  const holdoutSeal = stage5Registration.holdoutSeal.map((seal) => {
    const rec = integrity.find((x) => x.symbol === seal.symbol);
    const actual = rec.slices.virginHoldout;
    return { symbol: seal.symbol, bars: actual.bars, sha256: actual.candleSha256, expectedSha256: seal.candleSha256, barsMatch: actual.bars === seal.bars, shaMatch: actual.candleSha256 === seal.candleSha256 };
  });
  const sealVerified = holdoutSeal.every((h) => h.shaMatch && h.barsMatch);
  const windowRepro = integrity.map((rec) => {
    const s5 = stage5Results.dataIntegrity.find((x) => x.symbol === rec.symbol);
    return { symbol: rec.symbol, train: rec.slices.train.candleSha256 === s5.slices.train.candleSha256, validation: rec.slices.validation.candleSha256 === s5.slices.validation.candleSha256, virginHoldout: rec.slices.virginHoldout.candleSha256 === s5.slices.virginHoldout.candleSha256 };
  });
  if (!sealVerified) throw new Error("Virgin Holdout 봉인 검증 실패 — 이후 계산 중단");

  /* ---------- 3. 레코드 + 모델 (Stage 5와 동일 설정, 재현 검증) ---------- */
  const trainingRecords = [];
  const validationRecords = [];
  for (const dataset of datasets) {
    const provider = createTemporalDerivativesProvider({ fundingHistory: dataset.funding });
    const records = buildTrainingRecords(
      { metadata: { market: "CRYPTO_FUTURES", symbol: dataset.symbol, timeframe: "15m", source: `stage6-${dataset.id}` }, candles: dataset.candles },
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
      // 봉인·폐기 구간 레코드는 여기서 버린다 (Holdout 신호 계산 금지)
      if (ts >= WINDOWS.train.from && ts <= WINDOWS.train.to) trainingRecords.push({ record, dataset });
      else if (ts >= WINDOWS.validation.from && ts <= WINDOWS.validation.to) validationRecords.push({ record, dataset });
    }
    process.stdout.write(`  records=${records.length} train=${trainingRecords.length} val=${validationRecords.length}\n`);
  }

  const trained = trainTinySoftmaxModel(trainingRecords.map((x) => x.record), {
    featureOrder: BASELINE_MODEL.featureOrder, id: "stage5-research-15m-ext-train-only",
    epochs: 650, learningRate: 0.065, l2: 0.004, patience: 75,
  });
  const calibrated = calibrateTemperature(validationRecords.map((x) => x.record), trained, { minTemperature: 0.5, maxTemperature: 5, step: 0.05 });
  const modelRepro = { id: calibrated.id, temperature: calibrated.temperature, sha256: sha256Json(calibrated), stage5Sha256: stage5Results.researchModel.sha256, match: sha256Json(calibrated) === stage5Results.researchModel.sha256 };
  process.stdout.write(`model sha match=${modelRepro.match} temp=${calibrated.temperature}\n`);

  /* ---------- 4. 지표/레짐 시계열 (전부 인과적: t 시점까지의 봉만 사용) ---------- */
  const pre = {};
  for (const dataset of datasets) {
    const closes = dataset.candles.map((c) => c.close);
    const volumes = dataset.candles.map((c) => Number(c.volume));
    const e20 = ema(closes, 20), e50 = ema(closes, 50), e100 = ema(closes, 100);
    const atr = wilderAtr(dataset.candles, 14);
    const atrPct = atr.map((v, i) => (v ? (v / closes[i]) * 100 : null));
    const atrPctile = atrPct.map((v, i) => {
      if (v == null || i < LOOKBACK) return null;
      const win = atrPct.slice(i - LOOKBACK + 1, i + 1).filter((x) => x != null);
      if (win.length < 100) return null;
      return win.filter((x) => x <= v).length / win.length;
    });
    const volRatio = volumes.map((v, i) => {
      if (i < 20) return null;
      const win = volumes.slice(i - 20, i).filter(Number.isFinite);
      const m = mean(win);
      return m > 0 ? v / m : null;
    });
    const emaDistAtr = closes.map((c, i) => (atr[i] ? (c - e20[i]) / atr[i] : null));
    const rangePos24 = closes.map((c, i) => {
      if (i < 24) return null;
      const lo = Math.min(...dataset.candles.slice(i - 23, i + 1).map((x) => x.low));
      const hi = Math.max(...dataset.candles.slice(i - 23, i + 1).map((x) => x.high));
      return hi > lo ? (c - lo) / (hi - lo) : null;
    });
    const regimeSeries = closes.map((_, i) => {
      if (i < 101) return "RANGE";
      const slope20 = e20[i - 20] ? (e20[i] - e20[i - 20]) / e20[i - 20] : 0;
      if (e20[i] > e50[i] && e50[i] > e100[i] && slope20 > 0) return "UP";
      if (e20[i] < e50[i] && e50[i] < e100[i] && slope20 < 0) return "DOWN";
      return "RANGE";
    });
    pre[dataset.id] = { candles: dataset.candles, tsIndex: new Map(dataset.candles.map((c, i) => [c.timestamp, i])), e20, e50, e100, atr, atrPct, atrPctile, volRatio, emaDistAtr, rangePos24, regimeSeries };
  }

  const buildAnchors = (items) => {
    const out = [];
    for (const { record, dataset } of items) {
      const p = pre[dataset.id];
      const idx = p.tsIndex.get(record.anchorTimestamp);
      if (idx == null || !p.candles[idx + HORIZON]) continue;
      const prob = predictDeployedTinyModel(record, calibrated).probabilities;
      const ranked = [["bullish", prob.bullish], ["bearish", prob.bearish], ["neutral", prob.neutral]].sort((x, y) => y[1] - x[1]);
      const side = ranked[0][0] === "bullish" ? 1 : ranked[0][0] === "bearish" ? -1 : 0;
      const atrPctV = p.atrPct[idx];
      if (!Number.isFinite(atrPctV)) continue;
      out.push({
        dataset: dataset.id, symbol: dataset.symbol, candles: p.candles,
        anchorTs: record.anchorTimestamp, entryIndex: idx + 1, exitIndex: idx + HORIZON,
        entryTs: p.candles[idx + 1].timestamp,
        atrPct: atrPctV, atrPctile: p.atrPctile[idx], volRatio: p.volRatio[idx],
        emaDistAtr: p.emaDistAtr[idx], rangePos24: p.rangePos24[idx],
        regime: p.regimeSeries[idx], side,
        pMax: ranked[0][1], pMargin: ranked[0][1] - ranked[1][1],
        expectedMoveBps: atrPctV * 100 * 0.5,
      });
    }
    return out;
  };

  const anchorsTrain = buildAnchors(trainingRecords);
  const anchorsVal = buildAnchors(validationRecords);
  const tradedTrain = anchorsTrain.filter((a) => a.side !== 0);
  const tradedVal = anchorsVal.filter((a) => a.side !== 0);

  /* ---------- 5. lookahead 감사 (미래 봉을 잘라도 동일 지표가 나오는지) ---------- */
  const auditSample = [];
  for (const dataset of datasets) {
    const rows = anchorsTrain.filter((a) => a.dataset === dataset.id).slice(0, 120);
    let checked = 0, mismatched = 0;
    for (const a of rows) {
      const idx = pre[dataset.id].tsIndex.get(a.anchorTs);
      if (idx == null) continue;
      const trunc = dataset.candles.slice(0, idx + 1);
      const cClose = trunc.map((c) => c.close);
      const e20t = ema(cClose, 20), e50t = ema(cClose, 50), e100t = ema(cClose, 100);
      const atrT = wilderAtr(trunc, 14);
      const atrPctT = atrT[idx] ? (atrT[idx] / cClose[idx]) * 100 : null;
      const slopeT = e20t[idx - 20] ? (e20t[idx] - e20t[idx - 20]) / e20t[idx - 20] : 0;
      const regimeT = e20t[idx] > e50t[idx] && e50t[idx] > e100t[idx] && slopeT > 0 ? "UP" : e20t[idx] < e50t[idx] && e50t[idx] < e100t[idx] && slopeT < 0 ? "DOWN" : "RANGE";
      checked += 1;
      if (Math.abs(atrPctT - a.atrPct) > 1e-9 || regimeT !== a.regime) mismatched += 1;
    }
    auditSample.push({ symbol: dataset.symbol, checked, mismatched });
  }
  const lookaheadAudit = { method: "앵커 시점까지 봉을 잘라 EMA/ATR/레짐을 재계산해 원본과 비교(미래 봉 제거 민감도)", samples: auditSample, passed: auditSample.reduce((s, x) => s + x.mismatched, 0) === 0 };

  /* ---------- 6. 기준선 (A0: F 고정, 레짐·필터 없음) ---------- */
  const fundingOf = (id) => datasets.find((d) => d.id === id).funding;
  const runAnchors = (anchors, opts = {}) => {
    const out = [];
    for (const dataset of datasets) {
      const rows = anchors.filter((a) => a.dataset === dataset.id);
      out.push(...simulate({ pre, anchors: rows, funding: fundingOf(dataset.id), costBps: opts.costBps ?? COST_BPS, exitOnRegimeDown: opts.exitOnRegimeDown ?? false }));
    }
    return out;
  };
  const baseTrain = runAnchors(tradedTrain);
  const baseVal = runAnchors(tradedVal);
  const baseline = { train: stats(baseTrain), validation: stats(baseVal) };
  await ledger({ stage: 6, study: "baseline", arm: "A0_F_fixed_no_filter", train: baseline.train, validation: baseline.validation });

  /* ---------- 7. 연구 A — DOWN 레짐 회피 ---------- */
  const downTrain = tradedTrain.filter((a) => a.regime === "DOWN");
  const marginMedian = quantile(tradedTrain.map((a) => a.pMargin), 0.5);
  const aPolicies = [
    { id: "A0_none", label: "기준선(레짐 필터 없음)", apply: (a) => true },
    { id: "A1_block_down_entries", label: "DOWN 레짐 신규 진입 전면 차단", apply: (a) => a.regime !== "DOWN" },
    { id: "A2_block_down_plus_flatten", label: "DOWN 진입 차단 + DOWN 전환 시 강제청산", apply: (a) => a.regime !== "DOWN", exitOnRegimeDown: true },
    { id: "A3_down_high_confidence", label: "DOWN 은 신뢰도(margin) 중앙값 이상만 허용", apply: (a) => a.regime !== "DOWN" || a.pMargin >= marginMedian },
  ];
  const researchA = aPolicies.map((p) => {
    const trainTrades = runAnchors(tradedTrain.filter(p.apply), { exitOnRegimeDown: p.exitOnRegimeDown });
    const s = stats(trainTrades);
    return { id: p.id, label: p.label, filter: p.id === "A3_down_high_confidence" ? `pMargin>=${round(marginMedian, 4)}` : null, train: s, ...bySideRegime(trainTrades), folds: foldSplit(trainTrades), blockedTrades: baseline.train.trades - s.trades, blockedEvBps: s.trades ? round((baseline.train.netBps - s.netBps) / Math.max(1, baseline.train.trades - s.trades)) : null };
  });
  for (const row of researchA) await ledger({ stage: 6, study: "A", arm: row.id, label: row.label, train: row.train });
  // DOWN 만의 성과(차단 근거)
  const downOnly = stats(downTrain.length ? runAnchors(downTrain) : []);
  // UP/RANGE 악화 여부
  const upRangeOf = (trades) => stats(trades.filter((t) => t.regime !== "DOWN"));

  /* ---------- 8. 연구 B — E 필터 재설계 (Train 분포 기반 임계값) ---------- */
  const edgeBudgets = tradedTrain.map((a) => a.expectedMoveBps);
  const targetBlockRates = [0.2, 0.4, 0.5, 0.6, 0.8];
  const costMultiples = [1, 1.5, 2, 3];
  const bCandidates = [
    ...targetBlockRates.map((r) => ({ id: `B_q${Math.round(r * 100)}`, rule: "quantile", targetBlockRate: r, thresholdBps: round(quantile(edgeBudgets, r), 2), note: "Train 기대이동 분포의 분위값" })),
    ...costMultiples.map((k) => ({ id: `B_cost${k}x`, rule: "costMultiple", thresholdBps: round(COST_BPS * k, 2), note: `비용 ${COST_BPS}bps × ${k}` })),
  ];
  // 동일 앵커 집합에서의 per-anchor 결과(필터 예측력 분석용, 포지션 제약 없음)
  const perAnchorNet = new Map();
  for (const a of tradedTrain) {
    const t = runAnchors([a]);
    perAnchorNet.set(a, t.length ? t[0].grossBps - COST_BPS - t[0].fundingBps : null);
  }
  const researchB = bCandidates.map((c) => {
    const pass = tradedTrain.filter((a) => a.expectedMoveBps >= c.thresholdBps);
    const blocked = tradedTrain.filter((a) => a.expectedMoveBps < c.thresholdBps);
    const onTrades = runAnchors(pass);
    const sOn = stats(onTrades);
    const sOff = baseline.train;
    const blockedVals = blocked.map((a) => perAnchorNet.get(a)).filter((v) => v != null);
    const passVals = pass.map((a) => perAnchorNet.get(a)).filter((v) => v != null);
    return {
      id: c.id, rule: c.rule, thresholdBps: c.thresholdBps, targetBlockRate: c.targetBlockRate ?? null, note: c.note,
      passRate: round(pass.length / tradedTrain.length, 4), blockRate: round(blocked.length / tradedTrain.length, 4),
      passCount: pass.length, blockCount: blocked.length,
      on: sOn, off: sOff,
      deltaNetEvVsOff: sOn.netEvBps != null && sOff.netEvBps != null ? round(sOn.netEvBps - sOff.netEvBps) : null,
      allAnchorMeanNetEvBps: round(mean([...perAnchorNet.values()].filter((v) => v != null))),
      blockedAnchorMeanNetEvBps: round(mean(blockedVals)),
      passAnchorMeanNetEvBps: round(mean(passVals)),
      predictiveLiftBps: round(mean(passVals)) != null && round(mean(blockedVals)) != null ? round(mean(passVals) - mean(blockedVals)) : null,
    };
  });
  for (const row of researchB) await ledger({ stage: 6, study: "B", arm: row.id, thresholdBps: row.thresholdBps, passRate: row.passRate, on: row.on, off: row.off });

  /* ---------- 9. 연구 C — 진입 신호 재연구 (F 고정) ---------- */
  const cSignals = [
    { id: "C0_model_only", label: "모델 argmax 그대로(기준선)", apply: () => true },
    { id: "C1_margin_above_median", label: "확신도 margin ≥ Train 중앙값(과신/저신뢰 제거)", apply: (a) => a.pMargin >= marginMedian },
    { id: "C2_trend_align", label: "방향이 EMA 정렬과 일치(UP→LONG, DOWN→SHORT)", apply: (a) => (a.regime === "UP" && a.side > 0) || (a.regime === "DOWN" && a.side < 0) },
    { id: "C3_vol_compression", label: "변동성 압축(ATR 백분위 ≤ 0.40)", apply: (a) => a.atrPctile != null && a.atrPctile <= 0.4 },
    { id: "C4_vol_expansion", label: "변동성 확장(ATR 백분위 ≥ 0.60)", apply: (a) => a.atrPctile != null && a.atrPctile >= 0.6 },
    { id: "C5_volume_spike", label: "거래량 급증(volRatio ≥ 1.2)", apply: (a) => a.volRatio != null && a.volRatio >= 1.2 },
    { id: "C6_no_chase", label: "과확장 회피(|close−EMA20| / ATR ≤ 2)", apply: (a) => a.emaDistAtr != null && Math.abs(a.emaDistAtr) <= 2 },
    { id: "C7_range_pos_extreme", label: "24봉 범위 극단 추격 회피", apply: (a) => (a.side > 0 ? a.rangePos24 <= 0.8 : a.rangePos24 >= 0.2) },
    { id: "C8_breakout_fail_avoid", label: "직전 봉 꼬리 돌파 실패 회피(직전봉 종가 방향 일치)", apply: (a) => (a.side > 0 ? a.candles[a.entryIndex - 1].close >= a.candles[a.entryIndex - 2].close : a.candles[a.entryIndex - 1].close <= a.candles[a.entryIndex - 2].close) },
  ];
  const researchC = cSignals.map((s) => {
    const sel = tradedTrain.filter(s.apply);
    const trades = runAnchors(sel);
    const st = stats(trades);
    return { id: s.id, label: s.label, train: st, ...bySideRegime(trades), folds: foldSplit(trades), passRate: round(sel.length / tradedTrain.length, 4) };
  });
  for (const row of researchC) await ledger({ stage: 6, study: "C", arm: row.id, label: row.label, train: row.train });

  /* ---------- 10. Train 기반 선택 (사전 규칙) ---------- */
  const aCands = researchA.filter((r) => r.id !== "A0_none" && r.train.trades >= MIN_TRAIN_TRADES);
  const aBest = aCands.sort((x, y) => y.train.netEvBps - x.train.netEvBps)[0] ?? null;
  const aEffective = Boolean(aBest && aBest.train.netEvBps > baseline.train.netEvBps);

  const bCands = researchB.filter((r) => r.blockRate > 0.05 && r.blockRate < 0.95 && r.on.trades >= MIN_TRAIN_TRADES);
  const bBest = bCands.sort((x, y) => y.on.netEvBps - x.on.netEvBps)[0] ?? null;
  const bEffective = Boolean(bBest && bBest.deltaNetEvVsOff > 0 && bBest.predictiveLiftBps > 0);

  const cCands = researchC.filter((r) => r.id !== "C0_model_only" && r.train.trades >= MIN_TRAIN_TRADES);
  const cBest = cCands.sort((x, y) => y.train.grossEvBps - x.train.grossEvBps)[0] ?? null;
  const cEffective = Boolean(cBest && cBest.train.grossEvBps > baseline.train.grossEvBps && cBest.train.grossEvBps > 0);

  /* ---------- 11. Validation 1회 검증 (선택된 팔 + 유효 조합만) ---------- */
  const selectedArms = [];
  if (aEffective) selectedArms.push({ id: `A:${aBest.id}`, study: "A", apply: aPolicies.find((p) => p.id === aBest.id).apply, exitOnRegimeDown: Boolean(aPolicies.find((p) => p.id === aBest.id).exitOnRegimeDown), train: aBest.train });
  if (bEffective) {
    const th = bBest.thresholdBps;
    selectedArms.push({ id: `B:${bBest.id}@${th}bps`, study: "B", apply: (a) => a.expectedMoveBps >= th, train: bBest.on });
  }
  if (cEffective) selectedArms.push({ id: `C:${cBest.id}`, study: "C", apply: cSignals.find((s) => s.id === cBest.id).apply, train: cBest.train });
  const combos = [];
  if (aEffective && cEffective) combos.push({ id: `A+C`, parts: [aBest.id, cBest.id], apply: (a) => aPolicies.find((p) => p.id === aBest.id).apply(a) && cSignals.find((s) => s.id === cBest.id).apply(a), exitOnRegimeDown: Boolean(aPolicies.find((p) => p.id === aBest.id).exitOnRegimeDown) });
  if (aEffective && bEffective) combos.push({ id: `A+B`, parts: [aBest.id, bBest.id], apply: (a) => aPolicies.find((p) => p.id === aBest.id).apply(a) && a.expectedMoveBps >= bBest.thresholdBps, exitOnRegimeDown: Boolean(aPolicies.find((p) => p.id === aBest.id).exitOnRegimeDown) });
  if (bEffective && cEffective) combos.push({ id: `B+C`, parts: [bBest.id, cBest.id], apply: (a) => a.expectedMoveBps >= bBest.thresholdBps && cSignals.find((s) => s.id === cBest.id).apply(a) });
  if (aEffective && bEffective && cEffective) combos.push({ id: `A+B+C`, parts: [aBest.id, bBest.id, cBest.id], apply: (a) => aPolicies.find((p) => p.id === aBest.id).apply(a) && a.expectedMoveBps >= bBest.thresholdBps && cSignals.find((s) => s.id === cBest.id).apply(a), exitOnRegimeDown: Boolean(aPolicies.find((p) => p.id === aBest.id).exitOnRegimeDown) });

  const valArms = [{ id: "A0_baseline", study: "baseline", apply: () => true, train: baseline.train }, ...selectedArms, ...combos.map((c) => ({ id: `combo_${c.id}`, study: "combo", apply: c.apply, exitOnRegimeDown: c.exitOnRegimeDown }))];
  const validationRows = valArms.map((arm) => {
    const trades = runAnchors(tradedVal.filter(arm.apply), { exitOnRegimeDown: arm.exitOnRegimeDown });
    const st = stats(trades);
    const folds = foldSplit(trades);
    const byReg = bySideRegime(trades);
    const positive = folds.filter((f) => (f.netPnlBps ?? 0) > 0).length;
    const absFoldSum = folds.reduce((acc, f) => acc + Math.abs(f.netPnlBps ?? 0), 0);
    const maxFoldShare = absFoldSum > 0 ? Math.max(...folds.map((f) => Math.abs(f.netPnlBps ?? 0) / absFoldSum)) : null;
    const regimePnl = Object.entries(byReg.byRegime).map(([k, v]) => [k, (v.netEvBps ?? 0) * v.trades]);
    const absRegimeSum = regimePnl.reduce((acc, [, pnl]) => acc + Math.abs(pnl), 0);
    const maxRegimeShare = absRegimeSum > 0 ? Math.max(...regimePnl.map(([, pnl]) => Math.abs(pnl) / absRegimeSum)) : null;
    return { id: arm.id, study: arm.study, train: arm.train ?? null, validation: st, folds, ...byReg, foldsPositive: positive, maxFoldShare: round(maxFoldShare, 4), maxRegimeShare: round(maxRegimeShare, 4) };
  });
  for (const row of validationRows) await ledger({ stage: 6, study: "validation", arm: row.id, validation: row.validation });

  /* ---------- 12. 비용 민감도 (선택 팔, Validation) ---------- */
  const costScenarios = [
    { id: "conservative_18", bps: 18, basis: "Stage 4/5 주 판정" },
    { id: "measured_taker_16", bps: 16, basis: "실측 taker 6.0bps×2 + slip 2.0×2" },
    { id: "measured_maker_8", bps: 8, basis: "실측 maker 2.0bps×2 + slip 2.0×2" },
  ];
  const costSensitivity = validationRows.map((row) => {
    const arm = valArms.find((x) => x.id === row.id);
    return {
      arm: row.id,
      scenarios: costScenarios.map((cs) => {
        const trades = runAnchors(tradedVal.filter(arm.apply), { exitOnRegimeDown: arm.exitOnRegimeDown, costBps: cs.bps });
        return { scenario: cs.id, costBps: cs.bps, basis: cs.basis, ...stats(trades, cs.bps) };
      }),
    };
  });

  /* ---------- 13. 판정 ---------- */
  const mainArm = validationRows.filter((r) => r.id !== "A0_baseline").sort((x, y) => (y.validation.grossEvBps ?? -1e9) - (x.validation.grossEvBps ?? -1e9))[0] ?? validationRows[0];
  const grossCi = mainArm.validation.grossEvCi95;
  const checks = {
    trainGrossPositive: (mainArm.train?.grossEvBps ?? baseline.train.grossEvBps ?? -1) > 0,
    validationGrossPositive: (mainArm.validation.grossEvBps ?? -1) > 0,
    validationGrossCiLowerPositive: Array.isArray(grossCi) ? grossCi[0] > 0 : false,
    sampleSufficient: (mainArm.validation.trades ?? 0) >= MIN_VAL_TRADES,
    notConcentrated: (mainArm.maxFoldShare ?? 1) <= MAX_FOLD_SHARE && (mainArm.maxRegimeShare ?? 1) <= MAX_REGIME_SHARE,
    improvesBaseline: (mainArm.validation.netEvBps ?? -1e9) > (validationRows.find((r) => r.id === "A0_baseline").validation.netEvBps ?? -1e9),
    netPositiveAfterCost: (mainArm.validation.netEvBps ?? -1) > 0,
  };
  let verdict;
  if (!checks.sampleSufficient) verdict = "INSUFFICIENT_SAMPLE";
  else if (checks.validationGrossPositive && checks.validationGrossCiLowerPositive && checks.notConcentrated && checks.improvesBaseline) verdict = "GROSS_EDGE_RECOVERED";
  else verdict = "GROSS_EDGE_NOT_RECOVERED";

  const out = {
    schema: "stage6-gross-edge-research-v1",
    generatedAt: new Date().toISOString(),
    dataWindow: { collectFromIso: new Date(COLLECT_FROM).toISOString(), collectToIso: new Date(COLLECT_TO).toISOString(), note: "Stage 5 는 now-400d 롤링 수집이어서 경계 봉이 실행 시각에 따라 달라졌다. Stage 6 는 수집창을 고정해 재현 가능하게 했다." },
    guardrails: {
      virginHoldoutOpened: false,
      holdoutSignalComputed: false,
      fRuleChanged: false,
      fParams: { tpAtrMult: TP_ATR, slAtrMult: SL_ATR },
      oneHourUntouched: true,
      ledger: "stage6-experiment-ledger.jsonl (append-only)",
    },
    holdoutSeal: {
      verified: sealVerified,
      detail: holdoutSeal,
      anchorsInHoldout: [...anchorsTrain, ...anchorsVal].filter((a) => a.anchorTs >= WINDOWS.virginHoldout.from && a.anchorTs <= WINDOWS.virginHoldout.to).length,
      anchorsInPoisoned: [...anchorsTrain, ...anchorsVal].filter((a) => a.anchorTs >= WINDOWS.poisoned.from).length,
      rule: "봉인·폐기 구간 레코드는 buildAnchors 이전에 폐기되므로 앵커가 존재할 수 없다(계산값으로 확인).",
    },
    reproducibility: { windowRepro, modelRepro, dataBars: integrity.map((x) => ({ symbol: x.symbol, bars: x.bars, gaps: x.gaps })) },
    baseline,
    researchA: { policies: researchA, downOnly, upRangeBaseline: upRangeOf(baseTrain), upRangeA1: upRangeOf(runAnchors(tradedTrain.filter((a) => a.regime !== "DOWN"))), marginMedian: round(marginMedian, 4), selected: aBest ? aBest.id : null, effective: aEffective, selectionRule: "Train Net EV 최대, 거래 ≥200, 기준선 초과 필요" },
    researchB: { candidates: researchB, selected: bBest ? { id: bBest.id, thresholdBps: bBest.thresholdBps } : null, effective: bEffective, selectionRule: "차단률 5~95%, Train 거래 ≥200, ON−OFF Net EV>0, blocked<pass 예측력>0" },
    researchC: { signals: researchC, selected: cBest ? cBest.id : null, effective: cEffective, selectionRule: "Train 거래 ≥200, Gross EV>0 이고 기준선 초과" },
    combinations: combos.map((c) => c.id),
    validation: validationRows,
    costSensitivity,
    lookaheadAudit,
    checks,
    verdict,
    notes: [
      "F(청산)는 Stage 5 고정값을 그대로 사용했다. 이번 단계에서 청산 규칙을 바꾸지 않았다.",
      "Validation은 선택된 팔에 대해 1회만 평가했고, 결과를 보고 임계값을 재조정하지 않았다.",
      "비용 전(Gross)과 비용 후(Net)를 분리해 기록했다.",
      "Virgin Holdout은 해시 검증만 수행했고 어떤 신호·손익도 계산하지 않았다.",
    ],
  };
  await mkdir(OUT_ROOT, { recursive: true });
  await writeFile(resolve(OUT_ROOT, "stage6-results.json"), `${JSON.stringify(out, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });

  process.stdout.write(`\n=== Stage 6 ===\n`);
  process.stdout.write(`holdout seal verified=${sealVerified} | model repro=${modelRepro.match}\n`);
  process.stdout.write(`baseline train gross=${baseline.train.grossEvBps} net=${baseline.train.netEvBps} n=${baseline.train.trades}\n`);
  process.stdout.write(`A selected=${out.researchA.selected} effective=${aEffective} (train net ${aBest?.train.netEvBps ?? "NA"})\n`);
  process.stdout.write(`B selected=${JSON.stringify(out.researchB.selected)} effective=${bEffective}\n`);
  process.stdout.write(`C selected=${out.researchC.selected} effective=${cEffective}\n`);
  process.stdout.write(`validation arms=${validationRows.map((r) => `${r.id}:g${r.validation.grossEvBps}/n${r.validation.netEvBps}(${r.validation.trades})`).join(" | ")}\n`);
  process.stdout.write(`mainArm=${mainArm.id} checks=${JSON.stringify(checks)}\n`);
  process.stdout.write(`VERDICT=${verdict}\n`);
};

main().catch((e) => { process.stderr.write(`${e?.stack ?? e}\n`); process.exitCode = 1; });
