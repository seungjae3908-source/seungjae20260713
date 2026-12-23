import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  naturalSampleEvidence,
  toBridgePayload,
  toBridgeSignal,
} from '../lib/scanner-bridge-signal.mjs';
import { signalEvaluability } from './signal-performance-persistence.service';

// 실제 스캐너 산출물(/root/futures_scan_latest.json)과 동일한 형태의 후보.
const candidate = {
  symbol: 'MEMEUSDT', signal: 'LONG_CANDIDATE', grade: 'A', score: 80,
  entryRef: 0.0006539, stopRef: 0.000615, stopDistPct: 6,
  targetPct: 9, targetRef: 0.000713,
  barTs: 1_796_222_700_000, lastBarTs: 1_796_222_700_000,
  tags: ['DROP_9.6%', 'NEG_VOL'], dataQuality: { ageBars: 0.93, stale: false, closedBars: 59 },
};
const SCANNED_AT = '2026-12-02T15:13:59.844Z';

function scan(overrides: Record<string, unknown> = {}) {
  return { scannedAt: SCANNED_AT, scannedCount: 47, candidates: [candidate], ...overrides };
}

describe('scanner bridge natural-sample evidence (P3-SIGNAL-EVAL-SAMPLE-PRODUCER)', () => {
  it('carries the stop, target and confirmed bar time the scanner already computed', () => {
    const signal = toBridgeSignal(candidate);
    assert.ok(signal);
    assert.equal(signal.side, 'LONG');
    assert.equal(signal.entry, 0.0006539);
    assert.equal(signal.stop, 0.000615);
    assert.equal(signal.target, 0.000713, 'targetRef must not be dropped by the bridge');
    assert.equal(signal.targetPct, 9);
    assert.equal(signal.stopDistPct, 6);
    assert.equal(signal.dataTimestamp, new Date(1_796_222_700_000).toISOString());
    assert.equal(signal.grade, 'A');
    assert.equal(signal.score, 80);
  });

  it('produces signal-eval evidence identical to the 12th-round evaluability rule', () => {
    const evidence = naturalSampleEvidence(candidate, SCANNED_AT);
    assert.equal(evidence.evaluable, true);
    assert.deepEqual([...evidence.missing], []);
    const rule = signalEvaluability({
      entryPrice: evidence.entryPrice, stopLoss: evidence.stopLoss, target1: evidence.target1,
      timestamp: evidence.signalTimestamp, dataTimestamp: evidence.dataTimestamp,
    } as any);
    assert.equal(rule.evaluable, true);
    assert.deepEqual([...rule.reasons], [...evidence.missing]);
  });

  it('reports absent target/stop/bar time as MISSING with the shared reason codes', () => {
    const noTarget = naturalSampleEvidence({ ...candidate, targetRef: undefined, targetPct: undefined }, SCANNED_AT);
    assert.equal(noTarget.evaluable, false);
    assert.equal(noTarget.target1, null, 'a missing target must stay null, never invented');
    assert.deepEqual([...noTarget.missing], ['TARGET1_MISSING']);

    const noStop = naturalSampleEvidence({ ...candidate, stopRef: undefined }, SCANNED_AT);
    assert.equal(noStop.stopLoss, null);
    assert.deepEqual([...noStop.missing], ['STOP_LOSS_MISSING']);

    // 값이 존재하지만 유효하지 않은 경우(0/음수)는 MISSING이 아니라 INVALID로 구분한다.
    const badStop = naturalSampleEvidence({ ...candidate, stopRef: 0 }, SCANNED_AT);
    assert.equal(badStop.stopLoss, null);
    assert.deepEqual([...badStop.missing], ['STOP_LOSS_INVALID']);

    const noBar = naturalSampleEvidence({ ...candidate, barTs: undefined, lastBarTs: undefined }, SCANNED_AT);
    assert.equal(noBar.dataTimestamp, null);
    assert.deepEqual([...noBar.missing], ['DATA_TIMESTAMP_INVALID']);
    assert.equal(noBar.evaluable, false);
  });

  it('keeps the evaluability reason vocabulary in sync with the read-model rule', () => {
    const raw = { ...candidate, entryRef: 0, stopRef: -1, targetRef: 0, barTs: undefined, lastBarTs: undefined };
    const broken = naturalSampleEvidence(raw, SCANNED_AT);
    // 원천 원값 기준으로 12차 규칙을 적용해 사유 어휘가 완전히 같음을 확인한다.
    const rule = signalEvaluability({
      entryPrice: raw.entryRef, stopLoss: raw.stopRef, target1: raw.targetRef,
      timestamp: SCANNED_AT, dataTimestamp: null,
    } as any);
    assert.deepEqual([...broken.missing].sort(), [...rule.reasons].sort());
    assert.equal(broken.evaluable, rule.evaluable);
  });

  it('never fabricates a direction for a candidate without LONG/SHORT', () => {
    assert.equal(toBridgeSignal({ ...candidate, signal: 'WATCH' }), null);
    const evidence = naturalSampleEvidence({ ...candidate, signal: 'WATCH' }, SCANNED_AT);
    assert.equal(evidence.side, null);
    assert.equal(evidence.evaluable, true, 'price/time evidence is still complete; side is reported separately');
  });

  it('preserves the existing no-scan, stale-scan and no-signal contracts', () => {
    const now = Date.parse('2026-12-02T15:20:00.000Z');
    const missing = toBridgePayload(null, now);
    assert.equal(missing.status, 'NO_SCAN');
    assert.deepEqual(missing.signals, []);

    const stale = toBridgePayload(scan(), now + 21 * 60_000);
    assert.equal(stale.status, 'STALE_SCAN');
    assert.deepEqual(stale.signals, [], 'stale scans must never produce signals');

    const empty = toBridgePayload(scan({ candidates: [] }), now);
    assert.equal(empty.status, 'NO_SIGNAL');
    assert.deepEqual(empty.signals, []);

    const fresh = toBridgePayload(scan(), now);
    assert.equal(fresh.status, 'SIGNALS');
    assert.equal(fresh.signals.length, 1);
    assert.equal((fresh.signals[0] as { target: number }).target, 0.000713);
  });
});
