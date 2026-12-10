import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

import { mkdir, rm as rmAsync } from "node:fs/promises";
import {
  groqModelChain,
  extractCodeBlocks,
  pickCandidateCode,
  extractJsonObject,
  parseHypothesisPayload,
  staticValidateCandidate,
  dynamicValidateCandidate,
  canonicalTarget,
} from "../scripts/lib/auto-dev/dual-ai-router.js";
import { summarizeFailureMemory, hypothesisSignature } from "../scripts/lib/auto-dev/failure-memory.js";
import {
  loadAutoFeaturePlan,
  overlayActivation,
  resolveFeatureOrder,
  augmentFeatures,
  resetAutoFeaturePlanCache,
} from "../src/features/auto-feature-plan.js";
import { assertMutablePath, MUTABLE_PATHS, PROTECTED_PATHS } from "../scripts/lib/auto-dev/protected-lock.js";
import {
  TARGETS,
  judgeSuiteOutcome,
  judgeSuiteOutcomeRelative,
  resolveTarget,
  resultPathCandidates,
  describeSuiteCommand,
  readTrainedFeatureOrder,
} from "../scripts/lib/auto-dev/suite-gate.js";
import {
  COSTS_RELATIVE_PATH,
  DEFAULT_ROUND_TRIP_BPS,
  estimateEconomics,
  extractDirectionalStats,
  extractMetricsNode,
  loadCostConfig,
  resolveMarketCost,
} from "../scripts/lib/auto-dev/cost-model.js";

const GOOD_MODULE = `
export const AUTO_FEATURE_KEYS = Object.freeze(["afA", "afB"]);
export function deriveAutoFeatures(input = {}) {
  const value = input && typeof input.return5 === "number" && Number.isFinite(input.return5) ? input.return5 : 0;
  const clamped = Math.max(-4, Math.min(4, value));
  return { afA: clamped, afB: Math.max(-4, Math.min(4, -clamped / 2)) };
}
`;

test("markdown fences are parsed deterministically", () => {
  const text = "intro\n```js\nconst a = 1;\n```\ntext\n```json\n{\"a\":1}\n```";
  const blocks = extractCodeBlocks(text);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].lang, "js");
  assert.equal(blocks[0].code, "const a = 1;\n");
  const again = extractCodeBlocks(text);
  assert.deepEqual(again.map((block) => block.code), blocks.map((block) => block.code));
  assert.equal(pickCandidateCode(text).lang, "js");
});

test("json extraction handles fenced and noise-wrapped payloads", () => {
  const fenced = "```json\n{\"target\":\"crypto-futures-1h\",\"hypothesis\":\"x\"}\n```";
  assert.equal(extractJsonObject(fenced).target, "crypto-futures-1h");
  const noisy = 'sure: {"a":{"b":"}"},"c":2} trailing';
  assert.deepEqual(extractJsonObject(noisy), { a: { b: "}" }, c: 2 });
  assert.equal(extractJsonObject("no json here"), null);
});

test("hypothesis payload is sanitised and clamped", () => {
  const reply = JSON.stringify({
    target: "FUTURES_1H",
    hypothesis: "raise l2 for calibration",
    focus: "calibration",
    params: { l2: 99, epochs: 5000.4, bogus: 1 },
  });
  const parsed = parseHypothesisPayload(reply);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.payload.target, "crypto-futures-1h");
  assert.equal(parsed.payload.params.l2, 0.5);
  assert.equal(parsed.payload.params.epochs, 2000);
  assert.equal("bogus" in parsed.payload.params, false);
  assert.ok(parsed.warnings.includes("param_clamped:l2"));
  assert.equal(canonicalTarget("spot_upbit_4h"), "spot-upbit-4h");
});

test("static validator rejects unsafe candidates", () => {
  const withImport = `import { readFileSync } from "node:fs";\nexport function deriveAutoFeatures() { return { a: 1 }; }`;
  assert.equal(staticValidateCandidate(withImport).ok, false);
  assert.ok(staticValidateCandidate(withImport).reasons.includes("imports_are_forbidden"));

  const random = `export const AUTO_FEATURE_KEYS=["a"];\nexport function deriveAutoFeatures(){return {a: Math.random()};}`;
  assert.equal(staticValidateCandidate(random).ok, false);

  const missingExport = `export const AUTO_FEATURE_KEYS = ["a"];`;
  assert.ok(staticValidateCandidate(missingExport).reasons.includes("missing_export:deriveAutoFeatures"));
  assert.equal(staticValidateCandidate(GOOD_MODULE).ok, true);
});

