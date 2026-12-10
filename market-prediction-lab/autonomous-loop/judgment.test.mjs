import test from "node:test";
import assert from "node:assert/strict";

import {
  CAUSE_REMEDY,
  FAILURE_CAUSES,
  decideContinuation,
  failureCauseOf,
  failureRecordOf,
  freeModelOnly,
  nextHypothesisFrom,
  significanceOf,
} from "./judgment.mjs";

const trades = (n, netBps, spread = 20) =>
  Array.from({ length: n }, (_, i) => ({ netBps: netBps + (i % 2 === 0 ? spread : -spread) }));

const hypothesis = (id, spec = { tpAtrMult: 1, slAtrMult: 2.5, horizonBars: 32, emaFast: 9, emaSlow: 21 }) => ({
  id,
  executor: "smoke-trend",
  window: { from: 1, to: 2 },
  spec,
});

/* ------------------------------------------------------------- 유의성 */

test("significance is not claimed on a small sample", () => {
  const result = significanceOf({ trades: trades(20, 30) });
  assert.equal(result.evaluable, false);
  assert.equal(result.significant, false);
  assert.match(result.reason, /SAMPLE_TOO_SMALL/);
});

test("large positive edge with stable dispersion is significant", () => {
  const result = significanceOf({ trades: trades(80, 40, 15) });
  assert.equal(result.evaluable, true);
  assert.equal(result.significant, true);
  assert.ok(result.z >= 1.64);
});

test("large sample with no edge is not significant", () => {
  const result = significanceOf({ trades: trades(120, 0, 25) });
  assert.equal(result.evaluable, true);
  assert.equal(result.significant, false);
  assert.equal(result.reason, "NOT_SIGNIFICANT");
});

test("zero variance does not produce a fake pass", () => {
  const flat = Array.from({ length: 60 }, () => ({ netBps: 10 }));
  const result = significanceOf({ trades: flat });
  assert.equal(result.significant, false);
  assert.equal(result.reason, "ZERO_VARIANCE");
});

/* --------------------------------------------------------- 원인 분류 */

test("every evaluation reason maps into the declared cause taxonomy", () => {
  const cases = [
    ["NO_TRADES", "NO_TRADES"],
    ["INSUFFICIENT_SAMPLE(12<40)", "SAMPLE_TOO_SMALL"],
    ["GROSS_EV_NOT_POSITIVE", "NO_RAW_EDGE"],
    ["COST_FLOOR_NOT_CLEARED", "COST_EROSION"],
    ["FOLD_CONCENTRATION", "FOLD_CONCENTRATION"],
    ["NOT_SIGNIFICANT", "NOT_SIGNIFICANT"],
    ["OOS_WINDOW_DEGRADED", "OOS_DEGRADATION"],
    [null, "UNKNOWN"],
  ];
  for (const [reason, cause] of cases) {
    assert.equal(failureCauseOf(reason), cause, String(reason));
    assert.ok(FAILURE_CAUSES.includes(cause));
  }
});

test("each cause carries an actionable remedy", () => {
  for (const cause of FAILURE_CAUSES) {
    assert.ok(CAUSE_REMEDY[cause], cause);
    assert.equal(typeof CAUSE_REMEDY[cause].note, "string");
  }
});

/* --------------------------------------------------------- 실패 기록 */

test("failure record captures hypothesis, cause, metrics and significance", () => {
  const h = hypothesis("h1");
  const evaluation = { outcome: "REJECT", reason: "COST_FLOOR_NOT_CLEARED", metrics: { trades: 55, grossEvBps: 9, netEvBps: -4 } };
  const record = failureRecordOf({ hypothesis: h, evaluation, significance: { significant: false }, at: "2026-12-05T00:00:00Z" });

  assert.equal(record.kind, "FAILURE");
  assert.equal(record.hypothesisId, "h1");
  assert.equal(record.cause, "COST_EROSION");
  assert.equal(record.remedy.field, "tpAtrMult");
  assert.equal(record.evaluation ?? null, null);
  assert.deepEqual(record.metrics, evaluation.metrics);
  assert.equal(record.at, "2026-12-05T00:00:00Z");
});

/* ------------------------------------------------------ 다음 연구 선택 */

test("cost erosion increases the target multiple instead of touching unrelated fields", () => {
  const h = hypothesis("h2", { tpAtrMult: 1, slAtrMult: 2.5, horizonBars: 32 });
  const variation = nextHypothesisFrom({ hypothesis: h, failureRecord: { cause: "COST_EROSION" } });

  assert.equal(variation.hypothesis.spec.tpAtrMult, 1.5);
  assert.equal(variation.hypothesis.spec.slAtrMult, 2.5);
  assert.equal(variation.hypothesis.spec.horizonBars, 32);
  assert.equal(variation.hypothesis.parentId, "h2");
  assert.match(variation.action, /TPATRMULT/);
});

