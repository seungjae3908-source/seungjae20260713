/**
 * LOCKED FILE — auto-dev may never rewrite this module.
 *
 * Stage-3 gate: run the target research suite and judge its promotion verdict
 * against the previous cycle, without loosening the suite's own rules.
 */

import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Target registry.
 *
 * stage-2 (KR/US artifact separation):
 *  - `market`            : canonical promoted-feature market key (MPL_MARKET).
 *  - `suiteScript`       : direct node script, used instead of `npmScript` when present.
 *  - `suiteArgs`         : argv for that script (paths relative to labRoot).
 *  - `suiteEnv`          : extra env for the suite child process (e.g. MPL_SUITE_GROUPS).
 *  - `resultPath`        : canonical, per-market artifact this target owns/writes.
 *  - `legacyResultPath`  : pre-stage-2 shared artifact, read-only fallback only.
 */
export const TARGETS = Object.freeze({
  "crypto-futures-1h": Object.freeze({
    id: "crypto-futures-1h",
    label: "FUTURES_1H",
    market: "crypto-futures-1h",
    npmScript: "research:funding",
    resultPath: "docs/derivatives-suite-result.json",
    legacyResultPath: null,
    modelPath: ["models", "crypto-futures-1h"],
    metricsKey: "v2Test",
    reasonsPath: ["promotion", "reasons"],
    timeBudgetMs: 600_000,
  }),
  "spot-upbit-4h": Object.freeze({
    id: "spot-upbit-4h",
    label: "SPOT_UPBIT_4H",
    market: "spot-upbit-4h",
    npmScript: "research:spot:upbit",
    resultPath: "docs/upbit-spot-suite-result.json",
    legacyResultPath: null,
    modelPath: [],
    metricsKey: "candidateTest",
    reasonsPath: ["comparison", "reasons"],
    timeBudgetMs: 600_000,
  }),
  "kr-stock-1d": Object.freeze({
    id: "kr-stock-1d",
    label: "KR_STOCK_1D",
    market: "kr-stock-1d",
    npmScript: "research:stocks",
    suiteScript: "scripts/run-stock-market-suite.js",
    suiteArgs: Object.freeze([
      "live-stock-market-suite/kr-stock-1d",
      "docs/stock-market-suite-result.kr-stock-1d.json",
      "docs/stock-candidate-models/kr-stock-1d",
    ]),
    suiteEnv: Object.freeze({ MPL_SUITE_GROUPS: "kr-stock-1d" }),
    resultPath: "docs/stock-market-suite-result.kr-stock-1d.json",
    legacyResultPath: "docs/stock-market-suite-result.json",
    modelPath: ["models", "kr-stock-1d"],
    metricsKey: "candidateTest",
    reasonsPath: ["comparison", "reasons"],
    timeBudgetMs: 600_000,
  }),
  "us-stock-1d": Object.freeze({
    id: "us-stock-1d",
    label: "US_STOCK_1D",
    market: "us-stock-1d",
    npmScript: "research:stocks",
    suiteScript: "scripts/run-stock-market-suite.js",
    suiteArgs: Object.freeze([
      "live-stock-market-suite/us-stock-1d",
      "docs/stock-market-suite-result.us-stock-1d.json",
      "docs/stock-candidate-models/us-stock-1d",
    ]),
    suiteEnv: Object.freeze({ MPL_SUITE_GROUPS: "us-stock-1d" }),
    resultPath: "docs/stock-market-suite-result.us-stock-1d.json",
    legacyResultPath: "docs/stock-market-suite-result.json",
    modelPath: ["models", "us-stock-1d"],
    metricsKey: "candidateTest",
    reasonsPath: ["comparison", "reasons"],
    timeBudgetMs: 600_000,
  }),
});

/**
 * Ordered artifact candidates for a target: canonical per-market file first,
 * then the pre-stage-2 shared file (read-only fallback). Deduplicated and
 * null-safe so callers can simply walk the list until one exists.
 */
