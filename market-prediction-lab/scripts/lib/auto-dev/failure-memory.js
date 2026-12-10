/**
 * LOCKED FILE — auto-dev may never rewrite this module.
 *
 * Failure Memory: compresses docs/research-loop/history.jsonl into a short,
 * deterministic prompt block so the next cycle does not repeat the same
 * regressing approach, and is pushed toward logLoss/ECE gains while keeping
 * accuracy/macroF1 intact.
 */

import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";

import { paramsHash, codeDigestOf } from "./param-intent.js";

export { paramsHash as paramsHashOf, codeDigestOf };

export const REGRESSION_REASON_FAMILIES = Object.freeze({
  macro_f1_regressed: /macro_f1_regress/i,
  accuracy_regressed: /accuracy_regress/i,
  log_loss_regressed: /log_loss_regress/i,
  log_loss_improvement_insufficient: /log_loss_improvement_insufficient/i,
  syntax_check_failed: /syntax|check_failed|check_fail/i,
  temporal_test_failed: /temporal|leak/i,
  suite_failed: /suite_fail|technical_fail/i,
  auto_code_rejected: /code_reject|invalid_module|code_no_improvement/i,
  protected_file_violation: /protected/i,
});

/** Parse JSONL while tolerating truncated/garbage lines. */
export async function readHistory(historyPath, { limit = 200 } = {}) {
  if (!existsSync(historyPath)) return [];
  let raw;
  try {
    raw = await readFile(historyPath, "utf8");
  } catch {
    return [];
  }
  const entries = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") entries.push(parsed);
    } catch {
      /* ignore malformed history lines */
    }
  }
  return entries.slice(-limit);
}

