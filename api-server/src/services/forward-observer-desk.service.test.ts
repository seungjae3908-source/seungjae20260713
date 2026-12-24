import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildForwardObserverDesk,
  readForwardObserverDesk,
  FORWARD_OBSERVER_DESK_SCHEMA_VERSION,
} from './forward-observer-desk.service';

const identity = (overrides: Record<string, unknown> = {}) => ({
  strategyId: 'CRYPTO_FUTURES_SWING_V1_LONG',
  strategyVersion: 'signal-profile-v1',
  parameterHash: '4a4e65a8f500a6be99089a7967bf0cd09a7d9e9cdb679d74b29687d4a6166a44',
  market: 'CRYPTO_FUTURES',
  timeframe: '60m',
  horizon: 3,
  direction: 'LONG',
  ...overrides,
});
const row = (overrides: Record<string, unknown> = {}) => ({
  status: 'PENDING',
  outcome: null,
  identity: identity(),
  snapshot: { timestamp: '2026-12-24T06:00:00.000Z' },
  ...overrides,
});
const summary = {
  generatedAt: '2026-12-24T07:03:11.985Z',
  counts: { total: 3, pending: 2, settled: 1 },
  lanes: [{
    laneId: 'KR_SWING_60M', market: 'KR_STOCK', scannerOutcome: 'CANDIDATES_AVAILABLE',
    scannedCards: 6, readyObservations: 0, noTrade: 0, blocked: 1,
    blockers: { SCANNER_TIMEOUT: 1, ZERO_ONLY: 0 }, symbolFailures: 2, failedSymbols: ['004020', '001450'],
  }],
};
const admissionPolicy = {
  generatedAt: '2026-12-24T07:03:11.985Z',
  minimumSampleSize: 30,
  recentWindow: 10,
  costModel: {
    tableSha256: '65524bd1487a87bb28218686c613d7587cb1516f5fb3f3b34487523cd27d6170',
    tableApproved: true, approvedAt: '2026-12-14T08:03:28.849Z', approvedBy: '대표', intent: 'OBSERVATION ONLY',
  },
  entries: [{
    identityKey: 'CRYPTO_FUTURES_SWING_V1_LONG|signal-profile-v1|4a4e65a8f500a6be99089a7967bf0cd09a7d9e9cdb679d74b29687d4a6166a44|CRYPTO_FUTURES|60m|3|LONG',
    strategyId: 'CRYPTO_FUTURES_SWING_V1_LONG', strategyVersion: 'signal-profile-v1',
    parameterHash: '4a4e65a8f500a6be99089a7967bf0cd09a7d9e9cdb679d74b29687d4a6166a44',
    market: 'CRYPTO_FUTURES', timeframe: '60m', horizon: 3, direction: 'LONG',
    status: 'INSUFFICIENT_SAMPLE', reasons: ['MINIMUM_SAMPLE_SIZE_NOT_REACHED'],
    sampleSize: 2, recentSampleSize: 2, counts: { tp: 1, sl: 1, expire: 0, unclassified: 0 },
    costBps: 12, expectedNetReturn: 0.0012, recentNetReturn: -0.0004,
  }],
};

