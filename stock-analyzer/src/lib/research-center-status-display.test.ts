import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { displayCount } from './display-count.ts';

const page = readFileSync(new URL('../pages/research-center.tsx', import.meta.url), 'utf8');

describe('연구센터 상태 표시는 미수집을 0으로 단정하지 않는다', () => {
  it('missing 값은 — 로 표시한다', () => {
    assert.equal(displayCount(undefined), '—');
    assert.equal(displayCount(0), '0');
  });

  it('missedCycles ?? 0 폴백이 다시 들어가지 않는다', () => {
    assert.equal(page.includes('missedCycles ?? 0'), false);
    assert.ok(page.includes('displayCount(runtimeLiveness.missedCycles)'));
  });

  it('실패 건수도 0 폴백 대신 displayCount 를 쓴다', () => {
    assert.equal(page.includes('failedCount ?? 0'), false);
    assert.ok(page.includes('displayCount(temporal.failedCount)'));
  });
});