test("overfit evidence abandons the family instead of tuning it", () => {
  for (const cause of ["OOS_DEGRADATION", "DATA_QUALITY", "UNKNOWN"]) {
    const variation = nextHypothesisFrom({ hypothesis: hypothesis("h3"), failureRecord: { cause } });
    assert.equal(variation.hypothesis, null, cause);
    assert.equal(variation.action, "ABANDON_AND_MOVE_ON");
  }
});

test("non-numeric remedy fields are rejected rather than silently skipped", () => {
  const h = hypothesis("h4", { horizonBars: "32" });
  const variation = nextHypothesisFrom({ hypothesis: h, failureRecord: { cause: "NO_TRADES" } });
  assert.equal(variation.hypothesis, null);
  assert.equal(variation.action, "FIELD_NOT_NUMERIC");
});

/* ------------------------------------------------------ 반복/종료 결정 */

test("continuation prefers an untried hypothesis", () => {
  const decision = decideContinuation({
    hypotheses: [hypothesis("a"), hypothesis("b")],
    attemptedIds: ["a"],
    history: [],
  });
  assert.equal(decision.decision, "CONTINUE");
  assert.equal(decision.hypothesis.id, "b");
});

test("when everything is tried, the loop varies the last failure", () => {
  const decision = decideContinuation({
    hypotheses: [hypothesis("a")],
    attemptedIds: ["a"],
    history: [{ outcome: "REJECT", hypothesisId: "a", cause: "NO_RAW_EDGE" }],
  });
  assert.equal(decision.decision, "CONTINUE");
  assert.equal(decision.reason, "VARIATION_OF_LAST_FAILURE");
  assert.equal(decision.hypothesis.spec.emaFast, 11);
});

test("overfit failure stops the loop with an explicit reason", () => {
  const decision = decideContinuation({
    hypotheses: [hypothesis("a")],
    attemptedIds: ["a"],
    history: [{ outcome: "REJECT", hypothesisId: "a", cause: "OOS_DEGRADATION" }],
  });
  assert.equal(decision.decision, "STOP");
  assert.equal(decision.reason, "NO_UNTRIED_HYPOTHESIS");
});

test("budget guard stops the loop", () => {
  const decision = decideContinuation({
    hypotheses: [hypothesis("a")],
    history: [{ outcome: "REJECT" }, { outcome: "REJECT" }],
    budget: { maxFailures: 2 },
  });
  assert.equal(decision.decision, "STOP");
  assert.match(decision.reason, /MAX_FAILURES/);
});

test("failure dominance stops a loop that cannot find an edge", () => {
  const history = [
    ...Array.from({ length: 3 }, () => ({ outcome: "REJECT" })),
    { outcome: "ACCEPT" },
  ];
  const decision = decideContinuation({ hypotheses: [hypothesis("a")], history, attemptedIds: [] });
  assert.equal(decision.decision, "STOP");
  assert.equal(decision.reason, "FAILURE_DOMINANCE");
});

/* --------------------------------------------------------- 모델 정책 */

test("only free model families are allowed", () => {
  for (const name of ["gemini-2.0-flash", "groq/llama-3.3-70b", "gemma-2-9b"]) {
    assert.equal(freeModelOnly(name).allowed, true, name);
  }
  for (const name of ["gpt-4o", "claude-3-opus", "", null]) {
    assert.equal(freeModelOnly(name).allowed, false, String(name));
  }
  assert.equal(freeModelOnly("gpt-4o").reason, "PAID_OR_UNKNOWN_MODEL");
});

test("decisions are deterministic for identical inputs", () => {
  const args = {
    hypotheses: [hypothesis("a"), hypothesis("b")],
    attemptedIds: [],
    history: [{ outcome: "REJECT", hypothesisId: "z", cause: "COST_EROSION" }],
  };
  assert.deepEqual(decideContinuation(args), decideContinuation(args));
});

/* ------------------------------------------------- 통합 판정(loop.mjs 연계) */

test("judgeExperiment keeps a cost-clearing ACCEPT only when it is significant", async () => {
  const { evaluateExperiment } = await import("./loop.mjs");
  const { judgeExperiment } = await import("./judgment.mjs");
  const spec = { tpAtrMult: 1, slAtrMult: 2.5, horizonBars: 32 };
  const strong = Array.from({ length: 60 }, (_, i) => ({ grossBps: 60, netBps: 42 + (i % 2 ? 6 : -6) }));
  const evaluation = evaluateExperiment({ trades: strong, spec, minTrades: 40 });
  assert.equal(evaluation.outcome, "ACCEPT");

  const judged = judgeExperiment({ hypothesis: hypothesis("h9", spec), evaluation, trades: strong, at: "2026-12-05T00:00:00Z" });
  assert.equal(judged.verdict, "ACCEPT");
  assert.equal(judged.significance.significant, true);
  assert.equal(judged.failureRecord, null);
});

