import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  deriveWebGridSignalSearchCalibration,
  readWebGridSignalSearchCalibration,
  readWebGridSignalSearchPolicyChanges,
  syncWebGridSignalSearchPolicyLedger,
} from './futures-web-grid-signal-search-learning.service';
import type { WebGridLearningRecord } from './futures-web-grid-learning.service';

function mkRec(
  i: number,
  mode: 'live' | 'paper',
  pnl: number,
  confidence: number,
  source = 'pipeline:ai13',
): WebGridLearningRecord {
  return {
    id: `${mode}-${i}`, mode, symbol: 'BTCUSDT', side: 'long', gridType: 'up', status: 'closed',
    openedAt: '2026-12-19T00:00:00.000Z', closedAt: '2026-12-19T01:00:00.000Z', holdMinutes: 60,
    leverage: 5, slotCount: 1, marginUsdt: 100, averageEntryPrice: 100, exitPrice: pnl > 0 ? 101 : 99,
    exitReason: 'ai_close', pnlUsdt: pnl, pnlPctMargin: pnl,
    signal: {
      id: `s-${i}`, source, decision: 'BUY', confidence, gridType: 'up', side: 'long',
      rationale: null, entryPrice: null, stopLoss: null, takeProfit: null,
    },
    market: null, exitAi: null, updatedAt: '2026-12-19T01:00:00.000Z',
  };
}

test('신호검색기 학습: live 8건 이상에서 승률 25% 미만·손실 구간은 랭킹 점수 -10, 우수 구간은 +5', () => {
  const records = [
    ...Array.from({ length: 8 }, (_, i) => mkRec(i, 'live', -1, 72)),
    ...Array.from({ length: 8 }, (_, i) => mkRec(100 + i, 'live', 2, 90)),
  ];
  const calibration = deriveWebGridSignalSearchCalibration(records);
  assert.equal(calibration.liveSamples, 16);
  const low = calibration.buckets.find((bucket) => bucket.bucket === '70-74');
  assert.ok(low);
  assert.equal(low!.action, 'PENALIZE');
  assert.equal(low!.scoreDelta, -10);
  assert.equal(low!.live.winRatePct, 0);
  const high = calibration.buckets.find((bucket) => bucket.bucket === '85-100');
  assert.equal(high!.action, 'BOOST');
  assert.equal(high!.scoreDelta, 5);
  assert.equal(calibration.ranking.scoreAdjustments['70-74'], -10);
  assert.equal(calibration.ranking.scoreAdjustments['85-100'], 5);
  assert.ok(calibration.note.includes('70-74'));
});

test('신호검색기 학습: 표본 부족 구간은 보정 없음, paper 표본은 live 기준을 바꾸지 않는다', () => {
  const records = [
    ...Array.from({ length: 2 }, (_, i) => mkRec(i, 'live', -1, 72)),
    ...Array.from({ length: 25 }, (_, i) => mkRec(100 + i, 'paper', -1, 72)),
  ];
  const calibration = deriveWebGridSignalSearchCalibration(records);
  assert.equal(calibration.liveSamples, 2);
  assert.equal(calibration.paperSamples, 25);
  const low = calibration.buckets.find((bucket) => bucket.bucket === '70-74');
  assert.equal(low!.action, 'NEUTRAL');
  assert.equal(low!.scoreDelta, 0);
  assert.equal(low!.live.count, 2);
  assert.equal(low!.paper.count, 25);
  assert.ok(low!.reason?.includes('표본 부족'));
  assert.equal(Object.keys(calibration.ranking.scoreAdjustments).length, 0);
});

test('신호검색기 학습: paper shadow 는 20건 미만 INSUFFICIENT, 도달 시 판정을 남긴다', () => {
  const base = Array.from({ length: 8 }, (_, i) => mkRec(i, 'live', -1, 72));
  const insufficient = deriveWebGridSignalSearchCalibration([...base, ...Array.from({ length: 4 }, (_, i) => mkRec(100 + i, 'paper', -1, 72))]);
  const lowInsufficient = insufficient.buckets.find((bucket) => bucket.bucket === '70-74');
  assert.equal(lowInsufficient!.paperShadow.verdict, 'INSUFFICIENT');
  assert.equal(lowInsufficient!.paperShadow.ready, false);

  const supports = deriveWebGridSignalSearchCalibration([...base, ...Array.from({ length: 20 }, (_, i) => mkRec(100 + i, 'paper', -1, 72))]);
  assert.equal(supports.buckets.find((bucket) => bucket.bucket === '70-74')!.paperShadow.verdict, 'SUPPORTS');

  const contradicts = deriveWebGridSignalSearchCalibration([...base, ...Array.from({ length: 20 }, (_, i) => mkRec(100 + i, 'paper', 1, 72))]);
  assert.equal(contradicts.buckets.find((bucket) => bucket.bucket === '70-74')!.paperShadow.verdict, 'CONTRADICTS');
});

test('신호검색기 학습: live 표본 5건 이상에서 부진한 신호 출처는 후보 랭킹에서 제외한다', () => {
  const records = [
    ...Array.from({ length: 5 }, (_, i) => mkRec(i, 'live', -1, 85, 'pipeline:rule_fallback')),
    ...Array.from({ length: 5 }, (_, i) => mkRec(100 + i, 'live', 1, 85, 'pipeline:ai13')),
  ];
  const calibration = deriveWebGridSignalSearchCalibration(records);
  const fallback = calibration.sources.find((source) => source.source === 'pipeline:rule_fallback');
  assert.ok(fallback);
  assert.equal(fallback!.excluded, true);
  assert.deepEqual(calibration.ranking.excludedSources, ['pipeline:rule_fallback']);
  const ai = calibration.sources.find((source) => source.source === 'pipeline:ai13');
  assert.equal(ai!.excluded, false);
});

test('신호검색기 정책 이력: 최초 initial append 후 기준 유지 시 기록하지 않는다', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'grid-signal-learning-'));
  try {
    const bad = Array.from({ length: 8 }, (_, i) => mkRec(i, 'live', -1, 72));
    const first = syncWebGridSignalSearchPolicyLedger(bad, { dir, nowMs: Date.parse('2026-12-19T01:00:00.000Z') });
    assert.ok(first);
    assert.deepEqual(first!.changed, ['initial']);
    assert.equal(first!.scoreAdjustments['70-74'], -10);
    const saved = readWebGridSignalSearchCalibration(dir);
    assert.ok(saved);
    assert.equal(saved!.ranking.scoreAdjustments['70-74'], -10);

    assert.equal(syncWebGridSignalSearchPolicyLedger(bad, { dir, nowMs: Date.parse('2026-12-19T02:00:00.000Z') }), null);

    const good = Array.from({ length: 8 }, (_, i) => mkRec(i, 'live', 2, 72));
    const second = syncWebGridSignalSearchPolicyLedger(good, { dir, nowMs: Date.parse('2026-12-19T03:00:00.000Z') });
    assert.ok(second);
    assert.ok(second!.changed.includes('score:70-74'));
    assert.equal(second!.scoreAdjustments['70-74'], 5);
    const history = readWebGridSignalSearchPolicyChanges(dir);
    assert.equal(history.length, 2);
    assert.equal(history[0]!.changed[0], 'initial');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
