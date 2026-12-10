/**
 * LOCKED FILE — auto-dev may never rewrite this module (see protected-lock.js).
 *
 * Bridge between the promoted feature module and the real training path.
 *
 * What it does
 *  - Loads docs/research-loop/auto-features.last-good.js (the file that the
 *    auto-dev loop only writes AFTER a clean promotion).
 *  - Exposes a small, defensive plan: {active, keys, derive} plus helpers that
 *    append those features to training records and to the model featureOrder.
 *
 * What it never does
 *  - It does not touch scoring: compareCandidateToBaseline, evaluateTinyModel,
 *    temperature calibration, the temporal-leak battery and the promotion rules
 *    stay byte-identical.
 *  - It never throws into the caller: any problem (missing file, syntax error,
 *    NaN/Infinity output, key/length mismatch, temporal-leak smell) degrades to
 *    the frozen baseline feature set, so a research suite can never break
 *    because of a bad feature module.
 *
 * Activation
 *  - MPL_AUTO_FEATURES=on|1  -> force on
 *  - MPL_AUTO_FEATURES=off|0 -> force off
 *  - unset                   -> auto: on only when a promoted module exists and
 *                               we are not inside a `node --test` process, so the
 *                               locked temporal-leak battery stays deterministic.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";

import { BASELINE_MODEL } from "../tiny-model.js";

const BASELINE_FEATURE_ORDER = BASELINE_MODEL.featureOrder;
import { pathToFileURL } from "node:url";

/**
 * Promoted-feature layout (stage 2):
 *   docs/research-loop/auto-features/<market>.last-good.js   <- canonical, per market
 *   docs/research-loop/auto-features/reverted/<market>...js  <- de-promoted evidence
 *   docs/research-loop/auto-features.last-good.js            <- LEGACY global, read-only fallback
 *
 * Backward compatibility: without MPL_MARKET the loader behaves exactly as before
 * (legacy global only); with MPL_MARKET it prefers the market file and only falls
 * back to the legacy global when the market file does not exist yet.
 */
export const LEGACY_PROMOTED_FEATURE_RELATIVE_PATH = "docs/research-loop/auto-features.last-good.js";
export const PROMOTED_FEATURE_DIR_RELATIVE_PATH = "docs/research-loop/auto-features";
export const REVERTED_FEATURE_DIR_RELATIVE_PATH = "docs/research-loop/auto-features/reverted";
/** @deprecated use LEGACY_PROMOTED_FEATURE_RELATIVE_PATH (kept for import compatibility) */
export const PROMOTED_FEATURE_RELATIVE_PATH = LEGACY_PROMOTED_FEATURE_RELATIVE_PATH;
export const MARKET_ENV = "MPL_MARKET";
export const KNOWN_MARKETS = Object.freeze(["crypto-futures-1h", "spot-upbit-4h", "kr-stock-1d", "us-stock-1d"]);

const MARKET_ALIASES = Object.freeze({
  "crypto-futures-1h": ["crypto-futures-1h", "crypto_futures_1h", "crypto-futures", "futures-1h", "futures"],
  "spot-upbit-4h": ["spot-upbit-4h", "spot_upbit_4h", "upbit-spot-4h", "spot", "upbit"],
  "kr-stock-1d": ["kr-stock-1d", "kr_stock_1d", "kr-stock", "kr"],
  "us-stock-1d": ["us-stock-1d", "us_stock_1d", "us-stock", "us"],
});

/** Canonical market id (unknown values return null so a typo can never poison a market). */
export function normalizeMarket(raw) {
  const value = String(raw ?? "").trim().toLowerCase();
  if (!value) return null;
  for (const [canonical, aliases] of Object.entries(MARKET_ALIASES)) {
    if (aliases.includes(value)) return canonical;
  }
  return null;
}

export function promotedPathFor(market) {
  if (!KNOWN_MARKETS.includes(market)) throw new Error(`unknown market: ${market}`);
  return `${PROMOTED_FEATURE_DIR_RELATIVE_PATH}/${market}.last-good.js`;
}

export function revertedDirFor() {
  return REVERTED_FEATURE_DIR_RELATIVE_PATH;
}

