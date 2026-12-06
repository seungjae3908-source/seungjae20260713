import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { cyclePlainStatus, type ResearchCycleSummary } from './research-center-view.ts';

/**
 * 화면이 '아직 모름' 을 '실제 0/정상' 으로 표시하지 않는지 고정한다.
 * (4차 P2-UI-DATA-CONSISTENCY-OTHER-PAGES)
 */
function cycle(overrides: Partial<ResearchCycleSummary>): ResearchCycleSummary {
  return {
    present: true, cycleId: 'c1', status: 'SUCCESS', taskCount: 2, successCount: 2,
    failedCount: 0, blockedDataCount: 0, timedOut: false,
    tasks: [
      { key: 't1', label: 't1', status: 'SUCCESS', timedOut: false },
      { key: 't2', label: 't2', status: 'SUCCESS', timedOut: false },
    ],
    ...overrides,
  } as ResearchCycleSummary;
}

describe('리서치센터 집계 표시', () => {
  it('집계가 아직 없으면 정상으로 단정하지 않는다', () => {
    const view = cyclePlainStatus(cycle({ taskCount: null, successCount: null, failedCount: null }));
    assert.equal(view.value, '집계 미수집');
    assert.notEqual(view.value, '정상');
  });

  it('실행 증거가 없으면 대기 상태다', () => {
    assert.equal(cyclePlainStatus(undefined).value, '아직 대기');
    assert.equal(cyclePlainStatus(cycle({ present: false })).value, '아직 대기');
  });

  it('집계가 실제로 0 실패면 정상으로 표시한다(0 과 미수집 구분)', () => {
    assert.equal(cyclePlainStatus(cycle({ failedCount: 0 })).value, '정상');
  });

  it('상위 집계와 작업별 성공 수가 다르면 불일치를 드러낸다', () => {
    const view = cyclePlainStatus(cycle({ successCount: 1, taskCount: 2 }));
    assert.notEqual(view.value, '정상');
  });
});