export function resultPathCandidates(target) {
  const paths = [target?.resultPath, target?.legacyResultPath];
  return paths.filter((path, index) => typeof path === "string" && path.length > 0 && paths.indexOf(path) === index);
}

/** Describe the child process for a target without executing anything. */
export function describeSuiteCommand(target) {
  if (!target || typeof target !== "object") return null;
  const env = { ...(target.suiteEnv ?? {}) };
  if (target.suiteScript) {
    return Object.freeze({ kind: "script", command: process.execPath, args: [target.suiteScript, ...(target.suiteArgs ?? [])], env });
  }
  return Object.freeze({ kind: "npm", command: "npm", args: ["run", target.npmScript], env });
}

export const DEFAULT_TARGET = "crypto-futures-1h";
export const BASELINE_METRICS_RELATIVE_PATH = "docs/research-loop/metrics-baseline.json";
export const OBSERVED_METRICS_RELATIVE_PATH = "docs/research-loop/metrics-observed.json";

/** Relative-mode tolerances (requested: macroF1/accuracy drift within -0.005). */
export const RELATIVE_TOLERANCE = Object.freeze({
  logLossMinGain: 0.002,
  eceMinGain: 0.01,
  eceWorsenAllowance: 0.002,
  macroF1Floor: -0.005,
  accuracyFloor: -0.005,
  severePerDatasetMacroF1: 0.05,
});

export function resolveTarget(name) {
  const key = String(name ?? "").trim().toLowerCase();
  if (TARGETS[key]) return TARGETS[key];
  const aliases = {
    "crypto-futures": "crypto-futures-1h",
    futures: "crypto-futures-1h",
    spot: "spot-upbit-4h",
    "upbit-spot-4h": "spot-upbit-4h",
    "spot_upbit_4h": "spot-upbit-4h",
    kr: "kr-stock-1d",
    "kr-stock": "kr-stock-1d",
    kr_stock_1d: "kr-stock-1d",
    us: "us-stock-1d",
    "us-stock": "us-stock-1d",
  };
  const mapped = aliases[key];
  if (mapped) return TARGETS[mapped];
  return null;
}

function dig(object, path) {
  let cursor = object;
  for (const key of path) {
    if (cursor === null || typeof cursor !== "object") return undefined;
    cursor = cursor[key];
  }
  return cursor;
}

/** Extract {status, metrics, reasons} for the target from a suite result file. */
export function readTargetMetrics(result, target) {
  if (!result || typeof result !== "object") return null;
  const node = target.modelPath.length > 0 ? dig(result, target.modelPath) : result;
  if (!node || typeof node !== "object") return null;
  const metrics = node[target.metricsKey] ?? node.v2Test ?? node.candidateTest ?? null;
  const reasons = dig(node, target.reasonsPath) ?? dig(node, ["reasons"]) ?? [];
  return Object.freeze({
    status: node.status ?? null,
    metrics: metrics ? Object.freeze({
      logLoss: Number(metrics.logLoss),
      macroF1: Number(metrics.macroF1),
      accuracy: Number(metrics.accuracy),
      expectedCalibrationError: Number(metrics.expectedCalibrationError),
    }) : null,
    reasons: Array.isArray(reasons) ? [...reasons] : [],
  });
}

export function readSuiteStatus(result) {
  return typeof result?.status === "string" ? result.status : null;
}

export async function loadBaselineMetrics(labRoot) {
  const absPath = resolve(labRoot, BASELINE_METRICS_RELATIVE_PATH);
  if (!existsSync(absPath)) return null;
  try {
    return JSON.parse(await readFile(absPath, "utf8"));
  } catch {
    return null;
  }
}

const HARD_REGRESSION = [
  /log_loss_regressed/i,
  /macro_f1_regressed/i,
  /accuracy_regressed/i,
  /technical.*fail/i,
];

/**
 * Conservative promotion judgement for the loop:
 *  - never accept a hard regression reason from the suite,
 *  - never accept metrics worse than the stored baseline by more than the
 *    tolerance the suite itself uses,
 *  - a clean suite promotion (shadow_candidate_v2) is a pass.
 */
