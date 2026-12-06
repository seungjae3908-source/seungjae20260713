/**
 * COST TABLE PARITY AUDIT (P2-COSTS-CONFIG-PARITY)
 *
 * Purpose: make the *declared* round-trip cost and the *component* arithmetic in
 * docs/research-loop/costs.json comparable in a machine-readable way.
 *
 * Why this exists:
 *   `scripts/lib/auto-dev/trading-gate.js` already computes a reference sum and
 *   emits a human-readable warning string, and `cost-model.js` keeps fallback
 *   defaults that duplicate the table. Neither surfaces the drift as data, so a
 *   difference (e.g. futures declared 12 bps vs components implying 13 bps)
 *   lives only in log lines nobody diffs.
 *
 * What this is NOT:
 *   - It never reprices anything: `repriced: false`, and the declared value is
 *     always reported unchanged. A numeric reconciliation is an operator policy
 *     decision, not something a script may silently apply.
 *   - It is not a promotion gate: `gating: false`. Net PnL was computed with the
 *     declared value; this audit only records parity.
 *   - It never writes to costs.json (protected file).
 *
 * Units: every value here is BPS (1 bp = 0.01% of notional). The declared table
 * value is per round trip; sell-only tax is counted once; funding is per round
 * trip. Nothing is converted to percent or currency.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export const COST_TABLE_PARITY_VERSION = "cost-table-parity-v1";
export const COST_TABLE_PATH = "docs/research-loop/costs.json";

/** Same arithmetic as trading-gate's reference sum: per-side items count twice. */
export function componentRoundTripBps(components) {
  if (!components || typeof components !== "object") return null;
  const numeric = (value) => {
    if (value === null || value === undefined || value === "") return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  };
  const perSide = [
    numeric(components.feeBpsPerSide),
    numeric(components.commissionBpsPerSide),
    numeric(components.spreadBpsPerSide),
    numeric(components.slippageBpsPerSide),
  ];
  if (perSide.every((value) => value === null)) return null;
  const sideSum = perSide.reduce((sum, value) => sum + (value ?? 0), 0);
  const tax = numeric(components.sellTaxBpsSell) ?? 0;
  const funding = numeric(components.fundingBpsPerRoundTrip) ?? 0;
  return Number((sideSum * 2 + tax + funding).toFixed(2));
}

export const COST_PARITY_TOLERANCE_BPS = 0.5;

/**
 * @param {{markets?: Record<string, any>, modelVersion?: string}|null} raw parsed costs.json
 * @param {{fallbackRoundTripBps?: Record<string, number>}} [options]
 */
export function auditCostTableParity(raw, options = {}) {
  const fallback = options.fallbackRoundTripBps ?? {};
  const marketsRaw = raw && typeof raw === "object" && raw.markets && typeof raw.markets === "object" ? raw.markets : {};
  const markets = Object.entries(marketsRaw).map(([id, entry]) => {
    const declaredSource = entry?.roundTripBps;
    const declared = declaredSource === null || declaredSource === undefined || declaredSource === ""
      ? null
      : (Number.isFinite(Number(declaredSource)) ? Number(declaredSource) : null);
    const composed = componentRoundTripBps(entry?.components);
    const deltaBps = declared !== null && composed !== null ? Number((composed - declared).toFixed(2)) : null;
    const status = declared === null || composed === null
      ? "MISSING_COMPONENTS"
      : Math.abs(deltaBps) <= COST_PARITY_TOLERANCE_BPS
        ? "CONSISTENT"
        : "COMPONENT_SUM_DRIFT";
    const fallbackBps = Number.isFinite(Number(fallback[id])) ? Number(fallback[id]) : null;
    return Object.freeze({
      id,
      unit: "BPS",
      declaredRoundTripBps: declared,
      componentRoundTripBps: composed,
      deltaBps,
      status,
      assumedHorizonMoveBps: Number.isFinite(Number(entry?.assumedHorizonMoveBps)) ? Number(entry.assumedHorizonMoveBps) : null,
      longOnly: entry?.longOnly === true,
      fallbackRoundTripBps: fallbackBps,
      fallbackMatchesDeclared: declared !== null && fallbackBps !== null ? fallbackBps === declared : null,
    });
  });

  const drift = markets.filter((row) => row.status === "COMPONENT_SUM_DRIFT");
  const missing = markets.filter((row) => row.status === "MISSING_COMPONENTS");
  const fallbackDrift = markets.filter((row) => row.fallbackMatchesDeclared === false);
  const modelVersion = typeof raw?.modelVersion === "string" && raw.modelVersion.trim() ? raw.modelVersion.trim() : null;

  return Object.freeze({
    schemaVersion: COST_TABLE_PARITY_VERSION,
    modelVersion,
    markets: Object.freeze(markets),
    summary: Object.freeze({
      markets: markets.length,
      consistent: markets.filter((row) => row.status === "CONSISTENT").length,
      drift: drift.length,
      missingComponents: missing.length,
      driftMarkets: Object.freeze(drift.map((row) => row.id)),
      missingMarkets: Object.freeze(missing.map((row) => row.id)),
      fallbackMismatchMarkets: Object.freeze(fallbackDrift.map((row) => row.id)),
      declaredTotalBps: markets.reduce((sum, row) => sum + (row.declaredRoundTripBps ?? 0), 0),
      composedTotalBps: markets.reduce((sum, row) => sum + (row.componentRoundTripBps ?? 0), 0),
    }),
    repriced: false,
    gating: false,
    meaning: "PARITY_AUDIT_ONLY_NO_REPRICING",
    note: "선언값은 그대로 보고한다. 구성 항목과의 차이는 운영자 정책 결정 사항이며, 이 모듈은 값을 바꾸지 않는다.",
  });
}

/** Reads the protected costs.json (read-only) and audits it. Never throws. */
export function loadCostTableParity(labRoot, options = {}) {
  const abs = resolve(labRoot, COST_TABLE_PATH);
  if (!existsSync(abs)) {
    return Object.freeze({
      schemaVersion: COST_TABLE_PARITY_VERSION,
      modelVersion: null,
      markets: Object.freeze([]),
      summary: Object.freeze({
        markets: 0, consistent: 0, drift: 0, missingComponents: 0,
        driftMarkets: Object.freeze([]), missingMarkets: Object.freeze([]),
        fallbackMismatchMarkets: Object.freeze([]),
        declaredTotalBps: 0, composedTotalBps: 0,
      }),
      repriced: false,
      gating: false,
      meaning: "PARITY_AUDIT_ONLY_NO_REPRICING",
      note: "costs.json not found — 파싱 실패를 0% 또는 정상으로 대체하지 않는다.",
      tablePresent: false,
    });
  }
  let raw = null;
  try {
    raw = JSON.parse(readFileSync(abs, "utf8"));
  } catch {
    raw = null;
  }
  const audited = auditCostTableParity(raw, options);
  return Object.freeze({ ...audited, tablePresent: true });
}
