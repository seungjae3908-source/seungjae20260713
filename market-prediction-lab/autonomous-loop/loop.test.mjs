import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { buildPublicState } from "./status-server.mjs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

import {
  assertExperimentWindowAllowed,
  budgetExceeded,
  dedupeKeyOf,
  evaluateExperiment,
  inspectLedger,
  LedgerIntegrityError,
  readLedger,
  runLoop,
  selectNextHypothesis,
  writeStateAtomic,
  HOLDOUT_WINDOW,
  TRAIN_WINDOW,
} from "./loop.mjs";

const dirFor = () => mkdtempSync(resolve(tmpdir(), "auto-loop-test-"));

const TRAIN_SUBWINDOW = { from: Date.parse("2026-03-02T00:00:00Z"), to: Date.parse("2026-03-23T00:00:00Z") };
const HOLDOUT_SUBWINDOW = { from: Date.parse("2026-09-02T00:00:00Z"), to: Date.parse("2026-09-20T00:00:00Z") };

const hypothesis = (id, spec = { emaFast: 9, emaSlow: 21 }, window = TRAIN_SUBWINDOW) => ({
  id,
  executor: "smoke-trend",
  window,
  spec: { tpAtrMult: 1, slAtrMult: 2.5, horizonBars: 32, ...spec },
});

test("holdout window is refused before any data is touched", () => {
  assert.throws(() => assertExperimentWindowAllowed(HOLDOUT_SUBWINDOW), /HOLDOUT_GUARD/);
  assert.throws(
    () => assertExperimentWindowAllowed({ from: TRAIN_WINDOW.to - 1000, to: HOLDOUT_WINDOW.from + 1000 }),
    /HOLDOUT_GUARD/,
  );
  assert.equal(assertExperimentWindowAllowed(TRAIN_SUBWINDOW), true);
});

test("windows outside the train region are refused", () => {
  assert.throws(
    () => assertExperimentWindowAllowed({ from: Date.parse("2026-07-02T00:00:00Z"), to: Date.parse("2026-07-20T00:00:00Z") }),
    /OUTSIDE_TRAIN/,
  );
});

test("dedupe key separates same rule on different windows but matches identical experiments", () => {
  const a = hypothesis("H1");
  const b = hypothesis("H1-copy");
  const otherWindow = hypothesis("H2", { emaFast: 9, emaSlow: 21 }, { from: TRAIN_SUBWINDOW.from + 86_400_000, to: TRAIN_SUBWINDOW.to });
  assert.equal(dedupeKeyOf(a), dedupeKeyOf(b));
  assert.notEqual(dedupeKeyOf(a), dedupeKeyOf(otherWindow));
});

test("selectNextHypothesis flags duplicates already present in the ledger", () => {
  const h = hypothesis("H-dup");
  const key = dedupeKeyOf(h);
  const selection = selectNextHypothesis({ hypotheses: [h], history: [{ dedupeKey: key }], attemptedIds: [] });
  assert.equal(selection.duplicate, true);
});

test("budgetExceeded enforces cycles, wall clock and failure limits", () => {
  const budget = { maxCycles: 3, maxWallClockMs: 1000, maxFailures: 2 };
  assert.equal(budgetExceeded({ cycle: 3, startedAt: 0, failures: 0 }, budget, 10), "MAX_CYCLES");
  assert.equal(budgetExceeded({ cycle: 1, startedAt: 0, failures: 0 }, budget, 2000), "MAX_WALL_CLOCK");
  assert.equal(budgetExceeded({ cycle: 1, startedAt: 0, failures: 2 }, budget, 10), "MAX_FAILURES");
  assert.equal(budgetExceeded({ cycle: 1, startedAt: 0, failures: 0 }, budget, 10), null);
});

test("evaluateExperiment rejects on sample, gross edge, cost floor and fold concentration", () => {
  const mk = (net, gross, n) => Array.from({ length: n }, (_, i) => ({ grossBps: i === 0 ? gross * n - gross * (n - 1) : gross, netBps: net }));
  assert.equal(evaluateExperiment({ trades: [], spec: {}, minTrades: 30 }).reason, "NO_TRADES");
  assert.match(evaluateExperiment({ trades: mk(1, 1, 10), spec: {}, minTrades: 30 }).reason, /INSUFFICIENT_SAMPLE/);
  assert.equal(evaluateExperiment({ trades: mk(-5, -5, 40), spec: {}, minTrades: 30 }).reason, "GROSS_EV_NOT_POSITIVE");
  assert.equal(evaluateExperiment({ trades: mk(-2, 25, 40), spec: {}, minTrades: 30 }).reason, "COST_FLOOR_NOT_CLEARED");
});

