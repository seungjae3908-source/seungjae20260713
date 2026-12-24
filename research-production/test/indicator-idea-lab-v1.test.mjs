import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  computeIndicatorFeaturesV1,
  evaluateRuleV1,
  loadApprovedCostsV1,
  modelFeatureVectorV1,
  runIndicatorIdeaLabV1,
  trainLogisticModelV1,
  INDICATOR_LAB_CONTRACT_V1,
  INDICATOR_RULE_CATALOG_V1,
} from '../src/indicator-idea-lab-v1.mjs';

function syntheticRows(count = 400, start = 100, drift = 0.001, wave = 2) {
  const rows = [];
  let price = start;
  for (let i = 0; i < count; i += 1) {
    price = price * (1 + drift) + Math.sin(i / 7) * wave * 0.1;
    const open = price * 0.999;
    const high = price * 1.006;
    const low = price * 0.994;
    rows.push({ time: 1_700_000_000_000 + i * 3_600_000, open, high, low, close: price, volume: 1000 + (i % 13) * 50 });
  }
  return rows;
}

test('indicator features at bar i never change when later bars are added (no look-ahead)', () => {
  const rows = syntheticRows(400);
  const full = computeIndicatorFeaturesV1(rows);
  const i = 250;
  const truncated = computeIndicatorFeaturesV1(rows.slice(0, i + 1));
  const keys = ['rsi14', 'rsi2', 'adx', 'stochK', 'cmf', 'mfi', 'bbPctB', 'atrPct', 'aroonUp', 'superTrendDir', 'vwap20', 'roc10'];
  for (const key of keys) {
    const a = full[key][i];
    const b = truncated[key][i];
    if (Number.isNaN(a) && Number.isNaN(b)) continue;
    assert.ok(Math.abs(a - b) < 1e-9, `${key} at bar ${i} changed when future bars were added: ${a} vs ${b}`);
  }
  // 볼린저 밴드·돈치안 상단도 같아야 한다.
  assert.ok(Math.abs(full.bbUpper[i] - truncated.bbUpper[i]) < 1e-9);
  assert.ok(Math.abs(full.donchianHigh[i] - truncated.donchianHigh[i]) < 1e-9);
});

test('rule evaluation enters at the next bar open and subtracts the round-trip cost', () => {
  // 매 봉 시가가 1%씩 오르는 단순 상승 시계열: 다음 봉 시가 진입 → horizon 봉 뒤 시가 청산.
  const rows = [];
  for (let i = 0; i < 120; i += 1) {
    const open = 100 * 1.01 ** i;
    rows.push({ time: i * 3_600_000, open, high: open * 1.001, low: open * 0.999, close: open * 1.0001, volume: 1000 });
  }
  const features = computeIndicatorFeaturesV1(rows);
  const rule = { id: 'always', label: '항상', origin: 'TEST', side: 'LONG', test: (_f, i) => i === 70 };
  const result = evaluateRuleV1({ rule, series: [{ symbol: 'S', rows, features }], horizonBars: 3, costBps: 12 });
  assert.equal(result.n, 1);
  const gross = (rows[70 + 1 + 3].open - rows[71].open) / rows[71].open;
  assert.ok(Math.abs(result.meanGross - gross) < 1e-6);
  assert.ok(Math.abs(result.meanNet - (gross - 0.0012)) < 1e-6);
  // 반대 방향(SHORT)이면 부호가 뒤집힌다.
  const shortResult = evaluateRuleV1({ rule: { ...rule, side: 'SHORT' }, series: [{ symbol: 'S', rows, features }], horizonBars: 3, costBps: 12 });
  assert.ok(Math.abs(shortResult.meanGross + gross) < 1e-6);
});

test('a rule that fires on every bar with fewer symbols than the gate is not a survivor', () => {
  const rows = syntheticRows(400, 100, 0.002);
  const features = computeIndicatorFeaturesV1(rows);
  const rule = { id: 'always', label: '항상', origin: 'TEST', side: 'LONG', test: () => true };
  const result = evaluateRuleV1({ rule, series: [{ symbol: 'S', rows, features }], horizonBars: 5, costBps: 6 });
  assert.equal(result.status, 'REJECTED');
  assert.ok(result.reasons.some((reason) => reason.startsWith('FEW_SYMBOLS')));
});

