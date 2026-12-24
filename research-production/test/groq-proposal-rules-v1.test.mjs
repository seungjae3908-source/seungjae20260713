import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  compileGroqConditionV1,
  compileGroqProposalV1,
  compileGroqProposalsV1,
  splitGroqConditionsV1,
} from '../src/groq-proposal-rules-v1.mjs';
import { computeIndicatorFeaturesV1, loadGroqAutoRulesV1, runIndicatorIdeaLabV1 } from '../src/indicator-idea-lab-v1.mjs';
import { runGroqIndicatorProposalsV1 } from '../src/groq-indicator-proposals-v1.mjs';

const SHA = 'c'.repeat(40);
const NOW = Date.parse('2026-12-24T10:00:00.000Z');

function syntheticRows(count = 400) {
  const rows = [];
  let price = 100;
  for (let i = 0; i < count; i += 1) {
    price = price * (1 + 0.001) + Math.sin(i / 7) * 0.2;
    rows.push({ time: 1_700_000_000_000 + i * 3_600_000, open: price * 0.999, high: price * 1.006, low: price * 0.994, close: price, volume: 1000 + (i % 13) * 50 });
  }
  return rows;
}

test('rule sentences are split into conditions and trailing order instructions are dropped', () => {
  const parts = splitGroqConditionsV1('if (BBWidth < 0.5% && close > upperBand && close[1] <= upperBand[1]) then BUY');
  assert.equal(parts.length, 3);
  assert.equal(parts[0], 'bbwidth < 0.5%');
  const single = splitGroqConditionsV1('If RSI(14) > 50 AND close > SMA50 then place a LONG order.');
  assert.deepEqual(single, ['rsi(14) > 50', 'close > sma50']);
});

test('conditions compile to real checks against our own feature arrays', () => {
  const features = computeIndicatorFeaturesV1(syntheticRows());
  const i = features.close.length - 1;

  const rsi = compileGroqConditionV1('RSI(14) > 50');
  assert.ok(rsi);
  assert.equal(rsi.fn(features, i), features.rsi14[i] > 50);
  assert.equal(compileGroqConditionV1('RSI(14) > 50').fn(features, i), compileGroqConditionV1('RSI(14) > 50').fn(features, i));

  const closeEma = compileGroqConditionV1('close > EMA20');
  assert.ok(closeEma);
  assert.equal(closeEma.fn(features, i), features.close[i] > features.ema20[i]);

  const cross = compileGroqConditionV1('EMA9 crosses above EMA21');
  assert.ok(cross);
  assert.equal(
    cross.fn({ ...features, ema9: [...features.ema9.slice(0, i), features.ema21[i] + 1], ema21: features.ema21, close: features.close }, i),
    features.ema9[i - 1] <= features.ema21[i - 1],
  );

  const consec = compileGroqConditionV1('BBWidth < 0.10 * SMA20 for 3 candles');
  assert.ok(consec);
  assert.equal(consec.consecutive, 3);
  const flat = {
    bbWidthPct: [0.05, 0.05, 0.2, 0.05, 0.05, 0.05],
  };
  assert.equal(consec.fn(flat, 5), true);
  assert.equal(consec.fn(flat, 3), false);

  const vol = compileGroqConditionV1('Volume > 1.5 * AvgVolume(20)');
  assert.ok(vol);
  assert.equal(vol.fn({ volumeRatio: [0.9, 1.6] }, 1), true);
  assert.equal(vol.fn({ volumeRatio: [0.9, 1.2] }, 1), false);

  const vwapPrev = compileGroqConditionV1('close[1] < VWAP[1]');
  assert.ok(vwapPrev);
  assert.equal(vwapPrev.fn({ close: [10, 12], vwap20: [11, 11] }, 1), true);
  assert.equal(vwapPrev.fn({ close: [12, 12], vwap20: [11, 11] }, 1), false);

  const don = compileGroqConditionV1('Close < DonchianLow20');
  assert.ok(don);
  assert.equal(don.fn({ close: [9], donchianLow: [10] }, 0), true);

  const macd = compileGroqConditionV1('MACDHist > 0.02 for 2 candles');
  assert.ok(macd);
  assert.equal(macd.fn({ macdHist: [0.03, 0.04] }, 1), true);
  assert.equal(macd.fn({ macdHist: [0.01, 0.04] }, 1), false);

  const obv = compileGroqConditionV1('OBV(5)Slope > 0');
  assert.ok(obv);
  assert.equal(obv.fn({ obvSlope5: [5] }, 0), true);

  const atr = compileGroqConditionV1('Close > PrevClose + 1.5 * ATR');
  assert.ok(atr);
  assert.equal(atr.fn({ close: [111, 113], atr: [1, 1] }, 1), true);
  assert.equal(atr.fn({ close: [110, 109], atr: [1, 1] }, 1), false);
});

test('unknown wording is skipped with an honest reason instead of inventing a rule', () => {
  assert.equal(compileGroqConditionV1('magic sentiment turns bullish'), null);
  const result = compileGroqProposalV1({ name: 'Magic', idea: 'x', side: 'LONG', entryRule: 'magic sentiment turns bullish' });
  assert.equal(result.ok, false);
  assert.match(result.reason, /^UNRECOGNIZED_CONDITION:/);
  const empty = compileGroqProposalV1({ name: '', entryRule: '' });
  assert.equal(empty.ok, false);
});

