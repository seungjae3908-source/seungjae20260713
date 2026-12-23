/**
 * LOCKED FILE — auto-dev may never rewrite this module.
 *
 * Rule 3 (grader protection): the evaluators, temporal-leak tests, syntax
 * checker, promotion logic and the CLI wrappers are hashed into a manifest.
 * Every cycle verifies the manifest BEFORE and AFTER it runs. Any change to a
 * protected path aborts the cycle instead of silently grading with a modified
 * referee.
 */

import { createHash } from "node:crypto";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve, dirname } from "node:path";

/** Files the auto-dev loop is allowed to rewrite. Everything else is read-only. */
export const MUTABLE_PATHS = Object.freeze(["src/features/auto-features.js"]);

/** Referes + protected surfaces. Do not shrink this list. */
export const PROTECTED_PATHS = Object.freeze([
  // graders / verifiers
  "scripts/check-all.js",
  "scripts/run-derivatives-suite.js",
  "scripts/run-upbit-spot-suite.js",
  "scripts/run-stock-market-suite.js",
  "scripts/apply-hypothesis-params.js",
  "scripts/run-research-loop.js",
  "scripts/auto-research-loop.js",
  "scripts/run-futures-generalization-suite.js",
  "scripts/run-stock-pnl-suite.js",
  "scripts/run-upbit-spot-pnl-suite.js",
  "scripts/run-stock-generalization-suite.js",
  "scripts/run-market-structure-suite.js",
  "scripts/run-shadow-cycle.js",
  // model / inference core (changing these silently changes the measurement)
  "src/tiny-model.js",
  "src/tiny-model-training.js",
  "src/training-dataset.js",
  "src/engine.js",
  "src/deployment-inference.js",
  "src/outcomes.js",
  "src/normalizers.js",
  "src/walk-forward.js",
  "src/derivatives-history.js",
  "src/synthetic-data.js",
  // promoted-feature → training-path bridge (writes only inside training features)
  "src/features/auto-feature-plan.js",
  // temporal-leak test battery + package wiring
  "package.json",
  "tests/derivatives-history.test.js",
  "tests/derivatives-normalized-compat.test.js",
  "tests/temporal-training-dataset.test.js",
  "tests/market-structure-history.test.js",
  "tests/model-ensemble.test.js",
  "tests/shadow-ledger.test.js",
  "tests/auto-dev-pipeline.test.js",
  "scripts/auto-dev-loop.js",
  // this pipeline's own referee-side modules
  "scripts/lib/auto-dev/dual-ai-router.js",
  "scripts/lib/auto-dev/failure-memory.js",
  "scripts/lib/auto-dev/protected-lock.js",
  "scripts/lib/auto-dev/suite-gate.js",
  "scripts/lib/auto-dev/shadow-feature-eval.js",
  // cost-aware observation layer + its operator cost table (must stay AI-proof:
  // editing costs.json would let a cycle flatter its own EV estimate)
  "scripts/lib/auto-dev/cost-model.js",
  "docs/research-loop/costs.json",
  // one-shot final-holdout scorer: its candidate freeze, period guard and cost
  // model decide the promotion verdict, so a cycle must never rewrite them
  "src/final-holdout-evaluator.js",
  "scripts/run-final-holdout.js",
  "src/historical-backtest-data.js",
]);

export const MANIFEST_RELATIVE_PATH = "docs/research-loop/protected-manifest.json";

export function sha256Of(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

async function sha256File(absPath) {
  const buffer = await readFile(absPath);
  return sha256Of(buffer);
}

/** @returns {Promise<{missing:string[], manifest:Record<string,string>}>} */
export async function computeManifest(labRoot) {
  const manifest = {};
  const missing = [];
  for (const relativePath of PROTECTED_PATHS) {
    const absPath = resolve(labRoot, relativePath);
    if (!existsSync(absPath)) {
      missing.push(relativePath);
      continue;
    }
    try {
      manifest[relativePath] = await sha256File(absPath);
    } catch {
      missing.push(relativePath);
    }
  }
  return { missing, manifest };
}

export async function readManifest(labRoot) {
  const absPath = resolve(labRoot, MANIFEST_RELATIVE_PATH);
  if (!existsSync(absPath)) return null;
  try {
    const parsed = JSON.parse(await readFile(absPath, "utf8"));
    return parsed && typeof parsed.files === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export async function writeManifest(labRoot, { files, note = "" } = {}) {
  const absPath = resolve(labRoot, MANIFEST_RELATIVE_PATH);
  await mkdir(dirname(absPath), { recursive: true });
  const payload = {
    generatedAt: new Date().toISOString(),
    note,
    algorithm: "sha256",
    mutablePaths: [...MUTABLE_PATHS],
    files: files ?? (await computeManifest(labRoot)).manifest,
  };
  await writeFile(absPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  return payload;
}

/**
 * Verify protected files against the manifest.
 * @returns {Promise<{ok:boolean, changed:string[], missing:string[], untrackedProtected:string[], reason:string|null}>}
 */
export async function verifyProtectedIntegrity(labRoot, { manifest = null, createIfMissing = false } = {}) {
  const current = await computeManifest(labRoot);
  if (current.missing.length > 0) {
    return { ok: false, changed: [], missing: current.missing, untrackedProtected: [], reason: "protected_files_missing" };
  }
  let reference = manifest ?? (await readManifest(labRoot));
  if (!reference) {
    if (!createIfMissing) {
      return { ok: false, changed: [], missing: [], untrackedProtected: [], reason: "protected_manifest_missing" };
    }
    const created = await writeManifest(labRoot, { files: current.manifest, note: "bootstrap" });
    reference = created;
  }
  const changed = [];
  const untrackedProtected = [];
  for (const relativePath of PROTECTED_PATHS) {
    const expected = reference.files?.[relativePath];
    const actual = current.manifest[relativePath];
    if (!expected) {
      untrackedProtected.push(relativePath);
      continue;
    }
    if (expected !== actual) changed.push(relativePath);
  }
  const ok = changed.length === 0 && untrackedProtected.length === 0;
  return {
    ok,
    changed,
    missing: [],
    untrackedProtected,
    reason: ok ? null : "protected_files_modified",
  };
}

/** Guard used by the loop right before it writes the single mutable file. */
export function assertMutablePath(relativePath) {
  if (!MUTABLE_PATHS.includes(relativePath)) {
    throw new Error(`auto-dev refused to write a non-mutable path: ${relativePath}`);
  }
}
