/**
 * Deterministic parameter resolution for the auto-dev loop.
 *
 * One single source of truth for:
 *   - the tunable parameter set and its bounds
 *   - clamping / normalisation
 *   - turning a natural-language hypothesis into concrete deltas
 *   - hashing a parameter set so two "same experiment, different wording"
 *     proposals can be recognised as the same experiment.
 *
 * Everything here is pure and dependency-free so it can be unit tested and so
 * the loop and the child script (apply-hypothesis-params.js) never disagree.
 */

import { createHash } from "node:crypto";

export const PARAM_KEYS = Object.freeze(["learningRate", "l2", "epochs", "patience", "maxTemperature"]);

export const PARAM_DEFAULTS = Object.freeze({
  learningRate: 0.025,
  l2: 0.06,
  epochs: 650,
  patience: 75,
  maxTemperature: 5,
});

export const PARAM_BOUNDS = Object.freeze({
  learningRate: [0.001, 0.2],
  l2: [0.0001, 0.5],
  epochs: [100, 2000],
  patience: [10, 300],
  maxTemperature: [0.5, 5],
});

const INT_KEYS = new Set(["epochs", "patience"]);

export function isParamKey(key) {
  return PARAM_KEYS.includes(key);
}

export function clampParam(key, value) {
  const bounds = PARAM_BOUNDS[key];
  if (!bounds) return null;
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  const clamped = Math.min(bounds[1], Math.max(bounds[0], num));
  return INT_KEYS.has(key) ? Math.round(clamped) : Number(clamped.toFixed(6));
}

/** Coerce a full parameter object into a clean, fully populated one. */
export function normalizeParams(raw, fallback = PARAM_DEFAULTS) {
  const out = {};
  for (const key of PARAM_KEYS) {
    const base = clampParam(key, raw?.[key]);
    out[key] = base ?? clampParam(key, fallback?.[key]) ?? PARAM_DEFAULTS[key];
  }
  return out;
}

/** Keep only known numeric keys; report everything that was dropped or clamped. */
export function sanitizeParams(raw) {
  const params = {};
  const warnings = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { params, warnings };
  for (const key of Object.keys(raw)) {
    if (!isParamKey(key)) {
      warnings.push(`param_unknown:${key}`);
      continue;
    }
    const value = Number(raw[key]);
    if (!Number.isFinite(value)) {
      warnings.push(`param_not_numeric:${key}`);
      continue;
    }
    const clamped = clampParam(key, value);
    params[key] = clamped;
    if (clamped !== value) warnings.push(`param_clamped:${key}`);
  }
  return { params, warnings };
}

export function paramChanges(before, after) {
  const changes = [];
  for (const key of PARAM_KEYS) {
    const from = Number(before?.[key]);
    const to = Number(after?.[key]);
    if (!Number.isFinite(to)) continue;
    if (Number.isFinite(from) && from === to) continue;
    changes.push({ key, from: Number.isFinite(from) ? from : null, to });
  }
  return changes;
}

/** Stable hash of a parameter set (only the tunable keys, sorted, 12 chars). */
export function paramsHash(params) {
  const normalized = normalizeParams(params ?? {});
  const payload = PARAM_KEYS.map((key) => `${key}=${normalized[key]}`).join(",");
  return createHash("sha256").update(payload).digest("hex").slice(0, 12);
}

/** Stable hash of a feature module source (null when there is no code). */
export function codeDigestOf(code) {
  if (typeof code !== "string" || code.length === 0) return null;
  return createHash("sha256").update(code).digest("hex").slice(0, 12);
}

/* ------------------------------------------------------------------ *
 * Natural language -> parameter deltas (deterministic, ordered rules)
 * ------------------------------------------------------------------ */

