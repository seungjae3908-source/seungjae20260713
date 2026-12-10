import assert from 'node:assert/strict';
import test from 'node:test';

import {
  RUNTIME_CLOCK_SKEW_MS,
  RUNTIME_CYCLE_CADENCE_MS,
  RUNTIME_STALE_AFTER_MS,
  summarizeRuntimeLiveness,
} from '../server.mjs';

const NOW = Date.UTC(2026, 11, 9, 0, 0, 0);
const HOUR = RUNTIME_CYCLE_CADENCE_MS;

test('마지막 성공 기록이 없으면 UNKNOWN 이고 나머지는 null 이다', () => {
  const value = summarizeRuntimeLiveness(null, NOW);
  assert.equal(value.status, 'UNKNOWN');
  assert.equal(value.lastSuccessAt, null);
  assert.equal(value.ageMs, null);
  assert.equal(value.missedCycles, null);
  assert.equal(value.stale, false);
  assert.equal(value.cadenceMs, HOUR);
});

test('한 사이클 안이면 LIVE 이고 놓친 사이클은 0 이다', () => {
  const value = summarizeRuntimeLiveness(NOW - 30 * 60 * 1000, NOW);
  assert.equal(value.status, 'LIVE');
  assert.equal(value.stale, false);
  assert.equal(value.missedCycles, 0);
  assert.equal(value.ageMs, 30 * 60 * 1000);
  assert.equal(value.expectedNextAt, NOW - 30 * 60 * 1000 + HOUR);
});

test('stale 기준(2사이클+15분)을 넘기면 STALE 이고 놓친 사이클을 센다', () => {
  const boundary = summarizeRuntimeLiveness(NOW - RUNTIME_STALE_AFTER_MS, NOW);
  assert.equal(boundary.status, 'LIVE', '경계값은 stale 이 아니다');

  const value = summarizeRuntimeLiveness(NOW - 3 * HOUR, NOW);
  assert.equal(value.status, 'STALE');
  assert.equal(value.stale, true);
  assert.equal(value.missedCycles, 3);
});

test('미래 시각(시계 오차 5분 초과)은 INVALID 로 표시한다', () => {
  const skew = summarizeRuntimeLiveness(NOW + RUNTIME_CLOCK_SKEW_MS + 60_000, NOW);
  assert.equal(skew.status, 'INVALID');
  assert.equal(skew.stale, true);
  assert.equal(skew.ageMs, 0);
});

test('0/음수/비정상 nowMs 는 조용히 넘기지 않고 실패한다', () => {
  assert.throws(() => summarizeRuntimeLiveness(null, 0));
  assert.throws(() => summarizeRuntimeLiveness(null, -1));
});
