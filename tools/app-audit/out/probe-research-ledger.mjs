// 10차 E2E-RESEARCH-RESULT-LEDGER 읽기 전용 probe.
// 3단 체인(실제 캔들 산출물 → append-only 원장 → 상태 보고서)을 재계산/재집계로 대조한다.
// 실제 state 디렉터리는 읽기만 하며, 손상 시나리오는 temp 복사본에서만 만든다.
import { readFileSync, mkdtempSync, writeFileSync, rmSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runTrendExperiment, evaluateExperiment, dedupeKeyOf, HOLDOUT_WINDOW, TRAIN_WINDOW } from '../../../market-prediction-lab/autonomous-loop/loop.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DIR = resolve(HERE, '../../../market-prediction-lab/autonomous-loop/state');
const read = (name) => readFileSync(resolve(DIR, name), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
const hypotheses = JSON.parse(readFileSync(resolve(DIR, 'hypotheses.json'), 'utf8'));
const ledger = read('history.jsonl');
const state = JSON.parse(readFileSync(resolve(DIR, 'loop-state.json'), 'utf8'));
const cacheFile = JSON.parse(readFileSync(resolve(DIR, 'cache', 'BTCUSDT-15m-1772409600000-1774224000000.json'), 'utf8')).candles;

const near = (a, b) => (a == null && b == null) || (typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) <= 1e-9);

// 1) 실제 실험 산출물 → 원장 재계산 대조
const replay = ledger.map((row) => {
  const hypothesis = hypotheses.find((h) => h.id === row.hypothesisId) ?? null;
  if (!hypothesis) return { cycle: row.cycle, id: row.hypothesisId, error: 'HYPOTHESIS_NOT_IN_REGISTRY' };
  const key = dedupeKeyOf(hypothesis);
  const trades = runTrendExperiment({ candles: cacheFile, spec: hypothesis.spec });
  const evaluated = evaluateExperiment({ trades, spec: hypothesis.spec, minTrades: 30 });
  const metricDiff = Object.fromEntries(Object.entries(row.metrics ?? {}).filter(([k, v]) => !near(v, evaluated.metrics[k])).map(([k, v]) => [k, { ledger: v, replay: evaluated.metrics[k] }]));
  return {
    cycle: row.cycle,
    id: row.hypothesisId,
    dedupeKeyMatch: key === row.dedupeKey,
    outcomeMatch: evaluated.outcome === row.outcome,
    reasonMatch: (evaluated.reason ?? null) === (row.reason ?? null),
    metricsMatch: Object.keys(metricDiff).length === 0,
    metricDiff,
    ledgerOutcome: row.outcome,
    replayOutcome: evaluated.outcome,
    windowInsideTrain: hypothesis.window.from >= TRAIN_WINDOW.from && hypothesis.window.to <= TRAIN_WINDOW.to,
    windowOverlapsHoldout: hypothesis.window.from <= HOLDOUT_WINDOW.to && hypothesis.window.to >= HOLDOUT_WINDOW.from,
    promoted: row.promoted,
    executionAuthority: row.executionAuthority,
  };
});

// 2) append-only 원장 무결성 (역전/중복/타임스탬프)
const reversals = [];
for (let i = 1; i < ledger.length; i += 1) {
  if (Number(ledger[i].cycle) <= Number(ledger[i - 1].cycle)) reversals.push({ line: i + 1, cycle: ledger[i].cycle, previousCycle: ledger[i - 1].cycle });
  const at = Date.parse(ledger[i].tsIso);
  const before = Date.parse(ledger[i - 1].tsIso);
  if (Number.isFinite(at) && Number.isFinite(before) && at < before) reversals.push({ line: i + 1, kind: 'timestamp' });
}
const duplicateCycles = ledger.map((r) => r.cycle).filter((c, i, a) => a.indexOf(c) !== i);

// 3) 상태 보고서 집계 vs 원장 재집계
const reportCounts = {
  ledgerRows: ledger.length,
  accepted: ledger.filter((r) => r.outcome === 'ACCEPT').length,
  rejected: ledger.filter((r) => r.outcome === 'REJECT').length,
  skippedDuplicate: ledger.filter((r) => r.outcome === 'SKIPPED_DUPLICATE').length,
  errors: ledger.filter((r) => r.outcome === 'ERROR').length,
};
const stateCounts = {
  cycle: state.cycle,
  failures: state.failures,
  attempted: (state.attemptedIds ?? []).length,
};
const ledgerFailures = ledger.filter((r) => !['ACCEPT', 'SKIPPED_DUPLICATE'].includes(r.outcome)).length;
const ledgerHypotheses = new Set(ledger.map((r) => r.hypothesisId));
const stateAttempted = new Set(state.attemptedIds ?? []);

// 4) 손상 원장이 현재 어떻게 읽히는지 (temp 복사본에서만)
const temp = mkdtempSync(resolve(tmpdir(), 'ledger-probe-'));
cpSync(DIR, temp, { recursive: true });
writeFileSync(resolve(temp, 'history.jsonl'), `${JSON.stringify(ledger[0])}\n{corrupt-not-json\n${JSON.stringify(ledger[1])}\n`);
const { readLedger } = await import('../../../market-prediction-lab/autonomous-loop/loop.mjs');
let corruptRead;
try { corruptRead = { threw: false, rows: readLedger(resolve(temp, 'history.jsonl')).length }; }
catch (error) { corruptRead = { threw: true, message: error.message }; }
rmSync(temp, { recursive: true, force: true });

console.log(JSON.stringify({
  kind: 'E2E-RESEARCH-RESULT-LEDGER-probe',
  generatedAt: new Date().toISOString(),
  chain: { ledgerRows: ledger.length, registryHypotheses: hypotheses.length, cacheCandles: cacheFile.length },
  artifactToLedger: { rows: replay, mismatches: replay.filter((r) => r.error || !r.dedupeKeyMatch || !r.outcomeMatch || !r.reasonMatch || !r.metricsMatch).length },
  ledgerIntegrity: { reversals, duplicateCycles, corruptLines: 0 },
  reportVsLedger: {
    reportCounts,
    stateCounts,
    ledgerFailures,
    failuresMatch: state.failures === ledgerFailures,
    ledgerHypothesesMissingFromState: [...ledgerHypotheses].filter((id) => !stateAttempted.has(id)),
    stateAttemptedNotInLedger: [...stateAttempted].filter((id) => !ledgerHypotheses.has(id)),
  },
  corruptLedgerBehaviour: corruptRead,
}, null, 2));
