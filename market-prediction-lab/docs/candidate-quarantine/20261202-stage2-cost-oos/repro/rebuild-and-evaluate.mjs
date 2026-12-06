/**
 * Stage 2 — 거래비용 반영 OOS 검증 (연구·검증 전용, 승격/배포 아님)
 *
 * 원칙
 *  - 기존 원본 아티팩트는 읽기만 한다(docs/*, docs/candidate-models*).
 *  - 산출물은 이 후보 격리 디렉터리(docs/candidate-quarantine/...)에만 쓴다.
 *  - 데이터는 Bitget "공개" 캔들/펀딩 엔드포인트만 사용한다(계정·주문 API 미사용).
 *  - 재구성 데이터가 원본 suite 아티팩트의 candleSha256/fundingSha256/split 과
 *    일치할 때만 "동일 구간·동일 데이터"라고 주장한다. 불일치면 UNVERIFIABLE.
 *
 * 실행:
 *   cd market-prediction-lab
 *   node docs/candidate-quarantine/20261202-stage2-cost-oos/repro/rebuild-and-evaluate.mjs
 */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";

import { BitgetPublicClient } from "../../../../src/bitget-public-client.js";
import { collectBitgetCandles } from "../../../../src/bitget-candle-collector.js";
import { repairBitgetCandleGaps } from "../../../../src/candle-gap-repair.js";
import { collectFundingRateHistory, createTemporalDerivativesProvider, summarizeTemporalCoverage } from "../../../../src/derivatives-history.js";
import { normalizeCandleRows } from "../../../../src/normalizers.js";
import { buildTrainingRecords } from "../../../../src/training-dataset.js";
import { walkForwardSplit } from "../../../../src/walk-forward.js";
import { evaluateTinyModel } from "../../../../src/tiny-model-training.js";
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
const sha256File = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

async function writeJsonl(path, rows) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, rows.map((row) => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : ""), { encoding: "utf8", mode: 0o600 });
}

function metricSummary(metrics) {
  return {
    sampleCount: metrics.sampleCount,
    accuracy: metrics.accuracy,
    balancedAccuracy: metrics.balancedAccuracy,
    macroF1: metrics.macroF1,
    logLoss: metrics.logLoss,
    brier: metrics.brier,
    expectedCalibrationError: metrics.expectedCalibrationError,
  };
}

