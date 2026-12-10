import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  dataStatusLine,
  DATA_STATUS_TEXT,
  SIGNAL_TEXT,
} from './agent-console-feed.ts';

describe('agent-console-feed', () => {
  it('SIGNAL_TEXT 상수에 WATCH가 있다', () => {
    assert.equal(SIGNAL_TEXT.WATCH, '관찰');
  });

  it('DATA_STATUS_TEXT 상수는 객체이며 값이 문자열이다', () => {
    const keys = Object.keys(DATA_STATUS_TEXT);
    assert.ok(keys.length > 0);
    for (const k of keys) {
      assert.equal(typeof (DATA_STATUS_TEXT as any)[k], 'string');
    }
  });

  it('dataStatusLine: 이전과 같은 상태면 null 반환 (중복 방지)', () => {
    const keys = Object.keys(DATA_STATUS_TEXT);
    const sample = keys[0] as any;
    assert.equal(dataStatusLine(sample, sample), null);
  });

  it('dataStatusLine: 상태가 바뀌면 줄을 만든다', () => {
    const keys = Object.keys(DATA_STATUS_TEXT);
    if (keys.length >= 2) {
      const draft = dataStatusLine(keys[0] as any, keys[1] as any);
      assert.notEqual(draft, null);
    }
  });
});