test('proposal compilation dedupes identical ideas and keeps direction', () => {
  const proposals = [
    { name: 'VWAP Breakout', idea: '', side: 'LONG', entryRule: 'Close > VWAP AND Volume > 1.5 * AvgVolume(20)' },
    { name: 'VWAP Breakout', idea: '', side: 'LONG', entryRule: 'Close > VWAP AND Volume > 1.5 * AvgVolume(20)' },
    { name: 'Donchian Short', idea: '', side: 'SHORT', entryRule: 'Close < DonchianLow20 AND Volume > 1.5 * AvgVolume(20)' },
    { name: 'Unknown', idea: '', side: 'LONG', entryRule: 'buy when moon is full' },
  ];
  const { rules, skipped, stats } = compileGroqProposalsV1(proposals);
  assert.equal(stats.proposals, 3);
  assert.equal(rules.length, 2);
  assert.equal(skipped.length, 1);
  assert.equal(rules[1].side, 'SHORT');
  assert.equal(rules[0].origin, 'GROQ_AUTO');
  assert.ok(rules.every((rule) => typeof rule.test === 'function' && rule.source.validated === false));
});

test('groq completed run archives proposals so the lab can auto-include them next cycle', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'groq-archive-'));
  try {
    const result = await runGroqIndicatorProposalsV1({
      stateRoot: dir, env: { GROQ_API_KEY: 'k' }, now: NOW, researchCodeSha: SHA,
      fetchImpl: async () => ({
        ok: true, status: 200,
        text: async () => JSON.stringify({
          model: 'openai/gpt-oss-20b',
          choices: [{ finish_reason: 'stop', message: { content: JSON.stringify([
            { name: 'VWAP Breakout', idea: 'x', entryRule: 'Close > VWAP AND Volume > 1.5 * AvgVolume(20)', side: 'LONG', whyItMightWork: 'y' },
          ]) } }],
        }),
      }),
    });
    assert.equal(result.status, 'COMPLETED');
    const archive = (await readFile(join(dir, 'groq-research', 'proposals.jsonl'), 'utf8')).trim().split('\n');
    assert.equal(archive.length, 1);
    assert.equal(JSON.parse(archive[0]).name, 'VWAP Breakout');

    const auto = await loadGroqAutoRulesV1({ groqDir: join(dir, 'groq-research') });
    assert.equal(auto.rules.length, 1);
    assert.equal(auto.stats.proposals, 1);
    assert.equal(auto.stats.compiled, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('indicator lab automatically evaluates groq rules next to the built-in catalog', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'indicator-auto-'));
  try {
    const rows = syntheticRows(400);
    await mkdir(join(dir, 'candles', 'crypto'), { recursive: true });
    for (let n = 0; n < 7; n += 1) {
      const shifted = rows.map((row) => ({
        ...row,
        open: row.open * (1 + n * 0.002), high: row.high * (1 + n * 0.002), low: row.low * (1 + n * 0.002), close: row.close * (1 + n * 0.002),
      }));
      await writeFile(join(dir, 'candles', 'crypto', `s${n}.json`), JSON.stringify({
        lane: 'FUTURES', timeframe: '60m', symbol: `S${n}`, rows: shifted,
      }));
    }
    await mkdir(join(dir, 'costs'), { recursive: true });
    const costTable = join(dir, 'costs', 'costs.json');
    await writeFile(costTable, JSON.stringify({
      modelVersion: 'test', updatedAt: '2026-12-24T00:00:00.000Z',
      markets: Object.fromEntries([
        'crypto-futures-1h', 'spot-upbit-4h', 'kr-stock-1d', 'kr-stock-1h', 'us-stock-1d', 'us-stock-1h',
      ].map((key) => [key, { roundTripBps: 12 }])),
    }));
    await mkdir(join(dir, 'groq-research'), { recursive: true });
    await writeFile(join(dir, 'groq-research', 'proposals.jsonl'), [
      JSON.stringify({ name: 'VWAP Breakout', side: 'LONG', entryRule: 'Close > VWAP AND Volume > 1.5 * AvgVolume(20)' }),
      JSON.stringify({ name: 'Moon Magic', side: 'LONG', entryRule: 'moon phase bullish' }),
    ].join('\n') + '\n');

    const payload = await runIndicatorIdeaLabV1({
      outPath: join(dir, 'indicator-lab', 'latest.json'),
      candleDir: join(dir, 'candles', 'crypto'),
      stocksDir: join(dir, 'candles', 'stocks'),
      costTablePath: costTable,
      now: NOW,
    });
    assert.equal(payload.groqAutoRules.automatic, true);
    assert.equal(payload.groqAutoRules.proposalsRead, 2);
    assert.equal(payload.groqAutoRules.compiled, 1);
    assert.equal(payload.groqAutoRules.skipped, 1);
    assert.match(payload.groqAutoRules.skippedDetails[0].reason, /^UNRECOGNIZED_CONDITION:/);
    assert.equal(payload.effort.baseRules, 26);
    assert.equal(payload.effort.rulesInCatalog, 27);
    assert.ok(payload.results.some((row) => row.origin === 'GROQ_AUTO' && row.ruleId.startsWith('groq_')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
