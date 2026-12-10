/**
 * LOCKED FILE — auto-dev may never rewrite this module.
 *
 * Stage-3 companion gate for CODE changes: does appending the auto features
 * actually improve the model? Runs fully offline (deterministic synthetic
 * candles), so it never touches live market data and never mutates artifacts.
 *
 * It reuses the real, protected training/scoring stack (trainTinySoftmaxModel,
 * calibrateTemperature, evaluateTinyModel, compareCandidateToBaseline), so the
 * verdict follows exactly the same rules the research suites use.
 */

import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

import { generateCandles } from "../../../src/synthetic-data.js";
import { normalizeCandleRows } from "../../../src/normalizers.js";
import { buildTrainingRecords } from "../../../src/training-dataset.js";
import { createTemporalDerivativesProvider } from "../../../src/derivatives-history.js";
import { BASELINE_MODEL } from "../../../src/tiny-model.js";
import {
  trainTinySoftmaxModel,
  calibrateTemperature,
  evaluateTinyModel,
  compareCandidateToBaseline,
} from "../../../src/tiny-model-training.js";

/** Deterministic, class-balanced synthetic scenarios (drift, volatility, startPrice). */
export const SCENARIOS = Object.freeze([
  Object.freeze({ drift: 0.0012, volatility: 0.006, start: 100 }),
  Object.freeze({ drift: -0.0012, volatility: 0.006, start: 120 }),
  Object.freeze({ drift: 0, volatility: 0.004, start: 80 }),
  Object.freeze({ drift: 0.0004, volatility: 0.01, start: 90 }),
]);

const TRAIN_CONFIG = Object.freeze({ epochs: 260, learningRate: 0.05, l2: 0.01, patience: 40 });

function buildScenarioRecords(scenario) {
  const candles = generateCandles({ count: 900, timeframe: "1h", ...scenario });
  const snapshot = normalizeCandleRows(candles, {
    market: "CRYPTO_FUTURES",
    symbol: "BTCUSDT",
    timeframe: "1h",
    format: "canonical-object",
    source: "auto-dev-shadow-eval",
    strict: true,
  });
  const fundingHistory = candles
    .filter((_, index) => index % 8 === 0)
    .map((candle, index) => ({ timestamp: candle.timestamp, fundingRate: Math.sin(index * 0.7) * 0.0003 }));
  const provider = createTemporalDerivativesProvider({ fundingHistory });
  return buildTrainingRecords(snapshot, {
    lookback: 120,
    horizon: 6,
    stride: 2,
    marketFeatureProvider: ({ history }) => {
      const closes = history.map((candle) => Number(candle.close)).filter(Number.isFinite);
      const last = closes.at(-1) ?? 1;
      const previous = closes.at(-2) ?? last;
      const ret1 = previous > 0 ? (last - previous) / previous : 0;
      const lows = history.slice(-24).map((candle) => Number(candle.low)).filter(Number.isFinite);
      const highs = history.slice(-24).map((candle) => Number(candle.high)).filter(Number.isFinite);
      const minLow = lows.length ? Math.min(...lows) : last;
      const maxHigh = highs.length ? Math.max(...highs) : last;
      const position = Math.max(0, Math.min(1, (last - minLow) / Math.max(maxHigh - minLow, last * 1e-6)));
      return { benchmarkReturn: ret1, sentimentScore: Math.max(-1, Math.min(1, (0.5 - position) * 2)) };
    },
    derivativesFeatureProvider: (context) => {
      const out = provider(context);
      return {
        derivativesFeatures: {
          ...out.derivativesFeatures,
          openInterestChange: Math.sin(context.anchorTimestamp / 7.2e6) * 0.01,
          longShortRatio: Number.isFinite(out.derivativesFeatures?.longShortRatio) ? out.derivativesFeatures.longShortRatio : 1,
        },
        featureAvailability: out.featureAvailability,
      };
    },
  });
}

/** Deterministic, sorted, class-balanced offline dataset. */
export function buildShadowDataset() {
  const records = [];
  for (const scenario of SCENARIOS) records.push(...buildScenarioRecords(scenario));
  records.sort((left, right) => left.anchorTimestamp - right.anchorTimestamp || left.id.localeCompare(right.id));
  const classCounts = records.reduce((accumulator, record) => {
    accumulator[record.label.direction] = (accumulator[record.label.direction] ?? 0) + 1;
    return accumulator;
  }, {});
  const trainEnd = Math.floor(records.length * 0.6);
  const validationEnd = Math.floor(records.length * 0.8);
  return {
    records,
    classCounts,
    split: {
      train: records.slice(0, trainEnd),
      validation: records.slice(trainEnd, validationEnd),
      test: records.slice(validationEnd),
    },
  };
}