/**
 * Resolution order: market file -> legacy global (fallback only).
 * @returns {{market:string|null, source:"market"|"legacy-global"|"none", modulePath:string|null, legacyFallback:boolean}}
 */
export function resolvePromotedModule({ labRoot = process.cwd(), env = process.env } = {}) {
  const market = normalizeMarket(env?.[MARKET_ENV]);
  const marketPath = market ? resolve(labRoot, promotedPathFor(market)) : null;
  const legacyPath = resolve(labRoot, LEGACY_PROMOTED_FEATURE_RELATIVE_PATH);
  if (marketPath && existsSync(marketPath)) {
    return { market, source: "market", modulePath: marketPath, legacyFallback: false };
  }
  if (existsSync(legacyPath)) {
    return { market, source: "legacy-global", modulePath: legacyPath, legacyFallback: Boolean(market) };
  }
  return { market, source: "none", modulePath: marketPath ?? legacyPath, legacyFallback: false };
}
export const AUTO_FEATURE_LIMIT = 8;
export const MAX_AUTO_FEATURES = 24;
export const ACTIVATION_ENV = "MPL_AUTO_FEATURES";

/**
 * Temporal-leak smells. These are intentionally narrow (camelCase forward-looking
 * field names and label/outcome access) and are evaluated on comment-stripped
 * source, so prose such as "crypto-futures-1h" or "short/long horizon" cannot
 * disable the overlay.
 */