test('desk groups records by strategy parameters, keeps null vs zero, and reports the last cycle honestly', () => {
  const desk = buildForwardObserverDesk({
    summary,
    admissionPolicy,
    observations: [
      row({ status: 'SETTLED', outcome: { outcome: 'WIN', target1Hit: true, stopLossHit: false } }),
      row(), row({ identity: identity({ market: 'KR_STOCK', strategyId: 'KR_STOCK_SWING_V1_BUY', direction: 'BUY', timeframe: '60m' }) }),
    ],
    now: Date.parse('2026-12-24T07:10:00.000Z'),
  });
  assert.equal(desk.schemaVersion, FORWARD_OBSERVER_DESK_SCHEMA_VERSION);
  assert.equal(desk.stale, false);
  assert.equal(desk.totals.observed, 3);
  assert.equal(desk.totals.pending, 2);
  assert.equal(desk.totals.settled, 1);
  assert.equal(desk.pools.length, 2, 'same strategy parameters pool together across symbols');
  const futures = desk.pools.find((pool) => pool.market === 'CRYPTO_FUTURES')!;
  assert.equal(futures.observed, 2);
  assert.equal(futures.settled, 1);
  assert.equal(futures.status, 'INSUFFICIENT_SAMPLE');
  assert.deepEqual(futures.reasons, ['MINIMUM_SAMPLE_SIZE_NOT_REACHED']);
  assert.equal(futures.expectedNetReturn, 0.0012);
  assert.equal(futures.recentNetReturn, -0.0004);
  assert.equal(futures.costBps, 12);
  assert.equal(futures.parameterHashShort, '4a4e65a8f5');
  assert.equal(futures.minimumSampleSize, 30);
  // A pool with no settled record yet is not claimed as evaluated.
  const kr = desk.pools.find((pool) => pool.market === 'KR_STOCK')!;
  assert.equal(kr.settled, 0);
  assert.equal(kr.status, 'INSUFFICIENT_SAMPLE');
  assert.deepEqual(kr.reasons, ['NO_SETTLED_OBSERVATION']);
  assert.equal(kr.expectedNetReturn, null);
  assert.equal(kr.recentNetReturn, null);
  assert.equal(kr.costBps, null);
  // Lane results keep the failed symbol names and drop zero blockers.
  assert.deepEqual(desk.lastCycle.lanes[0]!.failedSymbols, ['004020', '001450']);
  assert.deepEqual(desk.lastCycle.lanes[0]!.blockers, { SCANNER_TIMEOUT: 1 });
  assert.equal(desk.lastCycle.lanes[0]!.recorded, 0);
  // Cost table approval is stated as approved with the sha prefix, not a number.
  assert.equal(desk.costTable.approved, true);
  assert.equal(desk.costTable.sha256Short, '65524bd1487a');
  assert.equal(desk.executionAuthority, 'NONE');
  assert.equal(desk.profitabilityClaimAllowed, false);
});

test('an old or undated artifact is marked stale instead of looking fresh', () => {
  const stale = buildForwardObserverDesk({
    summary: { ...summary, generatedAt: '2026-12-23T00:00:00.000Z' },
    admissionPolicy,
    observations: [row()],
    now: Date.parse('2026-12-24T07:10:00.000Z'),
  });
  assert.equal(stale.stale, true);
  assert.equal(stale.staleReason, 'ARTIFACT_OLDER_THAN_ONE_HOUR');
  const undated = buildForwardObserverDesk({ summary: {}, admissionPolicy: null, observations: [], now: Date.now() });
  assert.equal(undated.stale, true);
  assert.equal(undated.staleReason, 'GENERATED_AT_MISSING');
  assert.equal(undated.pools.length, 0);
  assert.equal(undated.costTable.approved, false);
  assert.equal(undated.costTable.sha256Short, null);
  assert.equal(undated.admission.minimumSampleSize, null);
});

test('reading the desk fails closed when the observer artifacts are missing and reads them when present', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'desk-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  assert.equal(await readForwardObserverDesk({ stateDir: join(dir, 'missing') }), null);
  await writeFile(join(dir, 'summary.json'), JSON.stringify(summary));
  await writeFile(join(dir, 'admission-policy.json'), JSON.stringify(admissionPolicy));
  await writeFile(join(dir, 'state.json'), JSON.stringify({ observations: [row(), row()] }));
  const desk = await readForwardObserverDesk({ stateDir: dir, now: Date.parse('2026-12-24T07:10:00.000Z') });
  assert.ok(desk);
  assert.equal(desk!.totals.observed, 2);
  assert.equal(desk!.pools.length, 1);
  assert.equal(desk!.pools[0]!.pending, 2);
});