const INTENT_RULES = Object.freeze([
  {
    key: "l2",
    direction: "up",
    delta: 1.25,
    patterns: [/\b(?:raise|increase|higher|stronger|more|bump)\b[^.]{0,28}\bl2\b/, /\bstronger regularisation|\bstronger regularization\b/, /\bmore regularisation|\bmore regularization\b/],
  },
  {
    key: "l2",
    direction: "down",
    delta: 0.8,
    patterns: [/\b(?:lower|reduce|decrease|weaker|less|drop)\b[^.]{0,28}\bl2\b/, /\bweaker regularisation|\bweaker regularization\b/, /\bless regularisation|\bless regularization\b/],
  },
  {
    key: "learningRate",
    direction: "down",
    delta: 0.8,
    patterns: [/\b(?:lower|reduce|decrease|smaller|halve|drop)\b[^.]{0,28}\b(?:learning\s?rate|lr)\b/],
  },
  {
    key: "learningRate",
    direction: "up",
    delta: 1.2,
    patterns: [/\b(?:raise|increase|higher|larger|bump)\b[^.]{0,28}\b(?:learning\s?rate|lr)\b/],
  },
  {
    key: "maxTemperature",
    direction: "down",
    delta: 0.8,
    patterns: [/\b(?:lower|reduce|decrease|smaller|drop|cap)\b[^.]{0,28}\b(?:max\s?temperature|temperature\s?(?:cap|ceiling|search))\b/],
  },
  {
    key: "maxTemperature",
    direction: "up",
    delta: 1.25,
    patterns: [/\b(?:raise|increase|higher|widen|bump)\b[^.]{0,28}\b(?:max\s?temperature|temperature\s?(?:cap|ceiling|search))\b/],
  },
  {
    key: "epochs",
    direction: "up",
    delta: 1.5,
    patterns: [/\b(?:more|increase|raise|longer)\b[^.]{0,20}\bepochs?\b/],
  },
  {
    key: "epochs",
    direction: "down",
    delta: 0.7,
    patterns: [/\b(?:fewer|less|reduce|shorter)\b[^.]{0,20}\bepochs?\b/],
  },
]);

const MULTIPLIER = /\bx\s*(\d+(?:\.\d+)?)\b/i;

function multiplierFor(text) {
  const match = MULTIPLIER.exec(String(text ?? ""));
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) && value > 0 && value !== 1 ? value : null;
}

/**
 * Extract at most one parameter delta per key from free text.
 * @returns {{params:object, changes:Array, intents:Array, matched:boolean}}
 */
export function parseIntentParams(text, current) {
  const source = String(text ?? "").toLowerCase();
  const base = normalizeParams(current ?? {});
  const next = { ...base };
  const intents = [];
  const seen = new Set();
  const explicitMultiplier = multiplierFor(source);
  for (const rule of INTENT_RULES) {
    if (seen.has(rule.key)) continue;
    if (!rule.patterns.some((pattern) => pattern.test(source))) continue;
    seen.add(rule.key);
    const multiplier = explicitMultiplier ?? rule.delta;
    // The rule delta already encodes the direction (1.25 up / 0.8 down).
    next[rule.key] = clampParam(rule.key, next[rule.key] * multiplier);
    intents.push({ key: rule.key, direction: rule.direction, multiplier });
  }
  return { params: next, changes: paramChanges(base, next), intents, matched: intents.length > 0 };
}

/**
 * Single entry point used by the loop and the child script.
 *
 * Order of precedence:
 *   1. explicit numeric params from the AI payload (already sanitised upstream)
 *   2. natural-language intent extracted from hypothesis + notes
 *   3. no change
 *
 * A proposal whose explicit params object is EMPTY must fall through to (2) —
 * that was the historical bug (`{}` is truthy, so intent parsing was dead code).
 */
export function resolveParams({ explicit, intentText, current }) {
  const base = normalizeParams(current ?? {});
  const sanitized = sanitizeParams(explicit ?? {});
  const explicitKeys = Object.keys(sanitized.params);
  if (explicitKeys.length > 0) {
    const merged = { ...base };
    for (const key of explicitKeys) merged[key] = sanitized.params[key];
    return {
      params: normalizeParams(merged, base),
      changes: paramChanges(base, merged),
      source: "explicit",
      intents: [],
      warnings: sanitized.warnings,
    };
  }
  const intent = parseIntentParams(intentText, base);
  return {
    params: intent.params,
    changes: intent.changes,
    source: intent.matched ? "intent" : "unchanged",
    intents: intent.intents,
    warnings: sanitized.warnings,
  };
}
