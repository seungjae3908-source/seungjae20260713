import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readResearchMarkets } from '../server.mjs';

const CANDIDATE = {
  schemaVersion: 1, status: 'shadow_candidate_v2', group: 'crypto-futures-15m',
  sourceDatasets: ['btcusdt-futures-15m-52d'],
  temporalSafety: { fundingUsesOnlyRecordsAtOrBeforeAnchor: true, openInterestBackfillUsed: false, currentValuesAppliedToPast: false },
  model: { id: 'tiny-softmax-fixture', trained: true, modelType: 'mlr' },
  v1Test: { sampleCount: 100, accuracy: 0.3, macroF1: 0.2, logLoss: 1.1, expectedCalibrationError: 0.1 },
  v2Test: { sampleCount: 100, accuracy: 0.31, macroF1: 0.21, logLoss: 1.09, expectedCalibrationError: 0.09 },
  comparison: { logLossImprovement: 0.01, macroF1Delta: 0.01, accuracyDelta: 0.01 },
  promotion: { promoted: true, status: 'shadow_candidate_v2', reasons: [] },
};

async function fixtureLab({ suiteEndTime = Date.now(), corruptManifest = false, oos = 100, history = [] } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'research-markets-'));
  const docs = join(root, 'docs');
  await mkdir(join(docs, 'candidate-models-v2'), { recursive: true });
  await mkdir(join(docs, 'research-loop'), { recursive: true });
  const candidatePath = join(docs, 'candidate-models-v2', 'crypto-futures-15m-funding-v2.json');
  await writeFile(candidatePath, JSON.stringify(CANDIDATE));
  await writeFile(join(docs, 'derivatives-suite-result.json'), JSON.stringify({
    schemaVersion: 1, suiteEndTime,
    datasets: [{ id: 'btcusdt-futures-15m-52d', split: { train: 200, validation: 50, test: oos } }],
  }));
  await writeFile(join(docs, 'research-loop', 'history.jsonl'), history.map((row) => JSON.stringify(row)).join('\n'));
  const actual = createHash('sha256').update(await readFile(candidatePath)).digest('hex');
  await writeFile(join(docs, 'research-loop', 'research-center-artifacts.sha256.json'), JSON.stringify({
    schema: 'research-center-artifacts-sha256-v1',
    artifacts: { 'docs/candidate-models-v2/crypto-futures-15m-funding-v2.json': corruptManifest ? 'f'.repeat(64) : actual },
  }));
  return { root, actual };
}

test('fixture: MISSING markets stay visible instead of being omitted', async () => {
  const data = await readResearchMarkets({ labRoot: '/tmp/does-not-exist-research-lab' });
  assert.equal(data.markets.length, 5);
  assert.ok(data.markets.every((market) => market.dataStatus === 'MISSING'));
  assert.ok(data.markets.every((market) => market.verdict === 'MISSING'));
});

test('fixture: WRONG_SHA is surfaced when the manifest digest differs', async () => {
  const { root } = await fixtureLab({ corruptManifest: true });
  const data = await readResearchMarkets({ labRoot: root });
  const fifteen = data.markets.find((market) => market.id === 'crypto-futures-15m');
  assert.equal(fifteen.integrity.status, 'WRONG_SHA');
  assert.equal(fifteen.dataStatus, 'WRONG_SHA');
  await rm(root, { recursive: true, force: true });
});

test('fixture: STALE is derived from the explicit 7-day rule', async () => {
  const { root } = await fixtureLab({ suiteEndTime: Date.now() - 30 * 86_400_000 });
  const data = await readResearchMarkets({ labRoot: root });
  const fifteen = data.markets.find((market) => market.id === 'crypto-futures-15m');
  assert.equal(fifteen.integrity.status, 'OK');
  assert.equal(fifteen.freshness.status, 'STALE');
  assert.ok(fifteen.freshness.ageDays >= 30);
  assert.equal(fifteen.dataStatus, 'STALE');
  await rm(root, { recursive: true, force: true });
});

test('fixture: zero OOS samples are marked incomplete, never PASS', async () => {
  const { root } = await fixtureLab({ oos: 0 });
  const data = await readResearchMarkets({ labRoot: root });
  const fifteen = data.markets.find((market) => market.id === 'crypto-futures-15m');
  assert.equal(fifteen.oosComplete, false);
  await rm(root, { recursive: true, force: true });
});

test('fixture: duplicate experiment cycles are shown once', async () => {
  const row = { ts: '2026-11-30T00:00:00.000Z', target: 'crypto-futures-1h', state: 'ABORT', experimentKey: 'dup-key', hypothesis: 'h' };
  const { root } = await fixtureLab({ history: [row, row, { ...row, ts: '2026-11-29T00:00:00.000Z' }] });
  const data = await readResearchMarkets({ labRoot: root });
  assert.equal(data.experiments.filter((item) => item.experimentKey === 'dup-key').length, 1);
  assert.equal(data.duplicateExperimentKeys, 2);
  await rm(root, { recursive: true, force: true });
});

const REAL_ARTIFACTS_PRESENT = existsSync('/root/seungjae20260713/market-prediction-lab/docs/candidate-models-v2/crypto-futures-15m-funding-v2.json');

test('real artifacts: four markets keep separated timeframes and baseline/candidate pairs', { skip: !REAL_ARTIFACTS_PRESENT && '서버 원본 산출물이 없는 체크아웃에서는 skip' }, async () => {
  const data = await readResearchMarkets();
  const byId = Object.fromEntries(data.markets.map((market) => [market.id, market]));
  assert.equal(new Set(data.markets.map((market) => `${market.market}|${market.timeframe}`)).size, 5);
  assert.ok(byId['crypto-futures-15m'].baseline && byId['crypto-futures-15m'].candidate);
  assert.ok(byId['crypto-futures-1h'].baseline && byId['crypto-futures-1h'].candidate);
  assert.equal(byId['crypto-futures-15m'].verdict, 'SHADOW_CANDIDATE_ISOLATED');
  assert.equal(byId['crypto-futures-1h'].verdict, 'RESEARCH_HOLD');
  assert.equal(byId['crypto-futures-1h'].comparison.logLossImproved, true);
  assert.equal(byId['crypto-futures-1h'].comparison.eceImproved, false);
  for (const id of ['spot-upbit-4h', 'kr-stock-1d', 'us-stock-1d']) assert.equal(byId[id].verdict, 'RESEARCH_HOLD');
  assert.equal(data.latestRule.includes('7일'), true);
  assert.deepEqual(data.integrity.missingMarkets, []);
});