test("loop switches hypothesis after rejection and stops at the cycle budget", async () => {
  const dir = dirFor();
  const executed = [];
  const result = await runLoop({
    dir,
    hypotheses: [hypothesis("A"), hypothesis("B", { emaFast: 20, emaSlow: 50 }), hypothesis("C", { emaFast: 50, emaSlow: 100 })],
    budget: { maxCycles: 2, maxWallClockMs: 60_000, maxFailures: 9 },
    executor: async ({ hypothesis: h }) => {
      executed.push(h.id);
      return { outcome: "REJECT", reason: "TEST_REJECT", metrics: { trades: 1 } };
    },
    now: () => Date.parse("2026-12-02T00:00:00Z"),
  });
  assert.deepEqual(executed, ["A", "B"]);
  assert.equal(result.state.cycle, 2);
  assert.equal(result.state.status, "STOPPED_BUDGET");
  assert.equal(result.state.stopReason, "MAX_CYCLES");
  assert.equal(result.state.nextHypothesisId, "C");
  rmSync(dir, { recursive: true, force: true });
});

test("restart resumes from checkpoint without repeating executed hypotheses", async () => {
  const dir = dirFor();
  const hypotheses = [hypothesis("A"), hypothesis("B", { emaFast: 20, emaSlow: 50 })];
  const first = await runLoop({
    dir,
    hypotheses,
    budget: { maxCycles: 1, maxWallClockMs: 60_000, maxFailures: 9 },
    executor: async () => ({ outcome: "REJECT", reason: "TEST_REJECT", metrics: { trades: 1 } }),
    now: () => Date.parse("2026-12-02T00:00:00Z"),
  });
  assert.equal(first.state.cycle, 1);

  const executed = [];
  const second = await runLoop({
    dir,
    hypotheses,
    budget: { maxCycles: 4, maxWallClockMs: 60_000, maxFailures: 9 },
    executor: async ({ hypothesis: h }) => {
      executed.push(h.id);
      return { outcome: "REJECT", reason: "TEST_REJECT", metrics: { trades: 1 } };
    },
    now: () => Date.parse("2026-12-02T00:10:00Z"),
  });
  assert.deepEqual(executed, ["B"], "only the un-attempted hypothesis runs after resume");
  assert.equal(second.state.resumedFromCheckpoint, true);
  assert.equal(readLedger(resolve(dir, "history.jsonl")).length, 2);
  rmSync(dir, { recursive: true, force: true });
});

test("failure limit stops the loop and records the error without throwing", async () => {
  const dir = dirFor();
  const result = await runLoop({
    dir,
    hypotheses: [hypothesis("A"), hypothesis("B", { emaFast: 20, emaSlow: 50 })],
    budget: { maxCycles: 5, maxWallClockMs: 60_000, maxFailures: 1 },
    executor: async ({ hypothesis: h }) => {
      if (h.id === "A") throw new Error("EXECUTOR_BLEW_UP");
      return { outcome: "ACCEPT", reason: null, metrics: { trades: 99 } };
    },
    now: () => Date.parse("2026-12-02T00:00:00Z"),
  });
  assert.equal(result.cycleResults[0].outcome, "ERROR");
  assert.match(result.cycleResults[0].reason, /EXECUTOR_BLEW_UP/);
  assert.equal(result.state.status, "STOPPED_BUDGET");
  assert.equal(result.state.stopReason, "MAX_FAILURES");
  rmSync(dir, { recursive: true, force: true });
});

