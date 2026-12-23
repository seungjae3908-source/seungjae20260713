import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import * as pixelFloor from './pixel-floor.ts';

describe('pixel-floor', () => {
  it('module should be importable', () => {
    assert.notEqual(pixelFloor, undefined);
  });
});
