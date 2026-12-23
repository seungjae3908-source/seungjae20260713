import test from 'node:test';
import assert from 'node:assert/strict';

import { chunkRows } from './task-c.mjs';

test('R91-C 5행을 2개씩 나누면 [[1,2],[3,4],[5]]', () => {
  assert.deepEqual(chunkRows([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
});

test('R91-C 빈 배열은 []', () => {
  assert.deepEqual(chunkRows([], 3), []);
});

test('R91-C size 가 0/음수/비정수면 RangeError', () => {
  for (const bad of [0, -1, 1.5, Number.NaN]) {
    assert.throws(() => chunkRows([1, 2], bad), RangeError);
  }
});