const LEAK_PATTERNS = Object.freeze([
  /\bfuture[A-Z]\w*\b/,            // futureClose, futureReturn, futureCandles
  /\bfuture\s*\[/,                 // future[...]
  /\bnext(?:Close|Bar|Candle|Return|High|Low|Open)\b/i,
  /\blabel\s*[.[]/,                // label.direction / label["direction"]
  /\boutcomes?\s*[.[]/,            // outcome.return
  /\brealized(?:Return|Move)\b/i,
  /\bhorizon\s*[.[]/,              // horizon[0]
]);

/** Strip comments before leak detection (same intent as the router's static gate). */
function stripComments(code) {
  const source = String(code ?? "");
  let output = "";
  let state = "code";
  let quote = "";
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    const next = source[index + 1];
    if (state === "code") {
      if (char === "/" && next === "/") { state = "line"; index += 1; continue; }
      if (char === "/" && next === "*") { state = "block"; index += 1; continue; }
      if (char === '"' || char === "'" || char === "`") { state = "string"; quote = char; output += char; continue; }
      output += char;
      continue;
    }
    if (state === "line") { if (char === "\n") { state = "code"; output += char; } continue; }
    if (state === "block") { if (char === "*" && next === "/") { state = "code"; index += 1; } continue; }
    if (char === "\\") { output += char + (next ?? ""); index += 1; continue; }
    if (char === quote) { state = "code"; quote = ""; }
    output += char;
  }
  return output;
}

const VALIDATION_FIXTURES = Object.freeze([
  {},
  null,
  Object.freeze({ return5: 0.01, return20: 0.004, emaGap: 0.002, rsiCentered: 8, atrPct: 0.01, volumeRatio: 1.2 }),
  Object.freeze({ return5: Number.NaN, return20: Number.POSITIVE_INFINITY, volumeRatio: -2, fundingRate: 1e6 }),
]);

function finiteOrNull(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** Resolve whether the overlay should run for this process. */
export function overlayActivation({ env = process.env, hasPromotedModule } = {}) {
  const raw = String(env?.[ACTIVATION_ENV] ?? "").trim().toLowerCase();
  if (["on", "1", "true", "yes"].includes(raw)) return { active: true, reason: "forced_on" };
  if (["off", "0", "false", "no"].includes(raw)) return { active: false, reason: "forced_off" };
  if (!hasPromotedModule) return { active: false, reason: "no_promoted_features" };
  const insideTestRunner = Boolean(env?.NODE_TEST_CONTEXT)
    || process.argv.some((arg) => arg === "--test" || arg.startsWith("--test-"));
  if (insideTestRunner) return { active: false, reason: "test_runner_isolation" };
  return { active: true, reason: "auto_promoted" };
}

const planCache = new Map();

function makeInactivePlan(reason, modulePath = null, extra = {}) {
  return { active: false, reason, keys: [], derive: null, digest: null, modulePath, warnings: [], ...extra };
}

/** Cheap activation check (no import). Useful for logging / tests. */
export function shouldActivateOverlay({ labRoot = process.cwd(), env = process.env, force = null } = {}) {
  const resolved = resolvePromotedModule({ labRoot, env });
  if (force === true) return { active: true, reason: "forced_inline", ...resolved };
  if (force === false) return { active: false, reason: "forced_off_inline", ...resolved };
  const activation = overlayActivation({ env, hasPromotedModule: resolved.source !== "none" });
  const reason = activation.active && resolved.legacyFallback
    ? "auto_promoted_legacy_fallback"
    : activation.reason;
  return { ...activation, reason, ...resolved };
}

/**
 * Load (and memoise) the promoted plan.
 * Any failure returns an inactive plan instead of throwing.
 * @returns {Promise<{active:boolean, reason:string, keys:string[], derive:Function|null, digest:string|null, modulePath:string|null, warnings:string[]}>}
 */
export async function loadAutoFeaturePlan({ labRoot = process.cwd(), env = process.env, force = null, baseOrder = null } = {}) {
  const activation = shouldActivateOverlay({ labRoot, env, force });
  const { modulePath, market = null, source = "none", legacyFallback = false } = activation;
  const meta = { market, source, legacyFallback };
  const inactivePlan = (reason, path = modulePath, extra = {}) => makeInactivePlan(reason, path, { ...meta, ...extra });
  if (!activation.active) return inactivePlan(activation.reason, modulePath);

  let stamp;
  try {
    const info = statSync(modulePath);
    stamp = `${info.mtimeMs}:${info.size}`;
  } catch {
    return inactivePlan("promoted_module_unreadable", modulePath);
  }
  // Cache key must include the resolution identity: the same physical file may be
  // reached as a legacy fallback for one market and as the market module for
  // another, and the returned plan carries that metadata. Keying on the path
  // alone leaked the first market's {market, source, legacyFallback} to the rest.
  const cacheKey = `${modulePath}#${market ?? ""}#${source}`;
  const cached = planCache.get(cacheKey);
  if (cached && cached.stamp === stamp) return cached.plan;

  const warnings = [];
  try {
    // NOTE: keep this named `moduleText` — `source` is the resolution kind
    // ("market" | "legacy-global" | "none") and is part of the returned plan.
    const moduleText = readFileSync(modulePath, "utf8");
    const analyzable = stripComments(moduleText);
    for (const pattern of LEAK_PATTERNS) {
      if (pattern.test(analyzable)) {
        const plan = inactivePlan(`temporal_leak_smell:${pattern.source}`, modulePath);
        planCache.set(cacheKey, { stamp, plan });
        return plan;
      }
    }
    const digest = createHash("sha256").update(moduleText).digest("hex").slice(0, 16);
    const module = await import(`${pathToFileURL(modulePath).href}?v=${digest}-${stamp}`);
    const derive = module.deriveAutoFeatures;
    if (typeof derive !== "function") return inactivePlan("missing_deriveAutoFeatures", modulePath);

    let keys = Array.isArray(module.AUTO_FEATURE_KEYS) ? module.AUTO_FEATURE_KEYS.map(String) : null;
    if (!keys || keys.length === 0) {
      const probe = derive({});
      keys = probe && typeof probe === "object" && !Array.isArray(probe) ? Object.keys(probe) : [];
      warnings.push("keys_inferred_from_output");
    }
    if (keys.length === 0 || keys.length > MAX_AUTO_FEATURES) return inactivePlan(`invalid_feature_key_count:${keys.length}`, modulePath, { digest });
    if (new Set(keys).size !== keys.length) return inactivePlan("duplicate_feature_keys", modulePath, { digest });
    if (Array.isArray(baseOrder) && keys.some((key) => baseOrder.includes(key))) {
      return inactivePlan("feature_key_collision_with_baseline", modulePath, { digest });
    }

    // Output contract: finite, bounded, stable across hostile fixtures.
    let referenceKeys = null;
    for (const [index, fixture] of VALIDATION_FIXTURES.entries()) {
      let output;
      try {
        output = derive(fixture);
      } catch {
        return inactivePlan(`derive_threw_on_fixture_${index}`, modulePath, { digest });
      }
      if (!output || typeof output !== "object" || Array.isArray(output)) {
        return inactivePlan(`non_object_output_fixture_${index}`, modulePath, { digest });
      }
      const produced = Object.keys(output).sort();
      if (referenceKeys === null) referenceKeys = produced;
      else if (produced.join(",") !== referenceKeys.join(",")) return inactivePlan("unstable_output_keys", modulePath, { digest });
      for (const key of keys) {
        const value = finiteOrNull(output[key]);
        if (value === null) return inactivePlan(`non_finite_output:${key}`, modulePath, { digest });
        if (Math.abs(value) > AUTO_FEATURE_LIMIT) return inactivePlan(`out_of_range_output:${key}`, modulePath, { digest });
      }
    }
    if (referenceKeys && referenceKeys.length !== keys.length) {
      warnings.push(`declared_keys_${keys.length}_emitted_${referenceKeys.length}`);
    }
    const plan = {
      active: true,
      reason: legacyFallback ? "promoted_features_legacy_fallback" : "promoted_features_loaded",
      keys, derive, digest, modulePath,
      market, source, legacyFallback,
      warnings: legacyFallback ? [...warnings, "legacy_global_fallback"] : warnings,
    };
    planCache.set(cacheKey, { stamp, plan });
    return plan;
  } catch (error) {
    return inactivePlan(`promoted_module_load_failed:${String(error?.message ?? error).slice(0, 120)}`, modulePath);
  }
}

/** Reset memoisation (tests / hot reload). */
export function resetAutoFeaturePlanCache() {
  planCache.clear();
}

/** Append the promoted features to one feature object. Never throws. */
export function augmentFeatures(features, plan) {
  if (!plan?.active || typeof plan.derive !== "function") return features;
  const base = features && typeof features === "object" ? features : {};
  let derived;
  try {
    derived = plan.derive(base);
  } catch {
    derived = null;
  }
  if (!derived || typeof derived !== "object") return base;
  const next = { ...base };
  for (const key of plan.keys) {
    const value = finiteOrNull(derived[key]);
    const clamped = value === null ? 0 : Math.max(-AUTO_FEATURE_LIMIT, Math.min(AUTO_FEATURE_LIMIT, value));
    next[key] = Object.is(clamped, -0) ? 0 : clamped;
  }
  return next;
}

/** Append the promoted features to every record (deterministic, order-preserving). */
export function augmentRecords(records, plan) {
  if (!plan?.active || !Array.isArray(records)) return records;
  return records.map((record) => {
    if (!record || typeof record !== "object" || !record.features) return record;
    const features = augmentFeatures(record.features, plan);
    return features === record.features ? record : { ...record, features };
  });
}

/** featureOrder = baseline order + promoted keys (no duplicates). */
export function resolveFeatureOrder(baseOrder, plan) {
  if (!Array.isArray(baseOrder)) throw new TypeError("baseOrder must be an array");
  if (!plan?.active || !Array.isArray(plan.keys) || plan.keys.length === 0) return [...baseOrder];
  const merged = [...baseOrder];
  for (const key of plan.keys) if (!merged.includes(key)) merged.push(key);
  return merged;
}

/** Convenience: one call that returns everything the training path needs. */
export async function prepareTrainingPlan({ labRoot = process.cwd(), baseOrder, env = process.env, force = null } = {}) {
  const plan = await loadAutoFeaturePlan({ labRoot, env, force, baseOrder });
  return {
    plan,
    featureOrder: resolveFeatureOrder(baseOrder, plan),
    augmentFeatures: (features) => augmentFeatures(features, plan),
    augmentRecords: (records) => augmentRecords(records, plan),
    active: Boolean(plan.active),
    keys: plan.active ? [...plan.keys] : [],
    reason: plan.reason,
  };
}

/**
 * The plan resolved once for this process. Consumers that cannot await
 * (buildTrainingRecords, trainTinySoftmaxModel) import this value instead of
 * re-resolving it, so the whole training run sees exactly one feature set.
 */
export const ACTIVE_TRAINING_PLAN = await loadAutoFeaturePlan({ baseOrder: BASELINE_FEATURE_ORDER });