/** Collapse wording differences that should not count as a new hypothesis. */
export function normalizeHypothesis(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Signature inputs.
 *
 * v1 (legacy) = target|focus|raw-hypothesis  — kept byte-identical so the 33
 *               existing history entries keep their recorded signatures.
 * v2          = target|focus|normalized-hypothesis|p=<paramsHash>|c=<codeDigest>
 *               so "the same experiment with new prose" is the SAME signature.
 */
export function signatureInputs(entry) {
  const target = entry?.target ?? "";
  const focus = entry?.focus ?? "";
  const hypothesis = entry?.hypothesis ?? "";
  const pHash = typeof entry?.paramsHash === "string" && entry.paramsHash ? entry.paramsHash : null;
  const cDigest = typeof entry?.codeDigest === "string" && entry.codeDigest ? entry.codeDigest : null;
  if (!pHash && !cDigest) {
    return { version: 1, payload: [target, focus, hypothesis].join("|") };
  }
  return {
    version: 2,
    payload: [target, focus, normalizeHypothesis(hypothesis), `p=${pHash ?? "none"}`, `c=${cDigest ?? "none"}`].join("|"),
  };
}

/** Experiment identity: parameters + code, deliberately EXCLUDING the prose. */
export function experimentKeyOf(entry) {
  if (typeof entry?.experimentKey === "string" && entry.experimentKey) return entry.experimentKey;
  const pHash = typeof entry?.paramsHash === "string" && entry.paramsHash ? entry.paramsHash : null;
  const cDigest = typeof entry?.codeDigest === "string" && entry.codeDigest ? entry.codeDigest : null;
  if (!pHash || !cDigest) return null;
  return `${entry?.target ?? ""}|p=${pHash}|c=${cDigest}`;
}

export function hypothesisSignature(entry) {
  const { payload } = signatureInputs(entry);
  return createHash("sha256").update(payload).digest("hex").slice(0, 12);
}


export function summarizeReasons(entries) {
  const counts = new Map();
  for (const entry of entries) {
    const reasons = Array.isArray(entry?.reasons) ? entry.reasons : [];
    for (const reason of reasons) {
      for (const [family, pattern] of Object.entries(REGRESSION_REASON_FAMILIES)) {
        if (pattern.test(String(reason))) {
          counts.set(family, (counts.get(family) ?? 0) + 1);
          break;
        }
      }
    }
    if (entry?.gate === "ROLLBACK" && Array.isArray(entry.reasons) === false) {
      counts.set("unknown_rollback", (counts.get("unknown_rollback") ?? 0) + 1);
    }
  }
  return Object.fromEntries([...counts.entries()].sort((a, b) => b[1] - a[1]));
}

function fmtParams(params) {
  if (!params || typeof params !== "object") return "n/a";
  const keys = ["learningRate", "l2", "epochs", "patience", "maxTemperature"];
  const parts = [];
  for (const key of keys) {
    if (Number.isFinite(Number(params[key]))) parts.push(`${key}=${Number(params[key])}`);
  }
  return parts.length ? parts.join(",") : "n/a";
}

function fmtMetrics(entry) {
  const metrics = entry?.metrics ?? entry?.after ?? null;
  if (!metrics || typeof metrics !== "object") return "";
  const pick = ["logLoss", "macroF1", "accuracy", "expectedCalibrationError"];
  const parts = [];
  for (const key of pick) {
    if (Number.isFinite(Number(metrics[key]))) parts.push(`${key}=${Number(metrics[key]).toFixed(4)}`);
  }
  return parts.length ? ` [${parts.join(" ")}]` : "";
}

/**
 * @returns {{text:string, stats:object, signatureOfLastRollbacks:string[]}}
 */
export function summarizeFailureMemory(entries, { maxRecent = 8 } = {}) {
  const recent = Array.isArray(entries) ? entries.slice(-maxRecent) : [];
  const all = Array.isArray(entries) ? entries : [];
  // 2차 게이트 이후 gate 는 PASS/ROLLBACK/SKIP/ABORT/PAPER_* 를 모두 가진다.
  const passes = all.filter((entry) => entry?.gate === "PASS" || entry?.gate === "PROMOTED").length;
  const rollbacks = all.filter((entry) => entry?.gate === "ROLLBACK").length;
  const skips = all.filter((entry) => entry?.gate === "SKIP").length;
  const pending = all.filter((entry) => entry?.gate === "PAPER_CANDIDATE" || entry?.gate === "PAPER_PENDING").length;
  const aborts = all.filter((entry) => entry?.gate === "ABORT").length;
  const reasonCounts = summarizeReasons(all);

  const lines = [];
  lines.push(`HISTORY: ${all.length} cycles total | PASS=${passes} ROLLBACK=${rollbacks} SKIP=${skips} PAPER_WAIT=${pending} ABORT=${aborts}`);

  if (recent.length > 0) {
    lines.push("RECENT CYCLES (oldest -> newest):");
    for (const entry of recent) {
      const ts = String(entry?.ts ?? "").slice(0, 19).replace("T", " ");
      const gate = entry?.gate ?? "UNKNOWN";
      const target = entry?.target ?? "n/a";
      const source = entry?.model ?? entry?.source ?? "n/a";
      const focus = entry?.focus ? ` focus=${entry.focus}` : "";
      const reasons = Array.isArray(entry?.reasons) && entry.reasons.length > 0 ? ` reasons=${entry.reasons.join(",")}` : "";
      const stage = entry?.failedStage ? ` failedStage=${entry.failedStage}` : "";
      lines.push(`- ${ts} ${gate} target=${target} model=${source}${focus}${stage}${reasons}${fmtMetrics(entry)}`);
      if (entry?.hypothesis) lines.push(`    hypothesis: ${String(entry.hypothesis).slice(0, 220)}`);
    }
  } else {
    lines.push("RECENT CYCLES: none yet (this is a cold start).");
  }

  const reasonSummary = Object.entries(reasonCounts);
  if (reasonSummary.length > 0) {
    lines.push(`FAILURE REASON COUNTS: ${reasonSummary.map(([family, count]) => `${family}×${count}`).join(", ")}`);
  }

  const lastRollbackSigs = all
    .filter((entry) => entry?.gate === "ROLLBACK")
    .slice(-3)
    .map((entry) => ({
      signature: entry?.signature ?? hypothesisSignature(entry),
      experimentKey: experimentKeyOf(entry),
      hypothesis: entry?.hypothesis ?? "",
      target: entry?.target ?? "",
    }));

  const guidance = [];
  if ((reasonCounts.macro_f1_regressed ?? 0) >= 1 && (reasonCounts.accuracy_regressed ?? 0) >= 1) {
    guidance.push("Repeated macroF1/accuracy regressions: do NOT trade them away for a smaller logLoss. Keep accuracy>=baseline-0.01 and macroF1>=baseline-0.02 while improving logLoss.");
  }
  if ((reasonCounts.log_loss_improvement_insufficient ?? 0) >= 2) {
    guidance.push("LogLoss gains have stalled: change the mechanism (calibration/temperature or class-prior balance), not just the learning rate.");
  }
  if ((reasonCounts.log_loss_regressed ?? 0) >= 1) {
    guidance.push("Last attempt raised logLoss: prefer conservative regularisation deltas (l2 x1.25 max, learningRate x0.8) over aggressive jumps.");
  }
  if ((reasonCounts.syntax_check_failed ?? 0) + (reasonCounts.temporal_test_failed ?? 0) >= 1) {
    guidance.push("Recent gates failed on syntax or temporal leakage: never reference future bars; keep the feature module pure and dependency-free.");
  }
  if ((reasonCounts.auto_code_rejected ?? 0) >= 1) {
    guidance.push("A previous code proposal was rejected by the deterministic validator: no imports, no Date/Math.random, bounded finite outputs only.");
  }
  if (lastRollbackSigs.length >= 2 && lastRollbackSigs.at(-1).signature === lastRollbackSigs.at(-2).signature) {
    guidance.push("The last two rollbacks share the same hypothesis signature: propose a materially different approach this cycle.");
  }
  const lastKeys = lastRollbackSigs.map((item) => item.experimentKey).filter(Boolean);
  if (lastKeys.length >= 2 && lastKeys.at(-1) === lastKeys.at(-2)) {
    guidance.push("The last two rollbacks share the same experiment (identical params AND identical feature code). That combination is hard-rejected now: change the parameter axis (l2 / learningRate / maxTemperature) or the feature set, not the wording.");
  }
  if (guidance.length === 0) {
    guidance.push("No dominant failure family yet: keep changes small and auditable, one mechanism per cycle.");
  }
  guidance.push("Balance objective: logLoss and ECE must improve (or hold) while accuracy and macroF1 stay within 0.01/0.02 of baseline.");

  lines.push("GUIDANCE:");
  for (const line of guidance) lines.push(`- ${line}`);

  return {
    text: lines.join("\n"),
    stats: { total: all.length, passes, rollbacks, skips, pending, aborts, reasonCounts },
    signatureOfLastRollbacks: lastRollbackSlugs(lastRollbackSigs),
  };
}

function lastRollbackSlugs(list) {
  return list.map((item) => item.hypothesis ? `${item.target}: ${String(item.hypothesis).slice(0, 80)}` : item.signature);
}