test("holdout guard blocks a queued holdout hypothesis during the loop", async () => {
  const dir = dirFor();
  const result = await runLoop({
    dir,
    hypotheses: [hypothesis("HOLD", {}, HOLDOUT_SUBWINDOW)],
    budget: { maxCycles: 3, maxWallClockMs: 60_000, maxFailures: 9 },
    executor: async () => {
      throw new Error("executor must never run for a sealed window");
    },
    now: () => Date.parse("2026-12-02T00:00:00Z"),
  });
  assert.equal(result.cycleResults[0].outcome, "ERROR");
  assert.match(result.cycleResults[0].reason, /HOLDOUT_GUARD/);
  assert.equal(result.cycleResults[0].promoted, false);
  assert.equal(result.cycleResults[0].executionAuthority, "NONE");
  rmSync(dir, { recursive: true, force: true });
});

test("state file is replaced atomically and survives a corrupt write", () => {
  const dir = dirFor();
  const path = resolve(dir, "loop-state.json");
  writeStateAtomic(path, { cycle: 1 });
  writeFileSync(resolve(dir, "loop-state.json.tmp-999"), "{ not json");
  const state = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(state.cycle, 1);
  rmSync(dir, { recursive: true, force: true });
});


/* ------------------------------------------------ 10차 E2E-RESEARCH-RESULT-LEDGER */

const validRow = (cycle, overrides = {}) => ({
  tsIso: new Date(Date.parse("2026-12-02T00:00:00Z") + cycle * 1000).toISOString(),
  cycle,
  hypothesisId: `H-${cycle}`,
  dedupeKey: `key-${cycle}`,
  outcome: "REJECT",
  reason: "TEST_REJECT",
  metrics: { trades: 1 },
  promoted: false,
  executionAuthority: "NONE",
  ...overrides,
});

const writeLedgerFile = (dir, rows, { corruptAt = -1 } = {}) => {
  const lines = rows.map((row) => JSON.stringify(row));
  if (corruptAt >= 0) lines.splice(corruptAt, 0, "{ corrupt-not-json");
  writeFileSync(resolve(dir, "history.jsonl"), `${lines.join("\n")}\n`);
};

test("corrupt ledger lines are surfaced, never silently dropped to zero rows", () => {
  const dir = dirFor();
  writeLedgerFile(dir, [validRow(1), validRow(2)], { corruptAt: 1 });
  const report = inspectLedger(resolve(dir, "history.jsonl"));
  assert.equal(report.corruptLines.length, 1);
  assert.equal(report.corruptLines[0].line, 2);
  assert.equal(report.rows.length, 2, "parsable rows stay available for reconciliation");
  assert.throws(() => readLedger(resolve(dir, "history.jsonl")), LedgerIntegrityError);
  rmSync(dir, { recursive: true, force: true });
});

test("ledger order reversals and duplicate cycles are detected", () => {
  const dir = dirFor();
  writeLedgerFile(dir, [validRow(1), validRow(2), validRow(2, { tsIso: "2026-12-01T23:00:00.000Z" })]);
  const report = inspectLedger(resolve(dir, "history.jsonl"));
  assert.equal(report.reversals.filter((row) => row.kind === "cycle").length, 1);
  assert.equal(report.reversals.filter((row) => row.kind === "timestamp").length, 1);
  assert.deepEqual(report.duplicateCycles.map((row) => row.cycle), [2]);
  rmSync(dir, { recursive: true, force: true });
});

test("loop refuses to run on a corrupt ledger instead of resetting dedupe and appending duplicates", async () => {
  const dir = dirFor();
  writeLedgerFile(dir, [validRow(1)], { corruptAt: 1 });
  const before = readFileSync(resolve(dir, "history.jsonl"), "utf8");
  writeFileSync(resolve(dir, "loop-state.json"), JSON.stringify({
    cycle: 1, startedAt: 0, elapsedMs: 0, failures: 0, attemptedIds: ["H-1"], status: "IDLE", nextHypothesisId: null, lastOutcome: "REJECT",
  }));
  let executed = 0;
  const result = await runLoop({
    dir,
    hypotheses: [hypothesis("H-1"), hypothesis("NEXT", { emaFast: 20, emaSlow: 50 })],
    budget: { maxCycles: 3, maxWallClockMs: 60_000, maxFailures: 9 },
    executor: async () => { executed += 1; return { outcome: "ACCEPT", reason: null, metrics: { trades: 99 } }; },
    now: () => Date.parse("2026-12-02T00:00:00Z"),
  });
  assert.equal(executed, 0, "no experiment may run while the ledger is corrupt");
  assert.equal(result.state.status, "STOPPED_LEDGER_CORRUPT");
  assert.equal(result.state.stopReason, "LEDGER_CORRUPT");
  assert.equal(result.state.ledgerIntegrity.ok, false);
  assert.equal(result.state.ledgerIntegrity.corruptLines.length, 1);
  assert.equal(readFileSync(resolve(dir, "history.jsonl"), "utf8"), before, "append-only ledger must not be rewritten");
  rmSync(dir, { recursive: true, force: true });
});

