import test from "node:test";
import assert from "node:assert/strict";

import {
  MUTABLE_PATHS,
  PROTECTED_PATHS,
  assertMutablePath,
  computeManifest,
  verifyProtectedIntegrity,
} from "../scripts/lib/auto-dev/protected-lock.js";

const FINAL_HOLDOUT_SURFACE = Object.freeze([
  "src/final-holdout-evaluator.js",
  "scripts/run-final-holdout.js",
  "src/historical-backtest-data.js",
]);

test("the one-shot final-holdout scorer is AI-proof and listed in the protected manifest", async () => {
  for (const relativePath of FINAL_HOLDOUT_SURFACE) {
    assert.ok(PROTECTED_PATHS.includes(relativePath), `${relativePath} must be protected`);
    assert.ok(!MUTABLE_PATHS.includes(relativePath), `${relativePath} must never be mutable`);
    assert.throws(() => assertMutablePath(relativePath), `${relativePath} must reject auto-dev writes`);
  }
  const { missing, manifest } = await computeManifest(process.cwd());
  assert.deepEqual(missing, []);
  for (const relativePath of FINAL_HOLDOUT_SURFACE) {
    assert.match(manifest[relativePath] ?? "", /^[0-9a-f]{64}$/u, `${relativePath} must have a sha256`);
  }
  const verification = await verifyProtectedIntegrity(process.cwd());
  assert.equal(verification.ok, true);
  assert.deepEqual(verification.changed, []);
});

test("a rewritten final-holdout period guard is detected as protected drift", async () => {
  const { manifest } = await computeManifest(process.cwd());
  const tampered = { ...manifest, "src/final-holdout-evaluator.js": "0".repeat(64) };
  const verification = await verifyProtectedIntegrity(process.cwd(), { manifest: { files: tampered } });
  assert.equal(verification.ok, false);
  assert.ok(verification.changed.includes("src/final-holdout-evaluator.js"));
});
