import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { readResearchMarkets } from '../server.mjs';

const REAL_ARTIFACTS_PRESENT = existsSync('/root/seungjae20260713/market-prediction-lab/docs/candidate-models-v2/crypto-futures-15m-funding-v2.json');

test('readResearchMarkets exposes five markets from canonical artifacts without activation', { skip: !REAL_ARTIFACTS_PRESENT && '서버 원본 산출물이 없는 체크아웃에서는 skip(fixture 테스트로 대체)' }, async () => {
  const data = await readResearchMarkets();
  assert.equal(data.schema, 'research-markets-v1');
  assert.equal(data.present, true);
  assert.equal(data.safety.executionAuthority, 'NONE');
  assert.equal(data.safety.autoActivation, false);
  assert.deepEqual(data.markets.map((market) => market.id).sort(), [
    'crypto-futures-15m', 'crypto-futures-1h', 'kr-stock-1d', 'spot-upbit-4h', 'us-stock-1d',
  ]);
  for (const market of data.markets) {
    assert.equal(market.activeModel, false, `${market.id} must not be an active model`);
    assert.equal(market.promoted, false, `${market.id} must not be displayed as promoted`);
    assert.equal(market.promotionBlocked, true);
    assert.equal(market.realtimeScannerApplied, false);
    assert.match(market.evidence.sha256 ?? '', /^[0-9a-f]{64}$/);
    assert.ok(!String(market.evidence.path ?? '').startsWith('/'), 'evidence path must stay relative');
  }
  const fifteen = data.markets.find((market) => market.id === 'crypto-futures-15m');
  assert.equal(fifteen.verdict, 'SHADOW_CANDIDATE_ISOLATED');
  assert.equal(fifteen.shadowCandidate, true);
  const oneHour = data.markets.find((market) => market.id === 'crypto-futures-1h');
  assert.equal(oneHour.verdict, 'RESEARCH_HOLD');
  assert.ok(oneHour.comparison);
  assert.equal(oneHour.comparison.logLossImproved, true);
  assert.equal(oneHour.comparison.eceImproved, false);
  assert.equal(oneHour.comparison.macroF1Improved, false);
});

test('readResearchMarkets reports the status artifact omission instead of inventing data', { skip: !REAL_ARTIFACTS_PRESENT && '서버 원본 산출물이 없는 체크아웃에서는 skip' }, async () => {
  const data = await readResearchMarkets();
  assert.ok(data.integrity.statusArtifactMissingCandidateMarkets.includes('crypto-futures-15m'));
  assert.deepEqual(data.integrity.missingMarkets, []);
  assert.ok(data.experiments.length > 0);
  assert.equal(data.duplicateExperimentKeys, 0);
});