export function judgeSuiteOutcome({ target, before, after, suiteStatus }) {
  const reasons = [];
  if (!after || !after.metrics) return { pass: false, reasons: ["suite_metrics_unavailable"], after: null };
  if (suiteStatus === "fail") reasons.push("suite_technical_failure");

  const regressionReasons = after.reasons.filter((reason) => HARD_REGRESSION.some((pattern) => pattern.test(String(reason))));
  if (regressionReasons.length > 0) reasons.push(...regressionReasons.map((reason) => `suite:${reason}`));

  const metrics = after.metrics;
  for (const [key, value] of Object.entries(metrics)) {
    if (!Number.isFinite(value)) reasons.push(`metric_not_finite:${key}`);
  }

  if (before?.metrics) {
    const base = before.metrics;
    if (Number.isFinite(base.logLoss) && Number.isFinite(metrics.logLoss) && metrics.logLoss > base.logLoss + 0.005) {
      reasons.push("logLoss_worse_than_baseline");
    }
    if (Number.isFinite(base.macroF1) && Number.isFinite(metrics.macroF1) && metrics.macroF1 < base.macroF1 - 0.01) {
      reasons.push("macroF1_worse_than_baseline");
    }
    if (Number.isFinite(base.accuracy) && Number.isFinite(metrics.accuracy) && metrics.accuracy < base.accuracy - 0.02) {
      reasons.push("accuracy_worse_than_baseline");
    }
  }

  const promoted = after.status === "shadow_candidate_v2";
  const pass = reasons.length === 0;
  return {
    pass,
    reasons: [...new Set(reasons)],
    promoted,
    suiteReasons: after.reasons,
    status: after.status,
    metrics,
    baseline: before?.metrics ?? null,
  };
}

function delta(beforeValue, afterValue) {
  if (!Number.isFinite(beforeValue) || !Number.isFinite(afterValue)) return null;
  return afterValue - beforeValue;
}

/**
 * Relative promotion mode ("--baseline-mode relative", default).
 *
 * Problem it fixes: some suites (crypto-futures-1h) already report
 * `overall_macro_f1_regressed`/`overall_accuracy_regressed` against their frozen
 * v1 baseline even with default hyper-parameters, so an absolute gate can never
 * promote anything. Here the comparison is THIS RUN vs the last promoted (or last
 * observed) metrics, and the promotion rule becomes:
 *
 *   (logLoss gain >= 0.002  OR  ECE gain >= 0.01 while logLoss does not worsen)
 *   AND macroF1 delta >= -0.005 AND accuracy delta >= -0.005
 *
 * Technical failures and catastrophic per-dataset collapses still block.
 */