test("dynamic validator accepts a bounded pure module and rejects a leaking one", async () => {
  const dir = await mkdtemp(join(tmpdir(), "auto-dev-test-"));
  try {
    const good = await dynamicValidateCandidate(GOOD_MODULE, { stagingDir: dir });
    assert.equal(good.ok, true, good.reasons.join(","));
    assert.deepEqual(good.keys, ["afA", "afB"]);

    const leaking = `export const AUTO_FEATURE_KEYS=["a"];\nexport function deriveAutoFeatures(input){ return { a: input.return5 }; }`;
    const bad = await dynamicValidateCandidate(leaking, { stagingDir: dir });
    assert.equal(bad.ok, false);
    assert.ok(bad.reasons.some((reason) => reason.startsWith("out_of_range:a")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("failure memory summarises reasons and repeats guidance", () => {
  const entries = [
    { ts: "2026-11-27T00:00:00Z", gate: "PASS", target: "crypto-futures-1h", model: "gemini-3.5-flash-lite", activeParams: { l2: 0.06 } },
    { ts: "2026-11-27T01:00:00Z", gate: "ROLLBACK", target: "crypto-futures-1h", reasons: ["macro_f1_regressed", "accuracy_regressed"], hypothesis: "a" },
    { ts: "2026-11-27T02:00:00Z", gate: "ROLLBACK", target: "crypto-futures-1h", reasons: ["macro_f1_regressed"], hypothesis: "a" },
  ];
  const memory = summarizeFailureMemory(entries, { maxRecent: 5 });
  assert.equal(memory.stats.total, 3);
  assert.equal(memory.stats.passes, 1);
  assert.equal(memory.stats.rollbacks, 2);
  assert.equal(memory.stats.reasonCounts.macro_f1_regressed, 2);
  assert.match(memory.text, /GUIDANCE:/);
  assert.match(memory.text, /macroF1/);
  assert.equal(hypothesisSignature({ target: "a", focus: "b", hypothesis: "c" }), hypothesisSignature({ target: "a", focus: "b", hypothesis: "c" }));
});

test("protected lock refuses non-mutable writes", () => {
  assert.equal(MUTABLE_PATHS.length, 1);
  assert.doesNotThrow(() => assertMutablePath("src/features/auto-features.js"));
  assert.throws(() => assertMutablePath("src/tiny-model.js"));
  for (const required of ["scripts/check-all.js", "package.json", "tests/temporal-training-dataset.test.js"]) {
    assert.ok(PROTECTED_PATHS.includes(required), `${required} must be protected`);
  }
});

test("suite judge blocks regressions and accepts clean improvements", () => {
  const target = resolveTarget("crypto-futures-1h");
  assert.equal(target.npmScript, "research:funding");
  assert.equal(resolveTarget("spot").id, "spot-upbit-4h");

  const before = { metrics: { logLoss: 1.2, macroF1: 0.3, accuracy: 0.33 } };
  const regressed = judgeSuiteOutcome({
    target,
    before,
    after: { status: "research_hold", metrics: { logLoss: 1.21, macroF1: 0.28, accuracy: 0.31, expectedCalibrationError: 0.1 }, reasons: ["macro_f1_regressed"] },
    suiteStatus: "pass",
  });
  assert.equal(regressed.pass, false);
  assert.ok(regressed.reasons.some((reason) => reason.includes("macro_f1_regressed")));

  const improved = judgeSuiteOutcome({
    target,
    before,
    after: { status: "research_hold", metrics: { logLoss: 1.19, macroF1: 0.3, accuracy: 0.33, expectedCalibrationError: 0.09 }, reasons: ["overall_log_loss_improvement_insufficient"] },
    suiteStatus: "pass",
  });
  assert.equal(improved.pass, true, improved.reasons.join(","));
});

test("groq fallback chain keeps only models that actually answer (env override first)", () => {
  // 2026-11-30: llama-3.3-70b-versatile and qwen/qwen3-32b answer 404
  // ("model does not exist or you do not have access") on every cycle, so they
  // were removed. openai/gpt-oss-20b is the model that produced accepted output.
  assert.deepEqual(groqModelChain({ GROQ_MODEL: "openai/gpt-oss-20b" }), ["openai/gpt-oss-20b"]);
  assert.deepEqual(groqModelChain({ GROQ_MODEL: "custom/model-1" }), ["custom/model-1", "openai/gpt-oss-20b"]);
  assert.deepEqual(groqModelChain({}), ["openai/gpt-oss-20b"]);
  for (const dead of ["llama-3.3-70b-versatile", "qwen/qwen3-32b"]) {
    assert.equal(groqModelChain({}).includes(dead), false, `${dead} answers 404 and must stay out`);
  }
});

test("relative baseline mode promotes real improvement even when the suite says macro_f1_regressed", () => {
  const target = resolveTarget("crypto-futures-1h");
  const before = { metrics: { logLoss: 1.23, macroF1: 0.115, accuracy: 0.15, expectedCalibrationError: 0.28 } };

  const improved = judgeSuiteOutcomeRelative({
    target,
    before,
    after: {
      status: "research_hold",
      metrics: { logLoss: 1.21, macroF1: 0.113, accuracy: 0.148, expectedCalibrationError: 0.27 },
      reasons: ["overall_macro_f1_regressed", "overall_accuracy_regressed"],
    },
    suiteStatus: "pass",
  });
  assert.equal(improved.pass, true, improved.reasons.join(","));
  assert.equal(improved.driver, "logLoss");
  assert.ok(improved.deltas.logLoss > 0);

  // Beyond tolerance -> still rejected (a real regression must never promote).
  const tooMuchDrift = judgeSuiteOutcomeRelative({
    target,
    before,
    after: {
      status: "research_hold",
      metrics: { logLoss: 1.20, macroF1: 0.10, accuracy: 0.14, expectedCalibrationError: 0.27 },
      reasons: [],
    },
    suiteStatus: "pass",
  });
  assert.equal(tooMuchDrift.pass, false);
  assert.ok(tooMuchDrift.reasons.includes("macroF1_beyond_tolerance"));

  // ECE-led improvement holds logLoss flat.
  const eceLed = judgeSuiteOutcomeRelative({
    target,
    before,
    after: {
      status: "research_hold",
      metrics: { logLoss: 1.231, macroF1: 0.115, accuracy: 0.15, expectedCalibrationError: 0.26 },
      reasons: [],
    },
    suiteStatus: "pass",
  });
  assert.equal(eceLed.pass, true, eceLed.reasons.join(","));
  assert.equal(eceLed.driver, "ece");
});

test("overlay activation honours explicit switches and test-runner isolation", () => {
  assert.deepEqual(overlayActivation({ env: { MPL_AUTO_FEATURES: "on" }, hasPromotedModule: false }), { active: true, reason: "forced_on" });
  assert.deepEqual(overlayActivation({ env: { MPL_AUTO_FEATURES: "off" }, hasPromotedModule: true }), { active: false, reason: "forced_off" });
  assert.deepEqual(overlayActivation({ env: {}, hasPromotedModule: false }), { active: false, reason: "no_promoted_features" });
  assert.deepEqual(overlayActivation({ env: { NODE_TEST_CONTEXT: "child-v8" }, hasPromotedModule: true }), { active: false, reason: "test_runner_isolation" });
});

test("plan loader degrades to baseline for missing, leaking and non-finite modules", async () => {
  const root = await mkdtemp(join(tmpdir(), "auto-dev-plan-"));
  try {
    resetAutoFeaturePlanCache();
    const missing = await loadAutoFeaturePlan({ labRoot: root, env: {}, baseOrder: ["a"] });
    assert.equal(missing.active, false);
    assert.equal(missing.reason, "no_promoted_features");
    assert.deepEqual(resolveFeatureOrder(["a", "b"], missing), ["a", "b"]);

    const dir = join(root, "docs/research-loop");
    await mkdir(dir, { recursive: true });

    await writeFile(join(dir, "auto-features.last-good.js"), 'export const AUTO_FEATURE_KEYS=["afX"];\nexport function deriveAutoFeatures(input){ return { afX: input.futureReturn }; }\n');
    resetAutoFeaturePlanCache();
    const leaking = await loadAutoFeaturePlan({ labRoot: root, env: {}, baseOrder: [] });
    assert.equal(leaking.active, false);
    assert.match(leaking.reason, /temporal_leak_smell/);

    await writeFile(join(dir, "auto-features.last-good.js"), 'export const AUTO_FEATURE_KEYS=["afX"];\nexport function deriveAutoFeatures(){ return { afX: Number.NaN }; }\n');
    resetAutoFeaturePlanCache();
    const nan = await loadAutoFeaturePlan({ labRoot: root, env: {}, baseOrder: [] });
    assert.equal(nan.active, false);
    assert.match(nan.reason, /non_finite_output/);

    // Comments mentioning "crypto-futures-1h"/"horizon" must NOT disable the overlay.
    await writeFile(join(dir, "auto-features.last-good.js"), [
      "/** derived for crypto-futures-1h; short/long horizon disagreement */",
      'export const AUTO_FEATURE_KEYS=["afX"];',
      "export function deriveAutoFeatures(input){ return { afX: Number.isFinite(input?.return5) ? input.return5 : 0 }; }",
    ].join("\n"));
    resetAutoFeaturePlanCache();
    const commented = await loadAutoFeaturePlan({ labRoot: root, env: {}, baseOrder: [] });
    assert.equal(commented.active, true, commented.reason);

    await writeFile(join(dir, "auto-features.last-good.js"), 'export const AUTO_FEATURE_KEYS=["afX","afY"];\nexport function deriveAutoFeatures(input){ const v = Number.isFinite(input?.return5) ? input.return5 : 0; return { afX: Math.max(-8, Math.min(8, v * 100)), afY: -v }; }\n');
    resetAutoFeaturePlanCache();
    const good = await loadAutoFeaturePlan({ labRoot: root, env: {}, baseOrder: ["return5"] });
    assert.equal(good.active, true, good.reason);
    assert.deepEqual(good.keys, ["afX", "afY"]);
    assert.deepEqual(resolveFeatureOrder(["return5"], good), ["return5", "afX", "afY"]);
    // Missing / hostile inputs are clamped or zeroed, never NaN.
    assert.deepEqual(augmentFeatures({ return5: 0.5 }, good), { return5: 0.5, afX: 8, afY: -0.5 });
    assert.deepEqual(augmentFeatures({ return5: Number.NaN }, good), { return5: Number.NaN, afX: 0, afY: 0 });
  } finally {
    resetAutoFeaturePlanCache();
    await rmAsync(root, { recursive: true, force: true });
  }
});

/* -------------------- stage-2: per-market promoted features -------------------- */

const MARKET_MODULE = (keys) => `
export const AUTO_FEATURE_KEYS = Object.freeze([${keys.map((key) => `"${key}"`).join(", ")}]);
export function deriveAutoFeatures(input = {}) {
  const value = input && typeof input.return5 === "number" && Number.isFinite(input.return5) ? input.return5 : 0;
  const clamped = Math.max(-4, Math.min(4, value));
  return { ${keys.map((key, index) => `${key}: ${index === 0 ? "clamped" : "-clamped / 2"}`).join(", ")} };
}
`;

test("promoted features resolve per market and never cross-contaminate", async () => {
  const root = await mkdtemp(join(tmpdir(), "auto-dev-market-"));
  const loopDir = join(root, "docs", "research-loop");
  const marketDir = join(loopDir, "auto-features");
  try {
    await mkdir(marketDir, { recursive: true });
    await writeFile(join(loopDir, "auto-features.last-good.js"), MARKET_MODULE(["afLegacy"]));
    await writeFile(join(marketDir, "kr-stock-1d.last-good.js"), MARKET_MODULE(["afKr"]));

    // 1. market file wins over the legacy global.
    resetAutoFeaturePlanCache();
    const kr = await loadAutoFeaturePlan({ labRoot: root, env: { MPL_AUTO_FEATURES: "on", MPL_MARKET: "kr-stock-1d" }, baseOrder: [] });
    assert.equal(kr.active, true, kr.reason);
    assert.equal(kr.source, "market");
    assert.equal(kr.market, "kr-stock-1d");
    assert.equal(kr.legacyFallback, false);
    assert.deepEqual(kr.keys, ["afKr"]);
    assert.equal(kr.reason, "promoted_features_loaded");

    // 2. aliases normalise to the canonical market id.
    resetAutoFeaturePlanCache();
    const alias = await loadAutoFeaturePlan({ labRoot: root, env: { MPL_AUTO_FEATURES: "on", MPL_MARKET: "KR" }, baseOrder: [] });
    assert.equal(alias.market, "kr-stock-1d");
    assert.deepEqual(alias.keys, ["afKr"]);

    // 3. a different market must NOT pick up the KR module -> legacy fallback only.
    resetAutoFeaturePlanCache();
    const us = await loadAutoFeaturePlan({ labRoot: root, env: { MPL_AUTO_FEATURES: "on", MPL_MARKET: "us-stock-1d" }, baseOrder: [] });
    assert.equal(us.source, "legacy-global");
    assert.equal(us.legacyFallback, true);
    assert.deepEqual(us.keys, ["afLegacy"]);
    assert.equal(us.reason, "promoted_features_legacy_fallback");
    assert.ok(us.warnings.includes("legacy_global_fallback"));

    // 4. unknown/typo market ids degrade to the legacy global, never to a foreign market.
    resetAutoFeaturePlanCache();
    const typo = await loadAutoFeaturePlan({ labRoot: root, env: { MPL_AUTO_FEATURES: "on", MPL_MARKET: "kro-stock" }, baseOrder: [] });
    assert.equal(typo.market, null);
    assert.equal(typo.source, "legacy-global");
    assert.deepEqual(typo.keys, ["afLegacy"]);

    // 5. no MPL_MARKET (legacy callers) behaves exactly as before.
    resetAutoFeaturePlanCache();
    const legacy = await loadAutoFeaturePlan({ labRoot: root, env: { MPL_AUTO_FEATURES: "on" }, baseOrder: [] });
    assert.equal(legacy.source, "legacy-global");
    assert.equal(legacy.legacyFallback, false);
    assert.equal(legacy.reason, "promoted_features_loaded");
    assert.deepEqual(legacy.keys, ["afLegacy"]);

    // 6. cache regression: one process serving several markets must not reuse the
    //    first market's resolution metadata for the next market.
    const krAgain = await loadAutoFeaturePlan({ labRoot: root, env: { MPL_AUTO_FEATURES: "on", MPL_MARKET: "kr-stock-1d" }, baseOrder: [] });
    assert.equal(krAgain.source, "market", "cache leaked a non-market resolution");
    assert.deepEqual(krAgain.keys, ["afKr"]);
    const usAgain = await loadAutoFeaturePlan({ labRoot: root, env: { MPL_AUTO_FEATURES: "on", MPL_MARKET: "us-stock-1d" }, baseOrder: [] });
    assert.equal(usAgain.source, "legacy-global");
    assert.equal(usAgain.legacyFallback, true);
    assert.deepEqual(usAgain.keys, ["afLegacy"]);
  } finally {
    resetAutoFeaturePlanCache();
    await rmAsync(root, { recursive: true, force: true });
  }
});

test("stock suite targets own separate KR/US artifacts and scope env", () => {
  const kr = TARGETS["kr-stock-1d"];
  const us = TARGETS["us-stock-1d"];

  // spec.group strings in run-stock-market-suite.js must match suiteEnv exactly.
  const suiteSource = readFileSync(new URL("../scripts/run-stock-market-suite.js", import.meta.url), "utf8");
  const specGroups = new Set([...suiteSource.matchAll(/group:\s*"([^"]+)"/g)].map((match) => match[1]));
  assert.deepEqual([...specGroups].sort(), ["kr-stock-1d", "us-stock-1d"]);
  assert.equal(kr.suiteEnv.MPL_SUITE_GROUPS, "kr-stock-1d");
  assert.equal(us.suiteEnv.MPL_SUITE_GROUPS, "us-stock-1d");
  assert.ok(specGroups.has(kr.suiteEnv.MPL_SUITE_GROUPS));
  assert.ok(specGroups.has(us.suiteEnv.MPL_SUITE_GROUPS));

  // Distinct result files + candidate dirs: two crons can no longer overwrite each other.
  assert.notEqual(kr.resultPath, us.resultPath);
  assert.equal(kr.resultPath, "docs/stock-market-suite-result.kr-stock-1d.json");
  assert.equal(us.resultPath, "docs/stock-market-suite-result.us-stock-1d.json");
  assert.equal(kr.legacyResultPath, "docs/stock-market-suite-result.json");
  assert.equal(kr.suiteArgs[1], kr.resultPath);
  assert.equal(us.suiteArgs[1], us.resultPath);
  assert.notEqual(kr.suiteArgs[2], us.suiteArgs[2]);

  // Canonical artifact first, legacy shared file only as a fallback.
  assert.deepEqual(resultPathCandidates(kr), [kr.resultPath, "docs/stock-market-suite-result.json"]);
  assert.deepEqual(resultPathCandidates(TARGETS["crypto-futures-1h"]), ["docs/derivatives-suite-result.json"]);

  // The loop starts the stock suite as a direct node script with the scope env.
  const command = describeSuiteCommand(kr);
  assert.equal(command.kind, "script");
  assert.equal(command.command, process.execPath);
  assert.deepEqual(command.args, ["scripts/run-stock-market-suite.js", ...kr.suiteArgs]);
  assert.deepEqual(command.env, { MPL_SUITE_GROUPS: "kr-stock-1d" });
  assert.equal(describeSuiteCommand(TARGETS["spot-upbit-4h"]).kind, "npm");

  // Market ids are what the loop injects as MPL_MARKET into the overlay loader.
  assert.equal(kr.market, "kr-stock-1d");
  assert.equal(us.market, "us-stock-1d");

  // Filter is additive: unset env keeps the original full-scope code path.
  assert.match(suiteSource, /const ACTIVE_SPECS = requestedGroups\.length > 0\s*\n\s*\? SUITE_SPECS\.filter\(\(spec\) => requestedGroups\.includes\(spec\.group\)\)\s*\n\s*: SUITE_SPECS;/);
  assert.match(suiteSource, /for \(const spec of ACTIVE_SPECS\) \{/);
  assert.match(suiteSource, /for \(const group of activeGroups\) \{/);
});

test("stock suite scope env rejects an unknown group without touching the network", () => {
  const labRoot = new URL("..", import.meta.url).pathname;
  const result = spawnSync(process.execPath, [
    "scripts/run-stock-market-suite.js",
    join(tmpdir(), "auto-dev-scope-out"),
    join(tmpdir(), "auto-dev-scope-report.json"),
    join(tmpdir(), "auto-dev-scope-models"),
  ], {
    cwd: labRoot,
    env: { ...process.env, MPL_SUITE_GROUPS: "not-a-group" },
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /did not match any spec group: not-a-group/);
  assert.match(result.stderr, /kr-stock-1d,us-stock-1d/);
});

/* ---------------- stage-2b: feature visibility + cost observation ---------------- */

test("suite artifacts expose the featureOrder actually trained (stock visibility)", () => {
  const kr = resolveTarget("kr-stock-1d");
  // Shape now written by run-stock-market-suite.js (compact model node).
  const stockArtifact = {
    models: {
      "kr-stock-1d": {
        status: "research_hold",
        featureOrder: [...Array.from({ length: 15 }, (_, index) => `f${index}`), "afA", "afB"],
        featureVisibility: { applied: true, keys: ["afA", "afB"], baselineLength: 15, effectiveLength: 17 },
        candidateTest: { accuracy: 0.5, macroF1: 0.4, logLoss: 1.1, expectedCalibrationError: 0.1 },
      },
    },
  };
  const order = readTrainedFeatureOrder(stockArtifact, kr);
  assert.equal(order.length, 17);
  assert.equal(order.autoFeatures, 2);
  assert.deepEqual(order.keys, ["afA", "afB"]);
  assert.equal(order.baselineLength, 15);

  // Un-augmented run: 15 baseline features, no derived keys, still not null.
  const plain = {
    models: { "kr-stock-1d": { featureOrder: Array.from({ length: 15 }, (_, index) => `f${index}`), featureVisibility: { applied: false, keys: [], baselineLength: 15, effectiveLength: 15 } } },
  };
  const plainOrder = readTrainedFeatureOrder(plain, kr);
  assert.equal(plainOrder.length, 15);
  assert.equal(plainOrder.autoFeatures, 0);

  // Legacy derivatives shape (model.featureOrder) keeps working.
  const derivatives = { models: { "crypto-futures-1h": { model: { featureOrder: ["return5", "afRetSpread"] } } } };
  const derivativesOrder = readTrainedFeatureOrder(derivatives, resolveTarget("crypto-futures-1h"));
  assert.equal(derivativesOrder.length, 2);
  assert.deepEqual(derivativesOrder.keys, ["afRetSpread"]);

  // Not trained -> null, never a bogus list.
  assert.equal(readTrainedFeatureOrder({ models: { "kr-stock-1d": { status: "not_trained" } } }, kr), null);
});

const CONFUSION = {
  bullish: { bullish: 60, neutral: 20, bearish: 20 },
  neutral: { bullish: 15, neutral: 60, bearish: 25 },
  bearish: { bullish: 25, neutral: 25, bearish: 50 },
};

test("cost model turns a confusion matrix into EV / turnover / NO-TRADE", () => {
  const stats = extractDirectionalStats({ confusion: CONFUSION });
  assert.equal(stats.sampleCount, 300);
  assert.equal(stats.trades, 60 + 20 + 15 + 25 + 25 + 50); // bullish+bearish predicted columns
  assert.equal(stats.directionalHits, 110);
  assert.ok(Math.abs(stats.noTradeRatio - 105 / 300) < 1e-9);

  const economics = estimateEconomics({
    market: "kr-stock-1d",
    metrics: { confusion: CONFUSION },
    cost: { source: "test", roundTripBps: 33, assumedHorizonMoveBps: 300, longOnly: true },
  });
  assert.equal(economics.observational, true);
  assert.equal(economics.gating, false, "cost model must never gate");
  assert.equal(economics.roundTripBps, 33);
  const hitRate = 110 / 195; // directional hits over bullish+bearish predictions
  assert.ok(Math.abs(economics.stats.hitRate - Number(hitRate.toFixed(6))) < 1e-6);
  assert.ok(Math.abs(economics.breakevenHitRate - Number((0.5 * (1 + 33 / 300)).toFixed(6))) < 1e-6);
  const expectedEv = (2 * hitRate - 1) * 300 - 33;
  assert.ok(Math.abs(economics.evBpsPerTrade - Number(expectedEv.toFixed(2))) < 1e-9);
  assert.ok(Math.abs(economics.evBpsPerSignal - Number((expectedEv * economics.turnoverProxy).toFixed(2))) < 1e-9);
  assert.equal(economics.turnoverProxy, economics.stats.tradeRate);
  assert.ok(economics.notes.includes("long_only_market_bearish_signals_not_executable"));

  // All-neutral model: no trades, still reported (no divide-by-zero, no throw).
  const allNeutral = extractDirectionalStats({ confusion: {
    bullish: { bullish: 0, neutral: 100, bearish: 0 },
    neutral: { bullish: 0, neutral: 100, bearish: 0 },
    bearish: { bullish: 0, neutral: 100, bearish: 0 },
  } });
  assert.equal(allNeutral.trades, 0);
  assert.equal(allNeutral.noTradeRatio, 1);
  const neutralEconomics = estimateEconomics({ market: "us-stock-1d", metrics: { confusion: {
    bullish: { bullish: 0, neutral: 100, bearish: 0 },
    neutral: { bullish: 0, neutral: 100, bearish: 0 },
    bearish: { bullish: 0, neutral: 100, bearish: 0 },
  } }, cost: { roundTripBps: 6, assumedHorizonMoveBps: 350 } });
  assert.equal(neutralEconomics.available, true);
  assert.ok(neutralEconomics.notes.includes("no_directional_predictions_all_neutral"));

  // Missing/!broken matrix degrades to available:false, never throws.
  const unavailable = estimateEconomics({ market: "us-stock-1d", metrics: {}, cost: { roundTripBps: 6, assumedHorizonMoveBps: 350 } });
  assert.equal(unavailable.available, false);
  assert.equal(unavailable.reason, "confusion_matrix_unavailable");
});

test("costs.json defines all four markets and stays observation-only", () => {
  const labRoot = new URL("..", import.meta.url).pathname;
  const { config, warnings } = loadCostConfig(labRoot);
  assert.ok(config, `costs.json should load: ${warnings.join(",")}`);
  assert.equal(warnings.length, 0);
  assert.deepEqual(Object.keys(config.markets).sort(), ["crypto-futures-1h", "kr-stock-1d", "spot-upbit-4h", "us-stock-1d"]);
  assert.match(config.intent, /OBSERVATION ONLY/);

  for (const market of Object.keys(DEFAULT_ROUND_TRIP_BPS)) {
    const entry = config.markets[market];
    assert.ok(Number.isFinite(entry.roundTripBps) && entry.roundTripBps > 0, `${market} roundTripBps`);
    assert.ok(Number.isFinite(entry.assumedHorizonMoveBps) && entry.assumedHorizonMoveBps > 0, `${market} assumedHorizonMoveBps`);
    assert.ok(Array.isArray(entry.characteristics) && entry.characteristics.length > 0, `${market} characteristics`);
    assert.ok(entry.components && typeof entry.components === "object", `${market} components`);
  }
  // Market-specific structure: KR sell tax, futures funding+leverage, spot long-only.
  assert.ok(config.markets["kr-stock-1d"].components.sellTaxBpsSell >= 15);
  assert.ok(config.markets["crypto-futures-1h"].components.fundingBpsPerRoundTrip >= 1);
  assert.ok(config.markets["crypto-futures-1h"].leverage.max > 1);
  assert.equal(config.markets["spot-upbit-4h"].longOnly, true);
  assert.equal(config.markets["us-stock-1d"].longOnly, true);
  // Cost order sanity: US cheapest, KR most expensive.
  const bps = Object.fromEntries(Object.entries(config.markets).map(([key, value]) => [key, value.roundTripBps]));
  assert.ok(bps["us-stock-1d"] < bps["crypto-futures-1h"]);
  assert.ok(bps["crypto-futures-1h"] < bps["spot-upbit-4h"]);
  assert.ok(bps["spot-upbit-4h"] < bps["kr-stock-1d"]);

  // Missing file -> builtin defaults, no throw.
  const missing = loadCostConfig(join(tmpdir(), "auto-dev-no-such-lab"));
  assert.equal(missing.config, null);
  assert.ok(missing.warnings.includes("costs_file_missing"));
  const fallback = resolveMarketCost(missing.config, "kr-stock-1d");
  assert.equal(fallback.source, "builtin_default");
  assert.equal(fallback.roundTripBps, DEFAULT_ROUND_TRIP_BPS["kr-stock-1d"]);
});

test("metrics node extraction matches each artifact shape", () => {
  const stock = { models: { "kr-stock-1d": { candidateTest: { accuracy: 1 } } } };
  assert.deepEqual(extractMetricsNode(stock, resolveTarget("kr-stock-1d")), { accuracy: 1 });
  const derivatives = { models: { "crypto-futures-1h": { v2Test: { accuracy: 2 } } } };
  assert.deepEqual(extractMetricsNode(derivatives, resolveTarget("crypto-futures-1h")), { accuracy: 2 });
  const spot = { candidateTest: { accuracy: 3 } };
  assert.deepEqual(extractMetricsNode(spot, resolveTarget("spot-upbit-4h")), { accuracy: 3 });
  assert.equal(extractMetricsNode({}, resolveTarget("kr-stock-1d")), null);
});
