/**
 * auto-dev cycle guards — regression tests for the 2026-11-30 hardening pass.
 *
 * These tests never train a model, never call a real AI provider and never write
 * outside a throwaway tmp dir. Every scenario from the fix request is covered:
 *   AI ok / 401 / 404 / timeout / validator reject / empty params /
 *   no-op hypothesis / duplicate hypothesis / reworded duplicate / code-only change
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import {
  PARAM_DEFAULTS,
  codeDigestOf,
  paramsHash,
  parseIntentParams,
  resolveParams,
} from "../scripts/lib/auto-dev/param-intent.js";
import {
  buildFallbackProposal,
  evaluateGuards,
  experimentKeyOf,
  shouldPersistBaseline,
  SKIP_REASONS,
} from "../scripts/lib/auto-dev/cycle-guard.js";
import { hypothesisSignature, signatureInputs } from "../scripts/lib/auto-dev/failure-memory.js";
import {
  AI_LIMITS,
  geminiModelChain,
  groqModelChain,
  redactSecrets,
  routeDualAi,
} from "../scripts/lib/auto-dev/dual-ai-router.js";

const ACTIVE = Object.freeze({ learningRate: 0.025, l2: 0.06, epochs: 650, patience: 75, maxTemperature: 5 });
const CODE = "export function deriveAutoFeatures(){return {}};\n";
const CODE_V2 = "export function deriveAutoFeatures(){return {a:1}};\n";

/* ------------------------------- 1. AI ok -------------------------------- */

test("1. AI 정상 응답: explicit params -> guard runs and records the change", () => {
  const resolved = resolveParams({ explicit: { l2: 0.02 }, intentText: "", current: ACTIVE });
  assert.equal(resolved.source, "explicit");
  assert.deepEqual(resolved.changes.map((c) => c.key), ["l2"]);
  const guard = evaluateGuards({
    targetId: "crypto-futures-1h",
    resolved,
    activeParams: ACTIVE,
    currentCodeDigest: codeDigestOf(CODE),
    candidateCodeDigest: codeDigestOf(CODE),
    history: [],
  });
  assert.equal(guard.action, "run");
  assert.equal(guard.experimentKey.includes(paramsHash(resolved.params)), true);
});

/* --------------------------- 2-5. provider failures ---------------------- */

function withFetchStub(stub, run) {
  const original = globalThis.fetch;
  globalThis.fetch = stub;
  return run().finally(() => { globalThis.fetch = original; });
}

const ENV = { GEMINI_API_KEY: "test-gemini", GROQ_API_KEY: "test-groq" };

test("2. AI 401: stops the provider immediately, bounded attempts, no throw", async () => {
  let calls = 0;
  await withFetchStub(async () => {
    calls += 1;
    return { ok: false, status: 401, headers: new Headers(), text: async () => "{\"error\":\"invalid key\"}" };
  }, async () => {
    const result = await routeDualAi({ envMap: ENV, prompt: "p", system: "s", timeoutMs: 50 });
    assert.equal(result.ok, false);
    assert.equal(result.summary.gemini, "unauthorized");
    assert.equal(result.summary.groq, "unauthorized");
    assert.ok(result.attempts.length <= AI_LIMITS.maxTotalAttempts);
    assert.equal(calls, 2, "one attempt per provider: a 401 cannot be fixed by the next model");
  });
});

test("3. AI 404: tries the next model but stays within the per-provider cap", async () => {
  await withFetchStub(async () => ({
    ok: false,
    status: 404,
    headers: new Headers(),
    text: async () => "{\"error\":\"model not found\"}",
  }), async () => {
    const result = await routeDualAi({ envMap: ENV, prompt: "p", system: "s", timeoutMs: 50 });
    assert.equal(result.ok, false);
    assert.equal(result.summary.gemini, "model_unavailable");
    const geminiAttempts = result.attempts.filter((a) => a.provider === "gemini");
    assert.equal(geminiAttempts.length, AI_LIMITS.maxAttemptsPerProvider);
    assert.ok(result.attempts.every((a) => a.code === "model_unavailable"));
  });
});

