import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeResearchCenterOverview } from './research-center-readonly-contract.service';

function basePayload() {
  return {
    schemaVersion: 'research-dashboard-overview-v1', generatedAt: Date.now(),
    state: { present: false, latestCycleAt: null },
    safety: { readOnlyDashboard: true, liveTrading: false, privateApi: false, orderAuthority: false, authorityEvidenceComplete: true, forbiddenAuthorityObserved: false },
    research: { status: 'collecting', failedTasks: 0, blockedDataTasks: 0, cycles: [] },
    paper: { runtime: { present: false, status: 'not_started', safetyEvidenceComplete: false, lanes: [], privateRequestCount: null, financialMutationCount: null, orderCount: null, liveTrading: null, orderAuthority: null }, ledger: { present: false, cycleCount: null, positionCount: null, settlementCount: null } },
    shadow: { groups: [], records: { present: false, totalRecords: null, settledRecords: null, pendingRecords: null } },
    profitability: { proven: false, status: 'NOT_PROVEN', note: '근거 미수집' },
  };
}

const market = (overrides: Record<string, unknown> = {}) => ({
  id: 'crypto-futures-15m', label: '코인 선물 15m', market: 'crypto-futures', timeframe: '15m',
  status: 'shadow_candidate_v2', verdict: 'SHADOW_CANDIDATE_ISOLATED', dataStatus: 'OK',
  integrity: { status: 'OK', expectedSha256: 'a'.repeat(64), actualSha256: 'a'.repeat(64) },
  freshness: { status: 'FRESH', ageDays: 0.5, artifactAt: '2026-12-01T00:00:00.000Z', rule: 'STALE if age > 7 days' },
  oosComplete: true,
  activeModel: true, promoted: true, promotionBlocked: false, realtimeScannerApplied: true, paperTrading: true,
  shadowCandidate: true, shadowPromoted: true, overallImproved: true,
  model: { id: 'tiny-softmax', type: 'multinomial-logistic-regression', trained: true },
  datasets: ['btcusdt-futures-15m-52d'], split: { train: 1674, validation: 354, oos: 356, purged: 8 },
  baseline: { samples: 356, accuracy: 0.28, macroF1: 0.23, logLoss: 1.13, ece: 0.12, balancedAccuracy: null, brier: null },
  candidate: { samples: 356, accuracy: 0.29, macroF1: 0.25, logLoss: 1.12, ece: 0.11, balancedAccuracy: null, brier: null },
  comparison: { logLossDelta: -0.007, eceDelta: -0.013, accuracyDelta: 0.008, macroF1Delta: 0.02, logLossImproved: true, eceImproved: true, accuracyImproved: true, macroF1Improved: true },
  costs: { included: false, roundTripBps: null },
  leakage: { status: 'PASS', checks: { fundingUsesOnlyRecordsAtOrBeforeAnchor: true } },
  reasons: [], nextStep: 'shadow 후보 격리 유지', dataPeriod: { suiteEndTime: 1 },
  provenance: 'ACTUAL_RESEARCH_ARTIFACT',
  evidence: { path: 'docs/candidate-models-v2/crypto-futures-15m-funding-v2.json', sha256: 'a'.repeat(64) },
  ...overrides,
});