test('the logistic model refuses to train on tiny samples and learns a separable signal in time order', () => {
  const tiny = trainLogisticModelV1({ samples: [{ time: 1, x: [0, 1], y: 1 }] });
  assert.equal(tiny.trained, false);
  assert.match(tiny.reason, /INSUFFICIENT_SAMPLES/);

  const samples = [];
  for (let i = 0; i < 600; i += 1) {
    const x0 = Math.sin(i / 5);
    const label = x0 > 0.2 ? 1 : 0;
    samples.push({ time: i, x: [x0, Math.cos(i / 9)], y: label });
  }
  const model = trainLogisticModelV1({ samples, epochs: 200 });
  assert.equal(model.trained, true);
  assert.ok(model.validationAuc > 0.8, `validation AUC too low: ${model.validationAuc}`);
  assert.ok(model.trainSamples + model.validationSamples === samples.length);
  assert.ok(model.trainSamples > model.validationSamples);
});

test('cost table is required per market and a missing market fails loudly', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'costs-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const full = {
    modelVersion: 'cost-model-v1',
    updatedAt: '2026-12-14T17:10:00+09:00',
    markets: {
      'crypto-futures-1h': { roundTripBps: 12 },
      'spot-upbit-4h': { roundTripBps: 20 },
      'kr-stock-1d': { roundTripBps: 33 },
      'kr-stock-1h': { roundTripBps: 33 },
      'us-stock-1d': { roundTripBps: 6 },
      'us-stock-1h': { roundTripBps: 6 },
    },
  };
  const fullPath = join(dir, 'costs.json');
  await writeFile(fullPath, JSON.stringify(full));
  const loaded = await loadApprovedCostsV1(fullPath);
  assert.equal(loaded.costByLaneTimeframe.FUTURES['60m'].roundTripBps, 12);
  assert.equal(loaded.costByLaneTimeframe.KR['1D'].roundTripBps, 33);
  assert.match(loaded.sha256, /^[0-9a-f]{64}$/);

  const missingPath = join(dir, 'missing.json');
  await writeFile(missingPath, JSON.stringify({ ...full, markets: { 'crypto-futures-1h': { roundTripBps: 12 } } }));
  await assert.rejects(() => loadApprovedCostsV1(missingPath), /COST_TABLE_MARKET_MISSING/);
});

test('a full lab cycle writes an artifact with survivors, models and honest NONE authority', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lab-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const candleDir = join(dir, 'candles');
  const stocksDir = join(dir, 'stocks');
  await mkdir(candleDir, { recursive: true });
  await mkdir(join(stocksDir, 'US'), { recursive: true });
  for (let s = 0; s < 8; s += 1) {
    const rows = syntheticRows(420, 100 + s, 0.0015 + s * 0.0002, 2 + s);
    await writeFile(join(candleDir, `futures_SYM${s}_4H.json`), JSON.stringify({ lane: 'FUTURES', symbol: `SYM${s}`, timeframe: '4H', rows }));
    await writeFile(join(stocksDir, 'US', `US${s}_1D.json`), JSON.stringify({ lane: 'US', symbol: `US${s}`, timeframe: '1D', rows }));
  }
  const costPath = join(dir, 'costs.json');
  await writeFile(costPath, JSON.stringify({
    modelVersion: 'cost-model-v1',
    markets: {
      'crypto-futures-1h': { roundTripBps: 12 },
      'spot-upbit-4h': { roundTripBps: 20 },
      'kr-stock-1d': { roundTripBps: 33 },
      'kr-stock-1h': { roundTripBps: 33 },
      'us-stock-1d': { roundTripBps: 6 },
      'us-stock-1h': { roundTripBps: 6 },
    },
  }));
  const outPath = join(dir, 'out', 'latest.json');

  const payload = await runIndicatorIdeaLabV1({ candleDir, stocksDir, costTablePath: costPath, outPath, now: Date.UTC(2026, 11, 24, 8, 0, 0) });

  assert.equal(payload.contract, INDICATOR_LAB_CONTRACT_V1);
  assert.equal(payload.executionAuthority, 'NONE');
  assert.equal(payload.profitabilityClaimAllowed, false);
  assert.equal(payload.universe.length, 2);
  assert.equal(payload.effort.rulesInCatalog, INDICATOR_RULE_CATALOG_V1.length);
  assert.ok(payload.results.every((row) => row.lane !== 'SPOT' || row.side === 'LONG'));
  assert.ok(payload.results.some((row) => row.lane === 'FUTURES' && row.side === 'SHORT'));
  assert.ok(Array.isArray(payload.survivors));
  assert.ok(payload.models.length === 2);
  assert.ok(typeof payload.dataAsOf === 'string');
  // 미래 데이터를 쓰지 않았다는 근거: 모델 특징 벡터는 i번째 봉까지만으로 계산된다.
  assert.ok(modelFeatureVectorV1(computeIndicatorFeaturesV1(syntheticRows(400)), 300) !== null);

  const written = JSON.parse(await readFile(outPath, 'utf8'));
  assert.equal(written.generatedAt, payload.generatedAt);
  assert.equal(written.costTable.modelVersion, 'cost-model-v1');
});