test("judgeExperiment downgrades a thin-sample ACCEPT to HOLD instead of promoting it", async () => {
  const { evaluateExperiment } = await import("./loop.mjs");
  const { judgeExperiment } = await import("./judgment.mjs");
  const spec = { tpAtrMult: 1, slAtrMult: 2.5, horizonBars: 32 };
  const thin = Array.from({ length: 12 }, () => ({ grossBps: 70, netBps: 52 }));
  const evaluation = evaluateExperiment({ trades: thin, spec, minTrades: 10 });
  assert.equal(evaluation.outcome, "ACCEPT");

  const judged = judgeExperiment({ hypothesis: hypothesis("h10", spec), evaluation, trades: thin });
  assert.equal(judged.verdict, "HOLD");
  assert.match(judged.reason, /SAMPLE_TOO_SMALL/);
  assert.equal(judged.failureRecord, null);
});

test("judgeExperiment turns a noisy ACCEPT into a recorded failure with a next hypothesis", async () => {
  const { evaluateExperiment } = await import("./loop.mjs");
  const { judgeExperiment } = await import("./judgment.mjs");
  const spec = { tpAtrMult: 1, slAtrMult: 2.5, horizonBars: 32 };
  // 평균은 +지만 분산이 커서 유의하지 않은 표본
  const noisy = Array.from({ length: 80 }, (_, i) => ({ grossBps: 40, netBps: i % 2 === 0 ? 60 : -58 }));
  const evaluation = evaluateExperiment({ trades: noisy, spec, minTrades: 40 });

  const judged = judgeExperiment({ hypothesis: hypothesis("h11", spec), evaluation, trades: noisy });
  assert.equal(judged.verdict, "REJECT");
  assert.equal(judged.reason, "NOT_SIGNIFICANT");
  assert.equal(judged.failureRecord.cause, "NOT_SIGNIFICANT");
  assert.equal(judged.next.hypothesis.parentId, "h11");
});

/* --------------------------------------------- 실행기 래핑(loop 연결) */

test("withJudgment downgrades a non-significant ACCEPT and emits failure + next hypothesis records", async () => {
  const { withJudgment } = await import("./judgment.mjs");
  const records = [];
  const noisy = Array.from({ length: 80 }, (_, i) => ({ grossBps: 40, netBps: i % 2 === 0 ? 60 : -58 }));

  const executor = withJudgment({
    execute: async () => ({ outcome: "ACCEPT", reason: null, metrics: { trades: 80, grossEvBps: 1, netEvBps: 1 }, trades: noisy }),
    onRecord: (row) => records.push(row),
  });

  const result = await executor({ hypothesis: hypothesis("h20"), dir: ".", now: () => 0 });
  assert.equal(result.outcome, "REJECT");
  assert.equal(result.reason, "NOT_SIGNIFICANT");
  assert.equal(result.metrics.judgment.verdict, "REJECT");
  assert.deepEqual(records.map((r) => r.kind), ["FAILURE", "NEXT_HYPOTHESIS"]);
  assert.equal(records[0].cause, "NOT_SIGNIFICANT");
  assert.equal(records[1].hypothesis.parentId, "h20");
});

test("withJudgment leaves an ACCEPT untouched when the edge is significant", async () => {
  const { withJudgment } = await import("./judgment.mjs");
  const records = [];
  const strong = Array.from({ length: 60 }, (_, i) => ({ grossBps: 60, netBps: 42 + (i % 2 ? 6 : -6) }));

  const executor = withJudgment({
    execute: async () => ({ outcome: "ACCEPT", reason: null, metrics: { trades: 60 }, trades: strong }),
    onRecord: (row) => records.push(row),
  });

  const result = await executor({ hypothesis: hypothesis("h21"), dir: "." });
  assert.equal(result.outcome, "ACCEPT");
  assert.equal(records.length, 0);
  assert.equal(result.metrics.judgment.significance.significant, true);
});

test("withJudgment is transparent when the wrapped executor rejects", async () => {
  const { withJudgment } = await import("./judgment.mjs");
  const executor = withJudgment({
    execute: async () => ({ outcome: "REJECT", reason: "COST_FLOOR_NOT_CLEARED", metrics: { trades: 50, netEvBps: -3 }, trades: [] }),
  });
  const result = await executor({ hypothesis: hypothesis("h22") });
  assert.equal(result.outcome, "REJECT");
  assert.equal(result.reason, "COST_FLOOR_NOT_CLEARED");
});