/** Load the auto-feature module (real file or a staged candidate). */
export async function loadAutoFeatureModule(modulePath) {
  const absolute = resolve(modulePath);
  const digest = createHash("sha256").update(absolute).digest("hex").slice(0, 12);
  const { stat } = await import("node:fs/promises");
  const info = await stat(absolute);
  const module = await import(`${pathToFileURL(absolute).href}?v=${digest}-${info.mtimeMs}`);
  if (typeof module.deriveAutoFeatures !== "function") {
    throw new Error("auto-feature module must export deriveAutoFeatures");
  }
  const keys = Array.isArray(module.AUTO_FEATURE_KEYS)
    ? [...module.AUTO_FEATURE_KEYS]
    : Object.keys(module.deriveAutoFeatures({}) ?? {});
  if (keys.length === 0) throw new Error("auto-feature module exposes no feature keys");
  return { module, keys, version: module.AUTO_FEATURE_VERSION ?? "unknown" };
}

function augmentRecords(records, derive) {
  return records.map((record) => {
    let derived;
    try {
      derived = derive(record.features);
    } catch {
      derived = {};
    }
    const features = { ...record.features };
    for (const [key, value] of Object.entries(derived ?? {})) {
      features[key] = typeof value === "number" && Number.isFinite(value) ? value : 0;
    }
    return { ...record, features };
  });
}

function summary(metrics) {
  return {
    logLoss: metrics.logLoss,
    macroF1: metrics.macroF1,
    accuracy: metrics.accuracy,
    expectedCalibrationError: metrics.expectedCalibrationError,
    brier: metrics.brier,
  };
}

/**
 * Compare baseline featureOrder vs featureOrder + auto features.
 * @returns {Promise<object>} never throws for a merely-unhelpful candidate.
 */
export async function evaluateAutoFeatures({ modulePath, labRoot, dataset = null } = {}) {
  const resolvedModulePath = modulePath ?? resolve(labRoot, "src/features/auto-features.js");
  const { module, keys, version } = await loadAutoFeatureModule(resolvedModulePath);
  const data = dataset ?? buildShadowDataset();
  const { train, validation, test } = data.split;
  const uniqueClasses = new Set(train.map((record) => record.label.direction));
  if (uniqueClasses.size < 3) {
    throw new Error(`shadow dataset lacks all three classes: ${[...uniqueClasses].join(",")}`);
  }

  const baselineModel = trainTinySoftmaxModel(train, { featureOrder: BASELINE_MODEL.featureOrder, ...TRAIN_CONFIG });
  const augmentedTrain = augmentRecords(train, module.deriveAutoFeatures);
  const augmentedValidation = augmentRecords(validation, module.deriveAutoFeatures);
  const augmentedTest = augmentRecords(test, module.deriveAutoFeatures);
  const featureOrder = [...BASELINE_MODEL.featureOrder, ...keys];
  const candidateModel = trainTinySoftmaxModel(augmentedTrain, { featureOrder, ...TRAIN_CONFIG });

  const baselineCalibrated = calibrateTemperature(validation, baselineModel, { minTemperature: 0.5, maxTemperature: 5, step: 0.1 });
  const candidateCalibrated = calibrateTemperature(augmentedValidation, candidateModel, { minTemperature: 0.5, maxTemperature: 5, step: 0.1 });

  const baselineMetrics = evaluateTinyModel(test, baselineCalibrated);
  const candidateMetrics = evaluateTinyModel(augmentedTest, candidateCalibrated);
  const rawComparison = compareCandidateToBaseline(baselineMetrics, candidateMetrics);
  const comparison = { ...rawComparison, reasons: [...rawComparison.reasons] };

  // Degenerate guard: a module that emits constant values cannot move the model,
  // so "identical metrics" must never be reported as a promotion.
  const variances = keys.map((key) => {
    const values = augmentedTest.map((record) => record.features[key]);
    const mean = values.reduce((sum, value) => sum + value, 0) / Math.max(values.length, 1);
    return values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / Math.max(values.length, 1);
  });
  const degenerate = variances.every((variance) => !Number.isFinite(variance) || variance < 1e-12);
  if (degenerate) {
    comparison.reasons.push("auto_features_have_no_variance");
    comparison.promoted = false;
    comparison.status = "candidate_hold";
  }

  const fingerprint = createHash("sha256")
    .update(JSON.stringify({
      version,
      keys,
      records: data.records.length,
      baseline: summary(baselineMetrics),
      candidate: summary(candidateMetrics),
      comparison,
    }))
    .digest("hex")
    .slice(0, 16);

  return {
    ok: true,
    modulePath: resolvedModulePath,
    version,
    keys,
    fingerprint,
    dataset: { records: data.records.length, classCounts: data.classCounts, windows: { train: train.length, validation: validation.length, test: test.length } },
    baseline: summary(baselineMetrics),
    candidate: summary(candidateMetrics),
    comparison,
    promoted: Boolean(comparison.promoted),
    temperature: { baseline: baselineCalibrated.temperature, candidate: candidateCalibrated.temperature },
  };
}