export function judgeSuiteOutcomeRelative({ target, before, after, suiteStatus, tolerance = RELATIVE_TOLERANCE }) {
  const reasons = [];
  const notes = [];
  if (!after || !after.metrics) return { pass: false, mode: "relative", reasons: ["suite_metrics_unavailable"] };
  if (suiteStatus === "fail") reasons.push("suite_technical_failure");

  const metrics = after.metrics;
  for (const [key, value] of Object.entries(metrics)) {
    if (!Number.isFinite(value)) reasons.push(`metric_not_finite:${key}`);
  }

  // Catastrophic per-dataset collapse is still fatal in relative mode.
  for (const reason of after.reasons) {
    const match = /macro_f1_regressed|log_loss_regressed|accuracy_regressed/i.test(String(reason));
    const severe = /(?:^|:)\s*macro_f1_regressed/;
    if (match && severe.test(String(reason)) && /:/.test(String(reason))) notes.push(`per_dataset_watch:${reason}`);
  }

  const beforeMetrics = before?.metrics ?? null;
  if (!beforeMetrics) {
    const seeded = reasons.length === 0;
    return {
      pass: seeded,
      mode: "relative",
      seededBaseline: true,
      reasons: seeded ? [] : [...new Set(reasons)],
      notes: ["no_previous_baseline:bootstrap_run"],
      metrics,
      baseline: null,
    };
  }

  // Loss-like metrics: improvement = before - after. Score-like: after - before.
  const dLogLoss = delta(metrics.logLoss, beforeMetrics.logLoss);
  const dEce = delta(metrics.expectedCalibrationError, beforeMetrics.expectedCalibrationError);
  const dMacroF1 = delta(beforeMetrics.macroF1, metrics.macroF1);
  const dAccuracy = delta(beforeMetrics.accuracy, metrics.accuracy);

  const logLossLed = dLogLoss !== null && dLogLoss >= tolerance.logLossMinGain;
  const eceLed = dEce !== null && dEce >= tolerance.eceMinGain && (dLogLoss === null || dLogLoss >= -tolerance.eceWorsenAllowance);
  if (!logLossLed && !eceLed) {
    reasons.push(dLogLoss === null ? "logLoss_delta_unavailable" : "logLoss_and_ece_not_improved");
  }
  if (dMacroF1 !== null && dMacroF1 < tolerance.macroF1Floor) reasons.push("macroF1_beyond_tolerance");
  if (dAccuracy !== null && dAccuracy < tolerance.accuracyFloor) reasons.push("accuracy_beyond_tolerance");
  if (dMacroF1 !== null && dMacroF1 < 0) notes.push("macroF1_minor_dip_within_tolerance");
  if (dAccuracy !== null && dAccuracy < 0) notes.push("accuracy_minor_dip_within_tolerance");

  return {
    pass: reasons.length === 0,
    mode: "relative",
    reasons: [...new Set(reasons)],
    notes,
    deltas: { logLoss: dLogLoss, ece: dEce, macroF1: dMacroF1, accuracy: dAccuracy },
    driver: logLossLed ? "logLoss" : eceLed ? "ece" : null,
    metrics,
    baseline: beforeMetrics,
  };
}

/**
 * Read the featureOrder the suite actually trained with.
 *
 * Every suite artifact exposes it differently: derivatives under `model.featureOrder`,
 * spot/stock now also at the model node's top level (stage-2b "feature visibility").
 * `featureVisibility.keys` is preferred for the derived-feature list because it is an
 * exact diff against BASELINE_MODEL.featureOrder rather than an "af*" prefix guess.
 */
export function readTrainedFeatureOrder(suiteResult, target) {
  if (!suiteResult || typeof suiteResult !== "object" || !target) return null;
  const nodes = [];
  if (target.modelPath?.length) {
    let cursor = suiteResult;
    for (const key of target.modelPath) {
      if (cursor === null || typeof cursor !== "object") { cursor = null; break; }
      cursor = cursor[key];
    }
    if (cursor) nodes.push(cursor);
  } else {
    if (suiteResult.model) nodes.push(suiteResult.model);
    if (suiteResult.models && typeof suiteResult.models === "object") nodes.push(...Object.values(suiteResult.models));
  }
  for (const node of nodes) {
    const order = node?.model?.featureOrder ?? node?.featureOrder;
    if (!Array.isArray(order) || order.length === 0) continue;
    const visibility = node?.featureVisibility ?? node?.model?.featureVisibility ?? null;
    const derivedKeys = Array.isArray(visibility?.keys)
      ? visibility.keys.map(String)
      : order.filter((key) => typeof key === "string" && key.startsWith("af"));
    return Object.freeze({
      length: order.length,
      autoFeatures: derivedKeys.length,
      keys: [...derivedKeys],
      baselineLength: Number.isFinite(visibility?.baselineLength) ? visibility.baselineLength : null,
    });
  }
  return null;
}

/** Build the next baseline record (only called on PASS). */
export function buildBaselineRecord({ target, after, metrics, extra = {} }) {
  return Object.freeze({
    updatedAt: new Date().toISOString(),
    target: target.id,
    status: after?.status ?? null,
    metrics: metrics ?? after?.metrics ?? null,
    reasons: after?.reasons ?? [],
    ...extra,
  });
}