test('sanitized research markets can never expose activation or promotion', () => {
  const payload = { ...basePayload(), researchMarkets: {
    schema: 'research-markets-v1', generatedAt: 1, present: true, markets: [market()],
    experiments: [{ ts: '2026-11-30T05:52:26.747Z', target: 'crypto-futures-1h', state: 'ABORT', hypothesis: 'h', reasons: ['logLoss_and_ece_not_improved'] }],
    experimentCount: 1, duplicateExperimentKeys: 0, missingKeyExperiments: 0,
    latestRule: 'max(verifiedAt, suiteEndTime, generatedAt); 7일 초과 시 STALE', shaRule: 'manifest SHA256 비교',
    integrity: { expectedMarkets: ['crypto-futures-15m'], observedMarkets: ['crypto-futures-15m'], missingMarkets: [], statusArtifactMarkets: [], statusArtifactMissingCandidateMarkets: ['crypto-futures-15m'], artifacts: [{ key: 'status', path: 'docs/x.json', present: true, sha256: 'b'.repeat(64) }], generatedAt: null, knownGaps: null },
    safety: { executionAuthority: 'NONE', autoActivation: false, promotionByUi: false, readOnly: true },
  } };
  const sanitized = sanitizeResearchCenterOverview(payload) as any;
  assert.ok(sanitized);
  const [entry] = sanitized.researchMarkets.markets;
  assert.equal(entry.activeModel, false);
  assert.equal(entry.promoted, false);
  assert.equal(entry.promotionBlocked, true);
  assert.equal(entry.realtimeScannerApplied, false);
  assert.equal(entry.paperTrading, false);
  assert.equal(sanitized.researchMarkets.safety.executionAuthority, 'NONE');
  assert.equal(sanitized.researchMarkets.safety.autoActivation, false);
});

test('sanitized research markets redact absolute evidence paths and reject invalid verdicts', () => {
  const withAbsolutePath = { ...basePayload(), researchMarkets: {
    schema: 'research-markets-v1', generatedAt: 1, present: true,
    markets: [market({ evidence: { path: '/root/secret/result.json', sha256: 'a'.repeat(64) } })],
    experiments: [], experimentCount: 0, duplicateExperimentKeys: 0,
    integrity: { expectedMarkets: [], observedMarkets: [], missingMarkets: [], statusArtifactMarkets: [], statusArtifactMissingCandidateMarkets: [], artifacts: [], generatedAt: null, knownGaps: null },
    safety: { executionAuthority: 'NONE', autoActivation: false, promotionByUi: false, readOnly: true },
  } };
  const sanitized = sanitizeResearchCenterOverview(withAbsolutePath) as any;
  assert.ok(sanitized.researchMarkets);
  assert.equal(sanitized.researchMarkets.markets[0].evidence.path, null, 'absolute path must be redacted');
  const invalidVerdict = { ...withAbsolutePath, researchMarkets: { ...withAbsolutePath.researchMarkets, markets: [market({ verdict: 'ACTIVE_AND_PROMOTED', evidence: { path: 'docs/x.json', sha256: 'a'.repeat(64) } })] } };
  assert.equal((sanitizeResearchCenterOverview(invalidVerdict) as any).researchMarkets, undefined);
});

test('research markets contract never leaks paths, secrets, account or key material', () => {
  const payload = { ...basePayload(), researchMarkets: {
    schema: 'research-markets-v1', generatedAt: 1, present: true,
    markets: [market({ reasons: ['/root/seungjae20260713/secret.json', 'sk_live_abcdef123456', 'apiKey=abcd'] })],
    experiments: [{ ts: '2026-11-30T00:00:00.000Z', target: 'crypto-futures-1h', state: 'ABORT', hypothesis: 'ghp_abcdefghijklmnop', reasons: ['/home/user/.env'] }],
    experimentCount: 1, duplicateExperimentKeys: 0, missingKeyExperiments: 0, latestRule: null, shaRule: null,
    integrity: { expectedMarkets: [], observedMarkets: [], missingMarkets: [], statusArtifactMarkets: [], statusArtifactMissingCandidateMarkets: [], artifacts: [], generatedAt: null, knownGaps: null },
    safety: { executionAuthority: 'NONE', autoActivation: false, promotionByUi: false, readOnly: true },
  } };
  const sanitized = sanitizeResearchCenterOverview(payload) as any;
  const text = JSON.stringify(sanitized);
  for (const forbidden of ['/root/', '/home/', 'sk_live_', 'ghp_', 'apiKey']) {
    assert.equal(text.includes(forbidden), false, `leaked ${forbidden}`);
  }
  assert.deepEqual(sanitized.researchMarkets.markets[0].reasons, []);
  assert.equal(sanitized.researchMarkets.experiments[0].hypothesis, null);
  assert.deepEqual(sanitized.researchMarkets.experiments[0].reasons, []);
});