/** 원본 suite 와 동일한 경로로 데이터셋을 재구성한다(코드 경로 복제, 결과는 격리 경로). */
async function rebuildDataset({ client, spec, suiteEndTime }) {
  const startTime = suiteEndTime - spec.days * DAY_MS;
  const raw = await collectBitgetCandles({
    client,
    market: "CRYPTO_FUTURES",
    symbol: spec.symbol,
    timeframe: spec.timeframe,
    startTime,
    endTime: suiteEndTime,
  });
  const repaired = await repairBitgetCandleGaps({
    client,
    market: "CRYPTO_FUTURES",
    symbol: spec.symbol,
    timeframe: spec.timeframe,
    candles: raw.candles,
  });
  const normalized = normalizeCandleRows(repaired.candles, {
    market: "CRYPTO_FUTURES",
    symbol: spec.symbol,
    timeframe: spec.timeframe,
    format: "canonical-object",
    source: `bitget-public-derivatives-suite-${spec.id}`,
    strict: true,
  });
  const funding = await collectFundingRateHistory({
    client,
    symbol: spec.symbol,
    startTime: startTime - 12 * 60 * 60 * 1000,
    endTime: suiteEndTime,
  });
  const provider = createTemporalDerivativesProvider({ fundingHistory: funding.records });
  const records = buildTrainingRecords(normalized, {
    lookback: spec.lookback,
    horizon: spec.horizon,
    stride: spec.stride,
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
      const sentimentScore = Math.max(-1, Math.min(1, (0.5 - pos) * 2));
      return { benchmarkReturn: ret1, sentimentScore };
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
  const coverage = summarizeTemporalCoverage(records);
  const split = walkForwardSplit(records, { trainRatio: 0.7, validationRatio: 0.15 });
  return {
    spec,
    candles: normalized.candles,
    funding: funding.records,
    records,
    coverage,
    split,
    summary: {
      id: spec.id,
      candleCount: normalized.candles.length,
      fundingRecords: funding.records.length,
      fundingCoverage: coverage.fundingCoverage,
      openInterestCoverage: coverage.openInterestCoverage,
      longShortCoverage: coverage.longShortCoverage,
      gaps: normalized.quality.gaps,
      quality: normalized.quality.status,
      records: records.length,
      split: split.report,
      candleSha256: sha256Json(normalized.candles),
      fundingSha256: sha256Json(funding.records),
    },
  };
}

/* ---------------- 비용 모델 ---------------- */

const COST_SCENARIOS = Object.freeze({
  // ① 선언된 비용 테이블(가정값). docs/research-loop/costs.json cost-model-v1
  assumed_costsjson: Object.freeze({ feeBpsPerSide: 4.5, slippageBpsPerSide: 1.5, basis: "ASSUMED: docs/research-loop/costs.json roundTripBps 12 (4.5 fee + 1.5 slip per side + 1 funding/RT)" }),
  // ② BTC Grid Paper Forward 실측 체결 수수료(동일 거래소·동일 상품). maker 2.0bps
  measured_maker: Object.freeze({ feeBpsPerSide: 2.0, slippageBpsPerSide: 2.0, basis: "MEASURED: BTC Grid fills 198 maker fills fee = 2.000bps (feeSource ESTIMATED 모델값), slippage 2.0bps 가정" }),
  // ③ 실측 taker 6.0bps (시장가 진입/청산 가정)
  measured_taker: Object.freeze({ feeBpsPerSide: 6.0, slippageBpsPerSide: 2.0, basis: "MEASURED: BTC Grid fills 19 taker fills fee = 6.000bps, slippage 2.0bps 가정" }),
});

/** 보유 구간 내 실제 펀딩 정산만 합산한다(entry < settlement <= exit). LONG은 rate>0 이면 지불. */
function fundingCostBps({ fundingRecords, entryTs, exitTs, side }) {
  let sum = 0;
  let count = 0;
  for (const record of fundingRecords) {
    const ts = record.timestamp ?? record.ts;
    if (!(ts > entryTs && ts <= exitTs)) continue;
    const rate = Number(record.rate ?? record.fundingRate);
    if (!Number.isFinite(rate)) continue;
    sum += rate * 1e4;
    count += 1;
  }
  // LONG: 양수 펀딩 지불(+), 음수 수취(-). SHORT: 반대.
  const sign = side === "long" ? 1 : -1;
  return { fundingBps: sum * sign, settlements: count, missing: count === 0 ? "NO_SETTLEMENT_IN_WINDOW" : null };
}

function simulate({ records, probabilities, fundingRecords, scenario, horizon, timeframe }) {
  const fees = scenario.feeBpsPerSide * 2;
  const slippage = scenario.slippageBpsPerSide * 2;
  const trades = [];
  let noTrade = 0;
  for (const record of records) {
    const p = probabilities.get(record.id);
    if (!p) continue;
    const ranked = [["bullish", p.bullish], ["bearish", p.bearish], ["neutral", p.neutral]].sort((a, b) => b[1] - a[1]);
    const predicted = ranked[0][0];
    if (predicted === "neutral") { noTrade += 1; continue; }
    const side = predicted === "bullish" ? "long" : "short";
    const grossBps = record.label.return * 1e4 * (side === "long" ? 1 : -1);
    const { fundingBps, settlements, missing } = fundingCostBps({
      fundingRecords,
      entryTs: record.anchorTimestamp,
      exitTs: record.futureEndTimestamp,
      side,
    });
    const netBps = grossBps - fees - slippage - fundingBps;
    trades.push({
      dataset: record.symbol,
      timeframe,
      anchorTimestamp: record.anchorTimestamp,
      anchorIso: new Date(record.anchorTimestamp).toISOString(),
      exitIso: new Date(record.futureEndTimestamp).toISOString(),
      side,
      predicted,
      probability: Number(p[predicted].toFixed(6)),
      labelDirection: record.label.direction,
      grossBps: Number(grossBps.toFixed(2)),
      feeBps: Number(fees.toFixed(2)),
      slippageBps: Number(slippage.toFixed(2)),
      fundingBps: Number(fundingBps.toFixed(2)),
      fundingSettlements: settlements,
      fundingStatus: missing ?? "OBSERVED",
      netBps: Number(netBps.toFixed(2)),
    });
  }
  return { trades, noTrade, feeBps: fees, slippageBps: slippage };
}

function aggregate(trades) {
  if (trades.length === 0) {
    return { trades: 0, grossBps: 0, feeBpsPaid: 0, slippageBps: 0, fundingBps: 0, netBps: 0, netEvBpsPerTrade: null, hitRate: null, profitFactor: null, mddBps: null, avgWinBps: null, avgLossBps: null };
  }
  let equity = 0, peak = 0, mdd = 0;
  let winSum = 0, lossSum = 0, wins = 0;
  for (const t of trades) {
    equity += t.netBps;
    peak = Math.max(peak, equity);
    mdd = Math.min(mdd, equity - peak);
    if (t.netBps > 0) { wins += 1; winSum += t.netBps; } else { lossSum += -t.netBps; }
  }
  return {
    trades: trades.length,
    grossBps: Number(trades.reduce((s, t) => s + t.grossBps, 0).toFixed(2)),
    feeBpsPaid: Number(trades.reduce((s, t) => s + t.feeBps, 0).toFixed(2)),
    slippageBps: Number(trades.reduce((s, t) => s + t.slippageBps, 0).toFixed(2)),
    fundingBps: Number(trades.reduce((s, t) => s + t.fundingBps, 0).toFixed(2)),
    netBps: Number(equity.toFixed(2)),
    netEvBpsPerTrade: Number((equity / trades.length).toFixed(2)),
    hitRate: Number((wins / trades.length).toFixed(4)),
    profitFactor: lossSum > 0 ? Number((winSum / lossSum).toFixed(4)) : null,
    mddBps: Number(mdd.toFixed(2)),
    avgWinBps: wins ? Number((winSum / wins).toFixed(2)) : null,
    avgLossBps: (trades.length - wins) ? Number((-lossSum / (trades.length - wins)).toFixed(2)) : null,
  };
}

function foldSplit(records, horizon, stride, folds = 4) {
  const size = Math.floor(records.length / folds);
  const out = [];
  for (let index = 0; index < folds; index += 1) {
    const start = index * size;
    const end = index === folds - 1 ? records.length : (index + 1) * size;
    const slice = records.slice(start, end);
    // fold 경계를 넘어 라벨이 겹치는 앵커는 purge(경계 오염 방지)
    const lastAllowedAnchor = index === folds - 1 ? Infinity : records[end - 1]?.anchorTimestamp ?? Infinity;
    const purged = slice.filter((record) => record.futureEndTimestamp <= lastAllowedAnchor);
    out.push({ fold: index + 1, startIso: new Date(slice[0].anchorTimestamp).toISOString(), endIso: new Date(slice.at(-1).anchorTimestamp).toISOString(), count: slice.length, kept: purged.length, purged: slice.length - purged.length, records: purged });
  }
  return out;
}

async function main() {
  const suite = readJson(resolve(LAB_ROOT, "docs/derivatives-suite-result.json"));
  const suiteEndTime = suite.suiteEndTime;
  const declaredByDataset = new Map(suite.datasets.map((d) => [d.id, d]));

  const client = new BitgetPublicClient({ minIntervalMs: 170, maxRetries: 4, timeoutMs: 12_000 });
  const datasets = [];
  const verification = [];
  for (const spec of SPECS) {
    process.stdout.write(`${spec.id} collecting...\n`);
    const dataset = await rebuildDataset({ client, spec, suiteEndTime });
    datasets.push(dataset);
    const declared = declaredByDataset.get(spec.id);
    const row = {
      id: spec.id,
      timeframe: spec.timeframe,
      candleSha256Rebuilt: dataset.summary.candleSha256,
      candleSha256Declared: declared?.candleSha256 ?? null,
      candleShaMatch: dataset.summary.candleSha256 === declared?.candleSha256,
      fundingSha256Rebuilt: dataset.summary.fundingSha256,
      fundingSha256Declared: declared?.fundingSha256 ?? null,
      fundingShaMatch: dataset.summary.fundingSha256 === declared?.fundingSha256,
      candleCountRebuilt: dataset.summary.candleCount,
      candleCountDeclared: declared?.candleCount ?? null,
      fundingRecordsRebuilt: dataset.summary.fundingRecords,
      fundingRecordsDeclared: declared?.fundingRecords ?? null,
      gapsRebuilt: dataset.summary.gaps,
      splitRebuilt: dataset.summary.split,
      splitDeclared: declared?.split ?? null,
      splitMatch: JSON.stringify(dataset.summary.split) === JSON.stringify(declared?.split ?? null),
      fundingCoverage: dataset.summary.fundingCoverage,
      openInterestCoverage: dataset.summary.openInterestCoverage,
      longShortCoverage: dataset.summary.longShortCoverage,
      candleFirstIso: new Date(dataset.candles[0].timestamp).toISOString(),
      candleLastIso: new Date(dataset.candles.at(-1).timestamp).toISOString(),
    };
    verification.push(row);
    process.stdout.write(`  candles=${row.candleCountRebuilt} sha=${row.candleShaMatch ? "MATCH" : "MISMATCH"} split=${row.splitMatch ? "MATCH" : "MISMATCH"} funding=${row.fundingShaMatch ? "MATCH" : "MISMATCH"}\n`);
  }

  const allVerified = verification.every((row) => row.candleShaMatch && row.fundingShaMatch && row.splitMatch);
  await writeJson(resolve(OUT_ROOT, "rebuild-verification.json"), {
    schema: "stage2-rebuild-verification-v1",
    generatedAt: new Date().toISOString(),
    suiteEndTime,
    suiteEndTimeIso: new Date(suiteEndTime).toISOString(),
    allVerified,
    datasets: verification,
  });

  /* ---- 모델 재구성 검증: 원본 아티팩트의 v1Test/v2Test 를 같은 데이터로 재계산 ---- */
  const metrics = [];
  const ledger = [];
  const foldsOut = [];
  for (const group of ["crypto-futures-15m", "crypto-futures-1h"]) {
    const groupDatasets = datasets.filter((dataset) => dataset.spec.group === group);
    if (groupDatasets.length === 0) continue;
    const candidate = readJson(resolve(LAB_ROOT, `docs/candidate-models-v2/${group}-funding-v2.json`));
    const baseline = readJson(resolve(LAB_ROOT, `docs/candidate-models/${group}.json`));
    const v1Model = baseline.model;
    const v2Model = candidate.model;
    const test = groupDatasets.flatMap((dataset) => dataset.split.test.map((record) => ({ record, dataset })));

    const v1Probabilities = new Map();
    const v2Probabilities = new Map();
    for (const { record } of test) {
      v1Probabilities.set(record.id, predictDeployedTinyModel(record, v1Model).probabilities);
      v2Probabilities.set(record.id, predictDeployedTinyModel(record, v2Model).probabilities);
    }

    const v1Recomputed = metricSummary(await evaluateTinyModel(test.map((x) => x.record), v1Model));
    const v2Recomputed = metricSummary(await evaluateTinyModel(test.map((x) => x.record), v2Model));
    const matches = (a, b) => a.sampleCount === b.sampleCount
      && ["accuracy", "macroF1", "logLoss", "brier", "expectedCalibrationError"].every((key) => Math.abs((a[key] ?? NaN) - (b[key] ?? NaN)) < 1e-9);

    metrics.push({
      group,
      testSampleCount: test.length,
      v1_recomputed: v1Recomputed,
      v1_artifact: pickArtifact(candidate, "v1Test"),
      v1_matches: matches(v1Recomputed, candidate.v1Test),
      v2_recomputed: v2Recomputed,
      v2_artifact: pickArtifact(candidate, "v2Test"),
      v2_matches: matches(v2Recomputed, candidate.v2Test),
      modelVersions: {
        v1: { id: v1Model.id, temperature: v1Model.temperature, featureCount: v1Model.featureOrder.length, sha256: sha256Json(v1Model) },
        v2: { id: v2Model.id, temperature: v2Model.temperature, featureCount: v2Model.featureOrder.length, sha256: sha256Json(v2Model) },
      },
    });

    for (const version of ["v1", "v2"]) {
      const probabilities = version === "v1" ? v1Probabilities : v2Probabilities;
      for (const dataset of groupDatasets) {
        const fundingRecords = dataset.funding;
        for (const [scenarioName, scenario] of Object.entries(COST_SCENARIOS)) {
          const sim = simulate({
            records: dataset.split.test,
            probabilities,
            fundingRecords,
            scenario,
            horizon: dataset.spec.horizon,
            timeframe: dataset.spec.timeframe,
          });
          const summary = aggregate(sim.trades);
          const longTrades = sim.trades.filter((t) => t.side === "long");
          const shortTrades = sim.trades.filter((t) => t.side === "short");
          ledger.push({
            group,
            version,
            dataset: dataset.spec.id,
            timeframe: dataset.spec.timeframe,
            scenario: scenarioName,
            scenarioBasis: scenario.basis,
            feeBpsPerSide: scenario.feeBpsPerSide,
            slippageBpsPerSide: scenario.slippageBpsPerSide,
            testAnchors: dataset.split.test.length,
            noTradeAnchors: sim.noTrade,
            noTradeRatio: Number((sim.noTrade / dataset.split.test.length).toFixed(4)),
            all: summary,
            long: aggregate(longTrades),
            short: aggregate(shortTrades),
          });
          if (scenarioName === "assumed_costsjson") {
            const foldRows = foldSplit(dataset.split.test, dataset.spec.horizon, dataset.spec.stride, 4).map((fold) => {
              const foldTrades = sim.trades.filter((trade) => fold.records.some((record) => record.anchorTimestamp === trade.anchorTimestamp));
              return {
                fold: fold.fold,
                startIso: fold.startIso,
                endIso: fold.endIso,
                anchors: fold.kept,
                purgedAtBoundary: fold.purged,
                ...aggregate(foldTrades),
              };
            });
            foldsOut.push({ group, version, dataset: dataset.spec.id, timeframe: dataset.spec.timeframe, scenario: scenarioName, folds: foldRows });
          }
        }
      }
    }
  }

  // 감사용: 테스트 앵커별 예측/라벨/방향을 그대로 남긴다(모델·피처 재현 검증 근거).
  const predictionRows = [];
  for (const group of ["crypto-futures-15m", "crypto-futures-1h"]) {
    const groupDatasets = datasets.filter((dataset) => dataset.spec.group === group);
    const candidate = readJson(resolve(LAB_ROOT, `docs/candidate-models-v2/${group}-funding-v2.json`));
    const baseline = readJson(resolve(LAB_ROOT, `docs/candidate-models/${group}.json`));
    for (const dataset of groupDatasets) {
      for (const [version, model] of [["v1", baseline.model], ["v2", candidate.model]]) {
        for (const record of dataset.split.test) {
          const probabilities = predictDeployedTinyModel(record, model).probabilities;
          const ranked = [["bullish", probabilities.bullish], ["bearish", probabilities.bearish], ["neutral", probabilities.neutral]].sort((a, b) => b[1] - a[1]);
          predictionRows.push({
            group,
            version,
            dataset: dataset.spec.id,
            timeframe: dataset.spec.timeframe,
            anchorTimestamp: record.anchorTimestamp,
            anchorIso: new Date(record.anchorTimestamp).toISOString(),
            exitIso: new Date(record.futureEndTimestamp).toISOString(),
            labelDirection: record.label.direction,
            labelReturn: record.label.return,
            bull: Number(probabilities.bullish.toFixed(8)),
            neutral: Number(probabilities.neutral.toFixed(8)),
            bear: Number(probabilities.bearish.toFixed(8)),
            argmax: ranked[0][0],
            side: ranked[0][0] === "bullish" ? "long" : ranked[0][0] === "bearish" ? "short" : null,
          });
        }
      }
    }
  }
  await writeJsonl(resolve(OUT_ROOT, "test-predictions.jsonl"), predictionRows);

  // v1 vs v2 신호 일치도(같은 앵커·같은 방향인지) — 왜 거래 수가 같은/다른지 감사 가능하게.
  const agreement = {};
  for (const group of ["crypto-futures-15m", "crypto-futures-1h"]) {
    for (const dataset of datasets.filter((d) => d.spec.group === group)) {
      const rows = predictionRows.filter((row) => row.group === group && row.dataset === dataset.spec.id);
      const byVersion = { v1: new Map(), v2: new Map() };
      for (const row of rows) byVersion[row.version].set(row.anchorTimestamp, row);
      let sameSignal = 0;
      let differentSignal = 0;
      for (const [ts, v1Row] of byVersion.v1) {
        const v2Row = byVersion.v2.get(ts);
        if (!v2Row) continue;
        if (v1Row.side === v2Row.side) sameSignal += 1; else differentSignal += 1;
      }
      agreement[dataset.spec.id] = { anchors: byVersion.v1.size, sameSignal, differentSignal };
    }
  }
  await writeJson(resolve(OUT_ROOT, "signal-agreement.json"), {
    schema: "stage2-signal-agreement-v1",
    generatedAt: new Date().toISOString(),
    note: "같은 앵커에서 v1/v2 의 실행 방향(long/short/none)이 동일한지 센 값. 방향이 같으면 Net 손익도 동일하다.",
    agreement,
  });

  await writeJson(resolve(OUT_ROOT, "metrics-recompute.json"), {
    schema: "stage2-metrics-recompute-v1",
    generatedAt: new Date().toISOString(),
    note: "원본 아티팩트의 v1Test/v2Test 를 재구성 데이터로 다시 계산해 일치 여부를 확인한 기록. 불일치 시 모델·피처 재구성 신뢰 불가.",
    models: metrics,
  });
  await writeJson(resolve(OUT_ROOT, "cost-ledger-summary.json"), {
    schema: "stage2-cost-ledger-summary-v1",
    generatedAt: new Date().toISOString(),
    scenarios: COST_SCENARIOS,
    results: ledger,
  });
  await writeJson(resolve(OUT_ROOT, "fold-results.json"), {
    schema: "stage2-fold-results-v1",
    generatedAt: new Date().toISOString(),
    note: "OOS(test) 구간을 4개 연속 fold 로 분해. 모델은 고정(재학습 없음)이며 fold 경계를 넘는 라벨은 purge.",
    folds: foldsOut,
  });

  // 거래별 원장은 시나리오 assumed 기준으로 전부 남긴다(모델 재현·감사 목적).
  const ledgerRows = [];
  for (const group of ["crypto-futures-15m", "crypto-futures-1h"]) {
    const groupDatasets = datasets.filter((dataset) => dataset.spec.group === group);
    const candidate = readJson(resolve(LAB_ROOT, `docs/candidate-models-v2/${group}-funding-v2.json`));
    const baseline = readJson(resolve(LAB_ROOT, `docs/candidate-models/${group}.json`));
    for (const dataset of groupDatasets) {
      for (const [version, model] of [["v1", baseline.model], ["v2", candidate.model]]) {
        const probabilities = new Map(dataset.split.test.map((record) => [record.id, predictDeployedTinyModel(record, model).probabilities]));
        const sim = simulate({
          records: dataset.split.test,
          probabilities,
          fundingRecords: dataset.funding,
          scenario: COST_SCENARIOS.assumed_costsjson,
          horizon: dataset.spec.horizon,
          timeframe: dataset.spec.timeframe,
        });
        for (const trade of sim.trades) ledgerRows.push({ group, version, ...trade });
      }
    }
  }
  ledgerRows.sort((a, b) => a.anchorTimestamp - b.anchorTimestamp || a.group.localeCompare(b.group) || a.version.localeCompare(b.version));
  await writeJsonl(resolve(OUT_ROOT, "trades-ledger.jsonl"), ledgerRows);

  await writeJson(resolve(OUT_ROOT, "data-quality.json"), {
    schema: "stage2-data-quality-v1",
    generatedAt: new Date().toISOString(),
    datasets: datasets.map((dataset) => ({
      id: dataset.spec.id,
      candles: dataset.candles.length,
      firstIso: new Date(dataset.candles[0].timestamp).toISOString(),
      lastIso: new Date(dataset.candles.at(-1).timestamp).toISOString(),
      gaps: dataset.summary.gaps,
      quality: dataset.summary.quality,
      fundingRecords: dataset.funding.length,
      fundingFirstIso: dataset.funding.length ? new Date(dataset.funding[0].timestamp).toISOString() : null,
      fundingLastIso: dataset.funding.length ? new Date(dataset.funding.at(-1).timestamp).toISOString() : null,
      fundingCoverage: dataset.summary.fundingCoverage,
      openInterestCoverage: dataset.summary.openInterestCoverage,
      longShortCoverage: dataset.summary.longShortCoverage,
      records: dataset.records.length,
      split: dataset.split.report,
    })),
    missing: {
      openInterest: "openInterestCoverage 0 — feature openInterestChange 는 0으로 대체(가중치 0). MISSING.",
      longShort: "longShortCoverage 0 — feature longShortBias/longShortRatio 는 0/1로 대체(가중치 0). MISSING.",
      orderBookDepth: "부분 체결·미체결·호가 깊이 원본 없음 — UNAVAILABLE.",
      liquidationCost: "강제청산·펀딩 외 비용 원본 없음 — UNAVAILABLE.",
      embargo: "suite split 에 embargo 필드 없음(시간순 split + purge 만 존재) — MISSING.",
    },
  });

  const ok = allVerified && metrics.every((entry) => entry.v1_matches && entry.v2_matches);
  process.stdout.write(`\nrebuild allVerified=${allVerified} metricsAllMatch=${metrics.every((m) => m.v1_matches && m.v2_matches)} overall=${ok ? "VERIFIABLE" : "UNVERIFIABLE"}\n`);
  process.exitCode = ok ? 0 : 2;
}

function pickArtifact(candidate, key) {
  const node = candidate[key] ?? {};
  return {
    sampleCount: node.sampleCount ?? null,
    accuracy: node.accuracy ?? null,
    macroF1: node.macroF1 ?? null,
    logLoss: node.logLoss ?? null,
    brier: node.brier ?? null,
    expectedCalibrationError: node.expectedCalibrationError ?? null,
  };
}

main().catch((error) => {
  process.stderr.write(`${error?.stack ?? error}\n`);
  process.exitCode = 1;
});
