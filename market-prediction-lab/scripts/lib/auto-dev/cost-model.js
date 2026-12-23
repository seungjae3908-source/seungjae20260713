/**
 * LOCKED FILE — auto-dev may never rewrite this module.
 *
 * Cost-aware OBSERVATION layer (stage-2b).
 *
 * What this is:
 *   A pure, side-effect-free estimator that turns a suite artifact's confusion
 *   matrix + a static per-market cost table (docs/research-loop/costs.json) into
 *   EV / turnover / NO-TRADE telemetry.
 *
 * What this is NOT:
 *   It never touches scoring, calibration, the suite's promotion rules or the
 *   auto-dev gate. `gating: false` is baked into every result, and the loop only
 *   records the numbers. A cycle may still be PROMOTED with a negative EV.
 *
 * Why: classification metrics (accuracy/macroF1/logLoss) are cost-blind. A model
 * that is right 52% of the time on a 120bp move while paying 20bp round-trip is
 * barely break-even, and one that is right 60% of the time on a 120bp move while
 * trading every bar is profitable only if the cost assumption holds. Making that
 * arithmetic visible every cycle is the prerequisite for ever gating on it.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export const COSTS_RELATIVE_PATH = "docs/research-loop/costs.json";
export const COST_MODEL_VERSION = "cost-model-v1";

/** Fallback table used when costs.json is missing or unreadable (never throws). */
export const DEFAULT_ROUND_TRIP_BPS = Object.freeze({
  "crypto-futures-1h": 12,
  "spot-upbit-4h": 20,
  "kr-stock-1d": 33,
  "us-stock-1d": 6,
});

export const DEFAULT_HORIZON_MOVE_BPS = Object.freeze({
  "crypto-futures-1h": 120,
  "spot-upbit-4h": 180,
  "kr-stock-1d": 300,
  "us-stock-1d": 350,
});

const CLASSES = Object.freeze(["bullish", "neutral", "bearish"]);

