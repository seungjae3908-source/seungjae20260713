/**
 * AUTO-DEV MUTABLE FILE — the only source file the auto-dev loop may rewrite.
 *
 * Contract
 *  - Pure, deterministic derivation from ALREADY-OBSERVED (past) feature values.
 *  - No I/O, no network, no clock, no randomness, no imports, no globals.
 *  - Every output must be a finite number clamped to [-AUTO_FEATURE_LIMIT, AUTO_FEATURE_LIMIT].
 *  - Any failure must degrade to AUTO_FEATURE_DEFAULTS (never throw to the caller).
 *
 * The base features below are the ones produced upstream by the existing
 * pipelines (crypto-futures-1h / crypto-futures-15m / SPOT_UPBIT_4H /
 * KR_STOCK_1D / US_STOCK_1D). Missing or non-finite inputs are treated as 0,
 * so this module is safe to call with partial records.
 */

export const AUTO_FEATURE_VERSION = "auto-features-v1";

export const AUTO_FEATURE_LIMIT = 4;

/** Feature names appended after the model's existing featureOrder. */
export const AUTO_FEATURE_KEYS = Object.freeze([
  "afRetSpread",
  "afReturnAccel",
  "afEmaGapNorm",
  "afVolRatioLog",
  "afAtrRegime",
  "afRsiExtreme",
  "afMacdAgreement",
  "afFundingBias",
  "afFlowImbalance",
  "afPositioningSkew",
]);

export const AUTO_FEATURE_DEFAULTS = Object.freeze(
  Object.fromEntries(AUTO_FEATURE_KEYS.map((key) => [key, 0])),
);

const EPS = 1e-9;

function num(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function clampLimit(value) {
  if (!Number.isFinite(value)) return 0;
  if (value > AUTO_FEATURE_LIMIT) return AUTO_FEATURE_LIMIT;
  if (value < -AUTO_FEATURE_LIMIT) return -AUTO_FEATURE_LIMIT;
  return Math.round(value * 1e6) / 1e6;
}

function sign(value) {
  if (value > 0) return 1;
  if (value < 0) return -1;
  return 0;
}

function boundedRatio(numerator, denominator) {
  return numerator / (Math.abs(denominator) + 1);
}

/**
 * Derive the auto features from a base feature object.
 * @param {Record<string, number>} input
 * @returns {Record<string, number>}
 */
export function deriveAutoFeatures(input = {}) {
  if (input === null || typeof input !== "object") {
    return { ...AUTO_FEATURE_DEFAULTS };
  }
  const return5 = num(input.return5);
  const return20 = num(input.return20);
  const emaGap = num(input.emaGap);
  const rsiCentered = num(input.rsiCentered);
  const macdHistogramPct = num(input.macdHistogramPct);
  const atrPct = num(input.atrPct);
  const volumeRatio = num(input.volumeRatio);
  const fundingRate = num(input.fundingRate);
  const foreignNetRatio = num(input.foreignNetRatio);
  const institutionNetRatio = num(input.institutionNetRatio);
  const openInterestChange = num(input.openInterestChange);
  const longShortBias = num(input.longShortBias);

  const magnitude = Math.abs(return5) + Math.abs(return20) + EPS;
  return {
    // Short/long horizon disagreement, scaled to the local move size.
    afRetSpread: clampLimit((return5 - return20) / magnitude),
    // Acceleration proxy: recent average bar return vs longer horizon.
    afReturnAccel: clampLimit(return5 / 5 - return20 / 20),
    // EMA gap normalised by its own magnitude (scale-free trend strength).
    afEmaGapNorm: clampLimit(boundedRatio(emaGap, emaGap)),
    // Volume expansion on a log scale (0 => flat, positive => expanding).
    afVolRatioLog: clampLimit(Math.log1p(Math.max(volumeRatio, 0))),
    // Volatility regime in [0,1): higher ATR% => closer to 1.
    afAtrRegime: clampLimit((Math.abs(atrPct) / (Math.abs(atrPct) + 1)) * 2 - 1),
    // RSI distance from the midpoint, in [-1,1].
    afRsiExtreme: clampLimit(rsiCentered / 50),
    // Momentum/oscillator agreement sign product.
    afMacdAgreement: clampLimit(sign(macdHistogramPct) * sign(return5)),
    // Contrarian funding pressure, tiny scale.
    afFundingBias: clampLimit(-fundingRate * 100),
    // Foreign vs institution flow imbalance.
    afFlowImbalance: clampLimit(boundedRatio(foreignNetRatio - institutionNetRatio, foreignNetRatio + institutionNetRatio)),
    // Open interest change combined with positioning skew.
    afPositioningSkew: clampLimit(boundedRatio(openInterestChange, 1) + boundedRatio(longShortBias, 1)),
  };
}

/** Validate a derived record; returns the list of invalid keys (empty => valid). */
export function validateAutoFeatureOutput(output) {
  if (output === null || typeof output !== "object") return [...AUTO_FEATURE_KEYS];
  const invalid = [];
  for (const key of AUTO_FEATURE_KEYS) {
    const value = output[key];
    if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > AUTO_FEATURE_LIMIT) {
      invalid.push(key);
    }
  }
  return invalid;
}

/** Never throws: falls back to defaults and reports the failure inline. */
export function deriveAutoFeaturesSafely(input = {}) {
  try {
    const derived = deriveAutoFeatures(input);
    if (validateAutoFeatureOutput(derived).length > 0) {
      return { ...AUTO_FEATURE_DEFAULTS, afFallback: 1 };
    }
    return derived;
  } catch {
    return { ...AUTO_FEATURE_DEFAULTS, afFallback: 1 };
  }
}

/**
 * Opt-in extension point: base features stay untouched unless `enabled` is true,
 * so existing models/normalisation continue to work byte-for-byte.
 */
export function extendFeatureVector(features, { enabled = false, onError = null } = {}) {
  if (!enabled) return features;
  try {
    return { ...features, ...deriveAutoFeatures(features) };
  } catch (error) {
    if (typeof onError === "function") {
      try { onError(error); } catch { /* observer must not break the pipeline */ }
    }
    return { ...features, ...AUTO_FEATURE_DEFAULTS };
  }
}

/** Feature order to append to a model's existing featureOrder when enabled. */
export function autoFeatureOrder() {
  return [...AUTO_FEATURE_KEYS];
}
