import assert from 'node:assert/strict';
import test from 'node:test';

import {
  DEFAULT_LIVENESS_CADENCE_MS,
  computeRuntimeLivenessV1,
  emptyRuntimeLivenessV1,
  sanitizeRuntimeLivenessV1,
} from './research-center-runtime-liveness.ts';

const NOW = Date.UTC(2026, 11, 9, 0, 0, 0);
const HOUR = 60 * 60 * 1000;

test('기록이 없으면 UNKNOWN 이고 나머지는 null 이다(0/false 위장 금지)', () => {
  const value = sanitizeRuntimeLivenessV1(undefined);
  assert.deepEqual(value, emptyRuntimeLivenessV1());
  assert.equal(value?.status, 'UNKNOWN');
  assert.equal(value?.lastSuccessAt, null);
  assert.equal(value?.ageMs, null);
  assert.equal(value?.missedCycles, null);
  assert.equal(value?.cadenceMs, DEFAULT_LIVENESS_CADENCE_MS);
});

test('UNKNOWN 인데 lastSuccessAt/stale 값을 넣으면 계약 위반으로 폐기한다', () => {
  assert.equal(sanitizeRuntimeLivenessV1({
    status: 'UNKNOWN',
    lastSuccessAt: NOW - HOUR,
    expectedNextAt: null,
    ageMs: null,
    missedCycles: null,
    stale: false,
    cadenceMs: HOUR,
  }), null);
  assert.equal(sanitizeRuntimeLivenessV1({
    status: 'UNKNOWN',
    lastSuccessAt: null,
    expectedNextAt: null,
    ageMs: null,
    missedCycles: null,
    stale: true,
    cadenceMs: HOUR,
  }), null);
});

test('알 수 없는 status·음수 age·0 이하 cadence 는 폐기한다', () => {
  const base = {
    status: 'LIVE',
    lastSuccessAt: NOW - 1000,
    expectedNextAt: NOW + HOUR,
    ageMs: 1000,
    missedCycles: 0,
    stale: false,
    cadenceMs: HOUR,
  };
  assert.equal(sanitizeRuntimeLivenessV1({ ...base, status: 'HEALTHY' }), null);
  assert.equal(sanitizeRuntimeLivenessV1({ ...base, ageMs: -1 }), null);
  assert.equal(sanitizeRuntimeLivenessV1({ ...base, cadenceMs: 0 }), null);
  assert.equal(sanitizeRuntimeLivenessV1({ ...base, stale: 'false' }), null);
  assert.deepEqual(sanitizeRuntimeLivenessV1(base), base);
});

test('STALE 은 stale=true, LIVE 는 stale=false 여야 한다', () => {
  const base = {
    status: 'STALE',
    lastSuccessAt: NOW - 3 * HOUR,
    expectedNextAt: NOW - 2 * HOUR,
    ageMs: 3 * HOUR,
    missedCycles: 2,
    stale: true,
    cadenceMs: HOUR,
  };
  assert.deepEqual(sanitizeRuntimeLivenessV1(base), base);
  assert.equal(sanitizeRuntimeLivenessV1({ ...base, stale: false }), null);
  assert.equal(sanitizeRuntimeLivenessV1({ ...base, status: 'LIVE', stale: true }), null);
});

test('주기 안이면 LIVE, stale=false, missedCycles=0', () => {
  const value = computeRuntimeLivenessV1({ lastSuccessAt: NOW - 30 * 60 * 1000, nowMs: NOW, cadenceMs: HOUR });
  assert.equal(value.status, 'LIVE');
  assert.equal(value.stale, false);
  assert.equal(value.missedCycles, 0);
  assert.equal(value.ageMs, 30 * 60 * 1000);
  assert.equal(value.expectedNextAt, NOW - 30 * 60 * 1000 + HOUR);
});

test('주기를 넘기면 STALE 이고 놓친 사이클 수를 센다', () => {
  const value = computeRuntimeLivenessV1({ lastSuccessAt: NOW - 3 * HOUR, nowMs: NOW, cadenceMs: HOUR });
  assert.equal(value.status, 'STALE');
  assert.equal(value.stale, true);
  assert.equal(value.missedCycles, 2);
});

test('기록이 없으면 compute 도 UNKNOWN(최신 사이클 null 을 0 으로 바꾸지 않는다)', () => {
  const value = computeRuntimeLivenessV1({ lastSuccessAt: null, nowMs: NOW, cadenceMs: HOUR });
  assert.equal(value.status, 'UNKNOWN');
  assert.equal(value.lastSuccessAt, null);
});

test('미래 시각(시계 오차)은 음수 age 를 만들지 않고 LIVE 로 고정한다', () => {
  const value = computeRuntimeLivenessV1({ lastSuccessAt: NOW + 5 * 60 * 1000, nowMs: NOW, cadenceMs: HOUR });
  assert.equal(value.ageMs, 0);
  assert.equal(value.status, 'LIVE');
});
