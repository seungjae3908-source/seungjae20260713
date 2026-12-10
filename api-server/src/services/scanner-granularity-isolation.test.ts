import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  GRANULARITY_BAR_MS,
  classifyGranularityIsolatedSample,
  granularityBarMsOf,
  granularityIsolationFromProvenance,
} from './signal-granularity-isolation.service';
import { barDurationMs } from './scanner-natural-signal.service';

const ratio = (value: number | null, denominatorSlots: number | null = 100, unavailableReason: string | null = null) =>
  ({ ratio: value, denominatorSlots, unavailableReason });

test('labels map to the same bar duration as the scanner contract', () => {
  for (const label of Object.keys(GRANULARITY_BAR_MS)) {
    assert.equal(GRANULARITY_BAR_MS[label], barDurationMs(label), label);
  }
  assert.equal(granularityBarMsOf('15m'), 900_000);
  assert.equal(granularityBarMsOf(' 1H '), 3_600_000);
  assert.equal(granularityBarMsOf('7m'), null, 'unknown labels are not guessed');
  assert.equal(granularityBarMsOf(null), null);
});

test('keeps 5m and 15m samples in separate groups with their own bar interval', () => {
  const status = classifyGranularityIsolatedSample({
    outcomes: [
      { signalId: 's1', granularity: '5m', ...ratio(0.9, 288) },
      { signalId: 's2', granularity: '5m', ...ratio(0.8, 288) },
      { signalId: 's3', granularity: '15m', ...ratio(0.5, 96) },
    ],
    minimumSampleSize: 2,
  });
  assert.equal(status.groups.length, 2);
  const five = status.groups.find((group) => group.granularity === '5m')!;
  const fifteen = status.groups.find((group) => group.granularity === '15m')!;
  assert.equal(five.barMs, 300_000);
  assert.equal(fifteen.barMs, 900_000);
  assert.equal(five.ratio.denominatorSlotsTotal, 576);
  assert.equal(fifteen.ratio.denominatorSlotsTotal, 96);
  assert.equal(five.verdict, 'READY_FOR_REVIEW');
  assert.equal(fifteen.verdict, 'INSUFFICIENT_SAMPLE', 'each group is judged on its own sample size');
});

test('never produces a ratio that mixes granularities', () => {
  const status = classifyGranularityIsolatedSample({
    outcomes: [
      { signalId: 's1', granularity: '5m', ...ratio(0.9) },
      { signalId: 's2', granularity: '1h', ...ratio(0.1) },
    ],
    minimumSampleSize: 1,
  });
  assert.equal(status.combinedRatio, null);
  assert.equal(status.combinedRatioReason, 'MIXED_GRANULARITY_AGGREGATION_NOT_ALLOWED');
  const means = status.groups.map((group) => group.ratioDistribution!.mean).sort();
  assert.deepEqual(means, [0.1, 0.9], 'each group keeps its own distribution');
});

test('does not count one signal twice when it appears in two granularities', () => {
  const status = classifyGranularityIsolatedSample({
    outcomes: [
      { signalId: 's1', granularity: '5m', ...ratio(0.9) },
      { signalId: 's1', granularity: '1h', ...ratio(0.9) },
      { signalId: 's2', granularity: '5m', ...ratio(0.9) },
    ],
    minimumSampleSize: 1,
  });
  assert.equal(status.totals.outcomeRecords, 3);
  assert.equal(status.totals.independentOutcomes, 2, 'signalId identity decides independence');
  assert.equal(status.crossGranularityDuplicateSignals, 1);
  assert.equal(status.crossGranularityDuplicateRecords, 2);
  assert.equal(status.identity.holds, true);
  assert.equal(status.identity.groupIndependentSum, 3);
  assert.equal(status.identity.groupIndependentSum - status.identity.crossGranularityDuplicateSignals, status.identity.independentOutcomes);
});

test('flags a group as ambiguous instead of reporting it ready when a signal spans granularities', () => {
  const status = classifyGranularityIsolatedSample({
    outcomes: [
      { signalId: 's1', granularity: '5m', ...ratio(0.9) },
      { signalId: 's1', granularity: '1h', ...ratio(0.9) },
    ],
    minimumSampleSize: 1,
  });
  for (const group of status.groups) {
    assert.equal(group.sampleIndependence, 'CROSS_GRANULARITY_AMBIGUOUS');
    assert.equal(group.verdict, 'INSUFFICIENT_DATA_EVIDENCE');
  }
});

test('keeps records with an unknown granularity label unassigned instead of guessing a group', () => {
  const status = classifyGranularityIsolatedSample({
    outcomes: [
      { signalId: 's1', granularity: '7m', ...ratio(0.9) },
      { signalId: 's2', granularity: '5m', ...ratio(0.9) },
    ],
    minimumSampleSize: 1,
  });
  assert.equal(status.groups.length, 1);
  assert.equal(status.unassigned.outcomeRecords, 1);
  assert.equal(status.unassigned.reason, 'GRANULARITY_UNKNOWN_OR_MISSING');
  assert.equal(status.unassigned.verdict, 'UNVERIFIED');
  assert.equal(status.totals.independentOutcomes, 2, 'unassigned stays in the global total');
});

test('keeps records without any granularity unassigned', () => {
  const status = classifyGranularityIsolatedSample({
    outcomes: [{ signalId: 's1', ...ratio(0.9) }],
    minimumSampleSize: 1,
  });
  assert.equal(status.groups.length, 0);
  assert.equal(status.unassigned.independentOutcomes, 1);
  assert.equal(status.combinedRatio, null);
});