test("4. AI timeout: classified as timeout, cycle does not hang", async () => {
  await withFetchStub((_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => {
      const error = new Error("aborted");
      error.name = "AbortError";
      reject(error);
    });
  }), async () => {
    const result = await routeDualAi({ envMap: ENV, prompt: "p", system: "s", timeoutMs: 20 });
    assert.equal(result.ok, false);
    assert.equal(result.summary.gemini, "timeout");
    assert.ok(result.attempts.length <= AI_LIMITS.maxTotalAttempts);
  });
});

test("5. validator rejection: 200 but unusable prose is rejected, not accepted", async () => {
  await withFetchStub(async () => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    json: async () => ({ candidates: [{ content: { parts: [{ text: "I have no idea." }] } }] }),
  }), async () => {
    const result = await routeDualAi({
      envMap: { GEMINI_API_KEY: "test-gemini" },
      prompt: "p",
      system: "s",
      timeoutMs: 50,
      accept: (text) => text.includes("hypothesis"),
    });
    assert.equal(result.ok, false);
    assert.equal(result.attempts[0].code, "rejected_by_validator");
    assert.equal(result.summary.gemini, "rejected_by_validator");
  });
});

/* ------------------------- 6-7. no-change guard -------------------------- */

test("6. empty params + no intent text -> SKIP, gates are never entered", () => {
  const resolved = resolveParams({ explicit: {}, intentText: "Add a volatility feature.", current: ACTIVE });
  assert.equal(resolved.changes.length, 0);
  const guard = evaluateGuards({
    targetId: "spot-upbit-4h",
    resolved,
    activeParams: ACTIVE,
    currentCodeDigest: codeDigestOf(CODE),
    candidateCodeDigest: codeDigestOf(CODE),
    history: [],
  });
  assert.equal(guard.action, "skip");
  assert.equal(guard.skipReason, SKIP_REASONS.noChange);
});

test("7. params are at their bound -> intent resolves to no change -> SKIP", () => {
  const atBound = { ...ACTIVE, l2: 0.0001 };
  const resolved = resolveParams({ explicit: {}, intentText: "lower l2", current: atBound });
  assert.equal(resolved.intents.length, 1, "the intent is recognised ...");
  assert.equal(resolved.changes.length, 0, "... but it cannot move past the bound");
  const guard = evaluateGuards({
    targetId: "crypto-futures-1h",
    resolved,
    activeParams: atBound,
    currentCodeDigest: codeDigestOf(CODE),
    candidateCodeDigest: codeDigestOf(CODE),
    history: [],
  });
  assert.equal(guard.skipReason, SKIP_REASONS.noChange);
});

/* ------------------------ 8-10. duplicate handling ----------------------- */

test("8. deterministic fallback walks to the next rung after a rollback", () => {
  const codeDigest = codeDigestOf(CODE);
  const rung1 = resolveParams({ explicit: {}, intentText: "raise l2 x1.25", current: ACTIVE });
  const key = experimentKeyOf({ targetId: "crypto-futures-1h", params: rung1.params, codeDigest });
  const history = [{ ts: "2026-11-30T00:00:00Z", gate: "ROLLBACK", target: "crypto-futures-1h", paramsHash: paramsHash(rung1.params), codeDigest, experimentKey: key }];
  const ladder = buildFallbackProposal({ targetId: "crypto-futures-1h", activeParams: ACTIVE, currentCodeDigest: codeDigest, history });
  assert.equal(ladder.exhausted, false);
  assert.equal(ladder.rung, 2, "rung 1 is a known rollback");
  assert.notEqual(ladder.resolved.params.l2, rung1.params.l2);
});

