import test from 'node:test';
import assert from 'node:assert/strict';

import { formatBps } from './task-b.mjs';

test('R91-B 유한수는 소수 2자리 + bp', () => {
  assert.equal(formatBps(12.345), '12.35bp');
  assert.equal(formatBps(-3), '-3.00bp');
});

test('R91-B NaN/Infinity/문자열/null 은 — 로 표시', () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, '12', null, undefined]) {
    assert.equal(formatBps(bad), '—');
  }
});
