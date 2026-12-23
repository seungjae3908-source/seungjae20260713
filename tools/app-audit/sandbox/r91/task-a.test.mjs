import test from 'node:test';
import assert from 'node:assert/strict';

import { average } from './task-a.mjs';

test('R91-A average([1,2,3]) 는 2', () => {
  assert.equal(average([1, 2, 3]), 2);
});

test('R91-A average([]) 는 null (0 으로 속이지 않는다)', () => {
  assert.equal(average([]), null);
});

test('R91-A average([-1,1]) 는 0', () => {
  assert.equal(average([-1, 1]), 0);
});

test('R91-A average([2]) 는 2', () => {
  assert.equal(average([2]), 2);
});