test("9. reworded hypothesis, same params+code as a past ROLLBACK -> hard reject", () => {
  const params = { ...ACTIVE, l2: 0.075 };
  const codeDigest = codeDigestOf(CODE);
  const key = experimentKeyOf({ targetId: "crypto-futures-1h", params, codeDigest });
  const history = [{
    ts: "2026-11-30T01:00:00Z",
    gate: "ROLLBACK",
    target: "crypto-futures-1h",
    hypothesis: "Raise L2 to stop the temperature search saturating.",
    paramsHash: paramsHash(params),
    codeDigest,
    experimentKey: key,
  }];
  const resolved = resolveParams({ explicit: params, intentText: "", current: ACTIVE });
  const guard = evaluateGuards({
    targetId: "crypto-futures-1h",
    resolved,
    activeParams: ACTIVE,
    currentCodeDigest: codeDigest,
    candidateCodeDigest: codeDigest,
    history,
  });
  assert.equal(guard.action, "skip");
  assert.equal(guard.skipReason, SKIP_REASONS.duplicate);
  assert.equal(guard.duplicate.gate, "ROLLBACK");
  // signature differs (wording) but the experiment is identical -> that is the point
  const sigA = hypothesisSignature({ target: "crypto-futures-1h", focus: "calibration", hypothesis: history[0].hypothesis, paramsHash: paramsHash(params), codeDigest });
  const sigB = hypothesisSignature({ target: "crypto-futures-1h", focus: "calibration", hypothesis: "Completely different wording.", paramsHash: paramsHash(params), codeDigest });
  assert.notEqual(sigA, sigB);
});

test("10. same params but changed code -> new experiment, allowed", () => {
  const params = { ...ACTIVE, l2: 0.075 };
  const oldDigest = codeDigestOf(CODE);
  const newDigest = codeDigestOf(CODE_V2);
  const history = [{
    ts: "2026-11-30T01:00:00Z",
    gate: "ROLLBACK",
    target: "crypto-futures-1h",
    paramsHash: paramsHash(params),
    codeDigest: oldDigest,
    experimentKey: experimentKeyOf({ targetId: "crypto-futures-1h", params, codeDigest: oldDigest }),
  }];
  const resolved = resolveParams({ explicit: params, intentText: "", current: ACTIVE });
  const guard = evaluateGuards({
    targetId: "crypto-futures-1h",
    resolved,
    activeParams: ACTIVE,
    currentCodeDigest: oldDigest,
    candidateCodeDigest: newDigest,
    history,
  });
  assert.equal(guard.action, "run");
  assert.equal(guard.codeChanged, true);
});

/* ------------------------------ invariants ------------------------------ */

test("legacy history signatures stay byte-identical (v1 compatibility)", () => {
  const entry = {
    target: "crypto-futures-1h",
    focus: "calibration",
    hypothesis: "Balance calibration against class recall on 1h futures: raise l2 modestly (x1.25) so the temperature search stops saturating, keeping accuracy and macroF1 inside tolerance while logLoss/ECE improve.",
  };
  assert.equal(signatureInputs(entry).version, 1);
  assert.equal(hypothesisSignature(entry), "df2bfcc47744");
});

test("baseline only moves on a real promoted change", () => {
  assert.equal(shouldPersistBaseline({ outcome: "PROMOTED", guardAction: "run", changesCount: 1 }), true);
  assert.equal(shouldPersistBaseline({ outcome: "PROMOTED", guardAction: "run", changesCount: 0 }), false);
  assert.equal(shouldPersistBaseline({ outcome: "ROLLBACK", guardAction: "run", changesCount: 1 }), false);
  assert.equal(shouldPersistBaseline({ outcome: "PROMOTED", guardAction: "skip", changesCount: 0 }), false);
});

