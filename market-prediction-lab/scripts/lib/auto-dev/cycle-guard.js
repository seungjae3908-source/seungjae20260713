/**
 * Cycle guards for the auto-dev loop (change / duplicate / baseline rules).
 *
 * Kept in a separate, dependency-light module so the decisions that protect the
 * loop can be unit tested without running the training suites:
 *
 *   - no-change guard ....... a proposal that changes neither parameters nor the
 *                             feature module must never enter check/temporal/suite
 *   - duplicate guard ....... an experiment (same params AND same code) that
 *                             already ROLLBACKed must not be re-run just because
 *                             the hypothesis prose was reworded
 *   - fallback ladder ....... when the AI is unavailable, walk a deterministic
 *                             list of parameter intents instead of re-running the
 *                             same constant proposal forever
 *   - baseline rule ......... PROMOTED + real change only
 */

import { paramsHash, resolveParams, paramChanges, normalizeParams } from "./param-intent.js";

/** Deterministic fallback intents, tried in order when the AI is unavailable. */
export const FALLBACK_INTENTS = Object.freeze([
  "raise l2 x1.25",
  "lower l2 x0.8",
  "lower learning rate x0.8",
  "raise learning rate x1.2",
  "lower max temperature x0.8",
  "raise max temperature x1.25",
  "more epochs x1.5",
  "fewer epochs x0.7",
]);

export const SKIP_REASONS = Object.freeze({
  noChange: "no_change_detected",
  duplicate: "duplicate_experiment_blocked",
  ladderExhausted: "deterministic_ladder_exhausted",
});

function entryExperimentKey(entry) {
  if (!entry || typeof entry !== "object") return null;
  if (typeof entry.experimentKey === "string" && entry.experimentKey) return entry.experimentKey;
  // Only entries that recorded both hashes at proposal time are trustworthy;
  // older entries stored the params *after* a rollback, which is not the
  // attempted experiment.
  if (typeof entry.paramsHash === "string" && typeof entry.codeDigest === "string") {
    return `${entry.target ?? ""}|p=${entry.paramsHash}|c=${entry.codeDigest}`;
  }
  return null;
}

export function experimentKeyOf({ targetId, params, codeDigest }) {
  return `${targetId}|p=${paramsHash(params)}|c=${codeDigest ?? "none"}`;
}

/**
 * Latest history entry for the same experiment.
 * @returns {object|null}
 */
export function findLatestSameExperiment(history, experimentKey, { windowSize = 40 } = {}) {
  if (!Array.isArray(history) || !experimentKey) return null;
  const slice = history.slice(-Math.max(1, windowSize));
  for (let index = slice.length - 1; index >= 0; index -= 1) {
    const entry = slice[index];
    if (entryExperimentKey(entry) === experimentKey) return entry;
  }
  return null;
}

/**
 * @returns {{
 *   action: "run"|"skip",
 *   skipReason: string|null,
 *   paramsHash: string,
 *   codeDigest: string|null,
 *   experimentKey: string,
 *   changes: Array<{key:string,from:number|null,to:number}>,
 *   codeChanged: boolean,
 *   duplicate: object|null
 * }}
 */
export function evaluateGuards({
  targetId,
  resolved,
  activeParams,
  currentCodeDigest,
  candidateCodeDigest,
  history = [],
  allowDuplicate = false,
  windowSize = 40,
}) {
  const changes = resolved?.changes ?? paramChanges(activeParams, resolved?.params ?? activeParams);
  const codeDigest = candidateCodeDigest ?? currentCodeDigest ?? null;
  const codeChanged = Boolean(candidateCodeDigest && currentCodeDigest && candidateCodeDigest !== currentCodeDigest);
  const experimentKey = experimentKeyOf({ targetId, params: resolved?.params ?? activeParams, codeDigest });
  const base = {
    paramsHash: paramsHash(resolved?.params ?? activeParams),
    codeDigest,
    experimentKey,
    changes,
    codeChanged,
    duplicate: null,
  };

  if (changes.length === 0 && !codeChanged) {
    return { ...base, action: "skip", skipReason: SKIP_REASONS.noChange };
  }

  const latest = findLatestSameExperiment(history, experimentKey, { windowSize });
  const duplicate = latest ? { ts: latest.ts ?? null, gate: latest.gate ?? null, reasons: latest.reasons ?? [], hypothesis: latest.hypothesis ?? null } : null;
  if (duplicate && duplicate.gate === "ROLLBACK" && !allowDuplicate) {
    return { ...base, action: "skip", skipReason: SKIP_REASONS.duplicate, duplicate };
  }

  return { ...base, action: "run", skipReason: null, duplicate };
}

/**
 * Build the deterministic fallback proposal when the AI is unavailable.
 * Walks FALLBACK_INTENTS and returns the first rung that is not a known
 * duplicate and that actually moves a parameter.
 *
 * @returns {{exhausted:boolean, intent:string|null, rung:number, resolved:object|null, checked:Array}}
 */
export function buildFallbackProposal({ targetId, activeParams, currentCodeDigest, history = [], allowDuplicate = false, windowSize = 40 }) {
  const base = normalizeParams(activeParams ?? {});
  const checked = [];
  for (let rung = 0; rung < FALLBACK_INTENTS.length; rung += 1) {
    const intent = FALLBACK_INTENTS[rung];
    const resolved = resolveParams({ explicit: {}, intentText: intent, current: base });
    if (resolved.changes.length === 0) {
      checked.push({ rung: rung + 1, intent, status: "no_change_at_bound" });
      continue;
    }
    const key = experimentKeyOf({ targetId, params: resolved.params, codeDigest: currentCodeDigest });
    const latest = findLatestSameExperiment(history, key, { windowSize });
    if (latest && latest.gate === "ROLLBACK" && !allowDuplicate) {
      checked.push({ rung: rung + 1, intent, status: "duplicate_rollback", experimentKey: key });
      continue;
    }
    checked.push({ rung: rung + 1, intent, status: "selected", experimentKey: key });
    return { exhausted: false, intent, rung: rung + 1, resolved, checked };
  }
  return { exhausted: true, intent: null, rung: null, resolved: null, checked };
}

/** Baseline may only move on a real, promoted change. */
export function shouldPersistBaseline({ outcome, guardAction, changesCount }) {
  return outcome === "PROMOTED" && guardAction === "run" && Number(changesCount) > 0;
}
