import { describe, it, expect } from 'vitest';
import {
  analysisAllowed,
  contextLine,
  dataStatusLine,
  SIGNAL_TEXT,
  DATA_STATUS_TEXT,
} from './agent-console-feed';

describe('agent-console-feed', () => {
  it('SIGNAL_TEXT 상수에 WATCH가 있다', () => {
    expect(SIGNAL_TEXT.WATCH).toBe('관찰');
  });

  it('DATA_STATUS_TEXT 상수는 객체이며 값이 문자열이다', () => {
    const keys = Object.keys(DATA_STATUS_TEXT);
    expect(keys.length).toBeGreaterThan(0);
    for (const k of keys) {
      expect(typeof (DATA_STATUS_TEXT as any)[k]).toBe('string');
    }
  });

  it('dataStatusLine: 이전과 같은 상태면 null 반환 (중복 방지)', () => {
    const keys = Object.keys(DATA_STATUS_TEXT);
    const sample = keys[0] as any;
    expect(dataStatusLine(sample, sample)).toBeNull();
  });

  it('dataStatusLine: 상태가 바뀌면 줄을 만든다', () => {
    const keys = Object.keys(DATA_STATUS_TEXT);
    if (keys.length >= 2) {
      const draft = dataStatusLine(keys[0] as any, keys[1] as any);
      expect(draft).not.toBeNull();
    }
  });
});