test("model chains no longer contain models that answered 404", () => {
  const gemini = geminiModelChain({});
  const groq = groqModelChain({});
  for (const dead of ["gemini-2.5-flash-lite", "gemini-2.5-flash"]) {
    assert.equal(gemini.includes(dead), false, `${dead} is 404 for this project`);
  }
  for (const dead of ["llama-3.3-70b-versatile", "qwen/qwen3-32b"]) {
    assert.equal(groq.includes(dead), false, `${dead} is 404 for this project`);
  }
  assert.equal(groq.includes("openai/gpt-oss-20b"), true);
});

test("secrets are redacted before they reach a record", () => {
  const redacted = redactSecrets('{"key":"AIzaSyD-abcdefghijklmnop","auth":"Bearer gsk_abcdefghijklmnop"}');
  assert.equal(redacted.includes("AIzaSyD-abcdefghijklmnop"), false);
  assert.equal(redacted.includes("gsk_abcdefghijklmnop"), false);
  assert.equal(/REDACTED/.test(redacted), true);
});

/* ------------------- apply-hypothesis-params end-to-end ------------------ */

function runApply(mutateCycle) {
  const dir = mkdtempSync(join(tmpdir(), "auto-dev-apply-"));
  const loopDir = join(dir, "docs", "research-loop");
  mkdirSync(loopDir, { recursive: true });
  writeFileSync(join(loopDir, "active-params.json"), `${JSON.stringify(ACTIVE, null, 2)}\n`);
  writeFileSync(join(loopDir, "last-good-params.json"), `${JSON.stringify(ACTIVE, null, 2)}\n`);
  const cycle = {
    generatedAt: "2026-11-30T00:00:00.000Z",
    suggestion: { target: "crypto-futures-1h", hypothesis: "Use stronger regularization.", focus: "calibration", params: {}, notes: "" },
    ...mutateCycle,
  };
  writeFileSync(join(loopDir, "latest-cycle.json"), `${JSON.stringify(cycle, null, 2)}\n`);
  const script = resolve("scripts/apply-hypothesis-params.js");
  const result = spawnSync(process.execPath, [script, "apply"], { cwd: dir, encoding: "utf8" });
  const active = JSON.parse(readFileSync(join(loopDir, "active-params.json"), "utf8"));
  rmSync(dir, { recursive: true, force: true });
  return { result, active, stdout: result.stdout.trim() };
}

test("apply: empty params object falls through to intent parsing (the old {} bug)", () => {
  const { result, active } = runApply();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(active.l2, Number((ACTIVE.l2 * 1.25).toFixed(6)));
  assert.equal(active.learningRate, ACTIVE.learningRate);
});

test("apply: hypothesis without a parameter intent changes nothing and exits 3", () => {
  const { result, active } = runApply({
    suggestion: { target: "crypto-futures-1h", hypothesis: "Add a new volatility feature.", focus: "general", params: {}, notes: "" },
  });
  assert.equal(result.status, 3, result.stderr);
  assert.deepEqual(active, ACTIVE);
});

test("apply: a skipped cycle can never move parameters", () => {
  const { result, active } = runApply({
    skipped: true,
    skipReason: "no_change_detected",
    suggestion: { target: "crypto-futures-1h", hypothesis: "Use stronger regularization.", focus: "calibration", params: { l2: 0.5 } },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(active, ACTIVE);
});

test("parseIntentParams is deterministic and direction-correct", () => {
  const up = parseIntentParams("raise l2 x1.25", ACTIVE);
  const down = parseIntentParams("lower l2", ACTIVE);
  assert.equal(up.params.l2, Number((ACTIVE.l2 * 1.25).toFixed(6)));
  assert.equal(down.params.l2, Number((ACTIVE.l2 * 0.8).toFixed(6)));
  assert.deepEqual(parseIntentParams("raise l2 x1.25", ACTIVE), up);
});

test("PARAM_DEFAULTS are all inside their bounds", () => {
  const resolved = resolveParams({ explicit: PARAM_DEFAULTS, intentText: "", current: PARAM_DEFAULTS });
  assert.equal(resolved.changes.length, 0);
});