function finiteOrNull(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function round(value, digits = 3) {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** Sums a confusion matrix column (predicted counts) — returns null if unusable. */
export function predictedCounts(confusion) {
  if (!confusion || typeof confusion !== "object") return null;
  const counts = { bullish: 0, neutral: 0, bearish: 0 };
  let total = 0;
  for (const actual of CLASSES) {
    const row = confusion[actual];
    if (!row || typeof row !== "object") return null;
    for (const predicted of CLASSES) {
      const value = finiteOrNull(row[predicted]);
      if (value === null) return null;
      counts[predicted] += value;
      total += value;
    }
  }
  if (total <= 0) return null;
  return { ...counts, total };
}

/**
 * Directional trading statistics derived from a confusion matrix.
 * "neutral" predictions are treated as NO-TRADE (flat), which is how the label
 * band already behaves; bullish/bearish predictions are treated as one unit of
 * exposure in that direction.
 */
export function extractDirectionalStats(metrics) {
  const confusion = metrics?.confusion;
  const columns = predictedCounts(confusion);
  if (!columns) return null;
  const trades = columns.bullish + columns.bearish;
  const noTrade = columns.neutral;
  const hits = finiteOrNull(confusion?.bullish?.bullish) ?? 0;
  const hitsBearish = finiteOrNull(confusion?.bearish?.bearish) ?? 0;
  const directionalHits = hits + hitsBearish;
  const sampleCount = columns.total;
  const hitRate = trades > 0 ? directionalHits / trades : null;
  return {
    sampleCount,
    trades,
    noTrade,
    directionalHits,
    hitRate: hitRate === null ? null : round(hitRate, 6),
    tradeRate: round(trades / sampleCount, 6),
    noTradeRatio: round(noTrade / sampleCount, 6),
    predicted: { bullish: columns.bullish, neutral: columns.neutral, bearish: columns.bearish },
  };
}

/** Resolve the cost entry for a market, falling back to the built-in defaults. */
export function resolveMarketCost(config, market) {
  const entry = config?.markets?.[market] ?? null;
  const roundTripBps = finiteOrNull(entry?.roundTripBps) ?? DEFAULT_ROUND_TRIP_BPS[market] ?? null;
  const assumedHorizonMoveBps = finiteOrNull(entry?.assumedHorizonMoveBps) ?? DEFAULT_HORIZON_MOVE_BPS[market] ?? null;
  return {
    market,
    source: entry ? "costs.json" : "builtin_default",
    roundTripBps,
    assumedHorizonMoveBps,
    longOnly: entry?.longOnly ?? null,
    components: entry?.components ?? null,
  };
}

/**
 * Estimate economics for ONE evaluation slice.
 *
 * Model: a directional trade wins +move, loses -move; cost is paid round-trip.
 *   breakevenHitRate = 0.5 * (1 + roundTrip/move)
 *   evBpsPerTrade    = (2*hitRate - 1) * move - roundTrip
 *   evBpsPerSignal   = evBpsPerTrade * tradeRate   (per evaluated bar, so
 *                      overlapping labels do not inflate the number)
 */
export function estimateEconomics({ market, metrics, cost, meta = {} }) {
  const resolvedCost = cost ?? resolveMarketCost(null, market);
  const stats = extractDirectionalStats(metrics);
  const base = {
    observational: true,
    gating: false,
    modelVersion: COST_MODEL_VERSION,
    market,
    costSource: resolvedCost.source,
    roundTripBps: resolvedCost.roundTripBps,
    assumedHorizonMoveBps: resolvedCost.assumedHorizonMoveBps,
    longOnly: resolvedCost.longOnly,
    ...meta,
  };
  if (!stats) {
    return { ...base, available: false, reason: "confusion_matrix_unavailable" };
  }
  const roundTripBps = resolvedCost.roundTripBps;
  const moveBps = resolvedCost.assumedHorizonMoveBps;
  if (!Number.isFinite(roundTripBps) || !Number.isFinite(moveBps) || moveBps <= 0) {
    return { ...base, available: false, reason: "cost_or_move_assumption_unavailable", stats };
  }
  const breakevenHitRate = round(0.5 * (1 + roundTripBps / moveBps), 6);
  const hitRate = stats.hitRate;
  const grossEdgeBps = hitRate === null ? null : (2 * hitRate - 1) * moveBps;
  const evBpsPerTrade = grossEdgeBps === null ? null : round(grossEdgeBps - roundTripBps, 2);
  const evBpsPerSignal = evBpsPerTrade === null ? null : round(evBpsPerTrade * stats.tradeRate, 2);
  const notes = [];
  if (stats.trades === 0) notes.push("no_directional_predictions_all_neutral");
  if (hitRate !== null && breakevenHitRate !== null && hitRate < breakevenHitRate) notes.push("hit_rate_below_cost_breakeven");
  if (resolvedCost.longOnly === true) notes.push("long_only_market_bearish_signals_not_executable");
  return {
    ...base,
    available: true,
    stats,
    breakevenHitRate,
    hitRateMarginBps: hitRate === null ? null : round((hitRate - breakevenHitRate) * moveBps, 2),
    grossEdgeBps: grossEdgeBps === null ? null : round(grossEdgeBps, 2),
    evBpsPerTrade,
    evBpsPerSignal,
    turnoverProxy: stats.tradeRate,
    expectedTradesPer100Bars: round(stats.tradeRate * 100, 2),
    noTradeRatio: stats.noTradeRatio,
    notes,
  };
}

/** Read + validate costs.json. Never throws; returns {config, warnings}. */
export function loadCostConfig(labRoot = process.cwd()) {
  const absPath = resolve(labRoot, COSTS_RELATIVE_PATH);
  if (!existsSync(absPath)) return { config: null, path: COSTS_RELATIVE_PATH, warnings: ["costs_file_missing"] };
  try {
    const config = JSON.parse(readFileSync(absPath, "utf8"));
    if (!config || typeof config !== "object" || typeof config.markets !== "object") {
      return { config: null, path: COSTS_RELATIVE_PATH, warnings: ["costs_file_invalid_shape"] };
    }
    const warnings = [];
    for (const market of Object.keys(DEFAULT_ROUND_TRIP_BPS)) {
      if (!config.markets[market]) warnings.push(`cost_entry_missing:${market}`);
    }
    return { config, path: COSTS_RELATIVE_PATH, warnings };
  } catch (error) {
    return { config: null, path: COSTS_RELATIVE_PATH, warnings: [`costs_file_unreadable:${String(error?.message ?? error).slice(0, 80)}`] };
  }
}

/**
 * Pull the evaluated metrics node out of whatever artifact shape the target
 * writes (derivatives v2Test, spot/stock candidateTest).
 */
export function extractMetricsNode(suiteResult, target) {
  if (!suiteResult || typeof suiteResult !== "object" || !target) return null;
  let node = suiteResult;
  for (const key of target.modelPath ?? []) {
    if (node === null || typeof node !== "object") return null;
    node = node[key];
  }
  if (!node || typeof node !== "object") return null;
  return node[target.metricsKey] ?? node.v2Test ?? node.candidateTest ?? null;
}