test('degrades data evidence when the declared bar interval contradicts the label', () => {
  const status = classifyGranularityIsolatedSample({
    outcomes: [{ signalId: 's1', granularity: '5m', barMs: 900_000, ...ratio(0.9) }],
    minimumSampleSize: 1,
  });
  const group = status.groups[0]!;
  assert.equal(group.barMsMismatches, 1);
  assert.equal(group.dataEvidence, 'INSUFFICIENT_DATA_EVIDENCE');
  assert.notEqual(group.verdict, 'READY_FOR_REVIEW');
});

test('collapses duplicate records of one signal inside a group', () => {
  const status = classifyGranularityIsolatedSample({
    outcomes: [
      { signalId: 's1', granularity: '5m', ...ratio(0.9) },
      { signalId: 's1', granularity: '5m' },
      { signalId: 's1', granularity: '5m' },
    ],
    minimumSampleSize: 1,
  });
  const group = status.groups[0]!;
  assert.equal(group.outcomeRecords, 3);
  assert.equal(group.independentOutcomes, 1);
  assert.equal(group.duplicateOutcomeRecords, 2);
  assert.equal(status.totals.independentOutcomes, 1);
});

test('records conflicting evidence for the same signal without overwriting it', () => {
  const status = classifyGranularityIsolatedSample({
    outcomes: [
      { signalId: 's1', granularity: '5m', ...ratio(0.9, 100) },
      { signalId: 's1', granularity: '5m', ...ratio(0.2, 100) },
    ],
    minimumSampleSize: 1,
  });
  assert.equal(status.groups[0]!.conflictingEvidenceSignals, 1);
  assert.equal(status.groups[0]!.verdict, 'INSUFFICIENT_DATA_EVIDENCE');
});

test('reports UNVERIFIED when a group has no ratio evidence at all', () => {
  const status = classifyGranularityIsolatedSample({
    outcomes: [{ signalId: 's1', granularity: '1h' }],
    minimumSampleSize: 1,
  });
  assert.equal(status.groups[0]!.dataEvidence, 'UNVERIFIED');
  assert.equal(status.groups[0]!.verdict, 'UNVERIFIED');
});

test('keeps null-ratio reasons inside the group that produced them', () => {
  const status = classifyGranularityIsolatedSample({
    outcomes: [
      { signalId: 's1', granularity: '5m', ...ratio(null, 5_000, 'EVALUATION_WINDOW_TOO_WIDE') },
      { signalId: 's2', granularity: '1h', ...ratio(null, null, 'CALENDAR_WINDOW_TOO_WIDE') },
      { signalId: 's3', granularity: '1h', ...ratio(0.4, 24) },
    ],
    minimumSampleSize: 1,
  });
  const five = status.groups.find((group) => group.granularity === '5m')!;
  const hour = status.groups.find((group) => group.granularity === '1h')!;
  assert.deepEqual(five.ratio.nullReasons, { EVALUATION_WINDOW_TOO_WIDE: 1 });
  assert.deepEqual(hour.ratio.nullReasons, { CALENDAR_WINDOW_TOO_WIDE: 1 });
  assert.equal(five.ratio.denominatorSlotsTotal, 5_000);
  assert.equal(hour.ratio.denominatorSlotsTotal, null, 'unknown denominator is not summed as zero');
});

test('labels the status as descriptive only and never judges profitability', () => {
  const status = classifyGranularityIsolatedSample({
    outcomes: [{ signalId: 's1', granularity: '5m', ...ratio(0.01) }],
    minimumSampleSize: 1,
  });
  assert.equal(status.meaning, 'GRANULARITY_ISOLATED_DESCRIPTIVE_ONLY');
  assert.equal(status.groups[0]!.meaning, 'GRANULARITY_GROUP_DESCRIPTIVE_ONLY');
  assert.ok(status.notJudged.includes('PROFITABILITY'));
  assert.ok(status.notJudged.includes('TRADABILITY'));
  assert.equal(status.groups[0]!.verdict, 'READY_FOR_REVIEW', 'a tiny ratio is still not a failure verdict');
});

test('derives isolation from provenance rows (5m, 15m, 1h) without a mixed ratio', () => {
  const status = granularityIsolationFromProvenance([
    { signalId: 'a', granularity: '5m', tradableBarRatio: ratio(1, 288) },
    { signalId: 'b', granularity: '15m', tradableBarRatio: ratio(0.75, 96) },
    { signalId: 'c', granularity: '1h', tradableBarRatio: ratio(null, 2_001, 'EVALUATION_WINDOW_TOO_WIDE') },
    { signalId: 'a', granularity: '1h', tradableBarRatio: ratio(0.5, 24) },
  ], { minimumSampleSize: 2 });
  assert.equal(status.groups.length, 3);
  assert.equal(status.combinedRatio, null);
  assert.equal(status.totals.independentOutcomes, 3);
  assert.equal(status.crossGranularityDuplicateSignals, 1);
  assert.equal(status.identity.holds, true);
  const hour = status.groups.find((group) => group.granularity === '1h')!;
  assert.equal(hour.ratio.nullReasons.EVALUATION_WINDOW_TOO_WIDE, 1);
  assert.equal(hour.overlapSignals, 1);
});

test('counts a signal that is both unassigned and grouped only once', () => {
  const status = classifyGranularityIsolatedSample({
    outcomes: [
      { signalId: 's1', granularity: '5m', ...ratio(0.9) },
      { signalId: 's1', ...ratio(0.9) },
    ],
    minimumSampleSize: 1,
  });
  assert.equal(status.unassigned.overlapSignals, 1);
  assert.equal(status.totals.independentOutcomes, 1);
  assert.equal(status.identity.holds, true);
});