test("corrupt state is not overwritten with defaults that would forget budget and dedupe", async () => {
  const dir = dirFor();
  writeLedgerFile(dir, [validRow(1)]);
  const ledgerBefore = readFileSync(resolve(dir, "history.jsonl"), "utf8");
  writeFileSync(resolve(dir, "loop-state.json"), "{ corrupt-state");
  let executed = 0;
  const result = await runLoop({
    dir,
    hypotheses: [hypothesis("NEXT")],
    budget: { maxCycles: 3, maxWallClockMs: 60_000, maxFailures: 9 },
    executor: async () => { executed += 1; return { outcome: "ACCEPT", reason: null, metrics: { trades: 9 } }; },
    now: () => Date.parse("2026-12-02T00:00:00Z"),
  });
  assert.equal(executed, 0);
  assert.equal(result.state.status, "STOPPED_STATE_CORRUPT");
  assert.equal(readFileSync(resolve(dir, "loop-state.json"), "utf8"), "{ corrupt-state");
  assert.equal(readFileSync(resolve(dir, "history.jsonl"), "utf8"), ledgerBefore);
  rmSync(dir, { recursive: true, force: true });
});

test("status report exposes ledger integrity instead of reporting zero experiments", () => {
  const dir = dirFor();
  writeLedgerFile(dir, [validRow(1), validRow(2)], { corruptAt: 2 });
  writeFileSync(resolve(dir, "loop-state.json"), JSON.stringify({
    cycle: 2, startedAt: 0, elapsedMs: 10, failures: 2, attemptedIds: ["H-1", "H-2"], status: "STOPPED_EXHAUSTED", nextHypothesisId: null, lastOutcome: "REJECT",
  }));
  writeFileSync(resolve(dir, "hypotheses.json"), JSON.stringify([{ id: "H-1" }, { id: "H-2" }]));
  const report = buildPublicState(dir);
  assert.equal(report.ledgerIntegrity.ok, false);
  assert.equal(report.ledgerIntegrity.corruptLines.length, 1);
  assert.equal(report.counts.ledgerRows, 2, "valid rows must still be counted");
  assert.equal(report.integrityStatus, "LEDGER_INTEGRITY_WARNING");
  assert.equal(report.integrity.failuresMatchLedger, true);
  rmSync(dir, { recursive: true, force: true });
});

test("missing state with a non-empty ledger is reported as unavailable, not as no history", () => {
  const dir = dirFor();
  writeLedgerFile(dir, [validRow(1), validRow(2), validRow(3)]);
  const report = buildPublicState(dir);
  assert.equal(report.status, "STATE_UNAVAILABLE");
  assert.match(report.message, /3건/);
  assert.equal(report.counts.ledgerRows, 3);
  assert.notEqual(report.state, "NO_STATE");
  rmSync(dir, { recursive: true, force: true });
});

test("a clean run records ledger integrity in the returned state", async () => {
  const dir = dirFor();
  const result = await runLoop({
    dir,
    hypotheses: [hypothesis("A"), hypothesis("B", { emaFast: 20, emaSlow: 50 })],
    budget: { maxCycles: 2, maxWallClockMs: 60_000, maxFailures: 9 },
    executor: async () => ({ outcome: "REJECT", reason: "TEST_REJECT", metrics: { trades: 1 } }),
    now: () => Date.parse("2026-12-02T00:00:00Z"),
  });
  assert.equal(result.ledgerIntegrity.ok, true);
  assert.equal(result.ledgerIntegrity.rows, 2);
  assert.deepEqual(result.state.ledgerIntegrity, result.ledgerIntegrity);
  rmSync(dir, { recursive: true, force: true });
});
