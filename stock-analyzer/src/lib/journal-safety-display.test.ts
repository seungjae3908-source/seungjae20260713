import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { journalSafetyLine, tossLiveReadLine } from './journal-safety-display.ts';

describe('매매일지 안전 상태 표시', () => {
  it('safety 가 없으면 0으로 단정하지 않고 UNKNOWN 으로 표시한다', () => {
    const line = journalSafetyLine(null);
    assert.equal(line.certainty, 'UNKNOWN');
    assert.match(line.text, /확인되지 않았습니다/);
    assert.equal(line.text.includes('0회'), false);
    assert.equal(line.text.includes('0건'), false);
  });

  it('서버 값이 있으면 수치를 그대로 보여준다(하드코딩 금지)', () => {
    const line = journalSafetyLine({
      finalCostDelta: '0_KRW', actualOrderRequests: 0, cancelRequests: 0, amendRequests: 0, privateBrokerRequests: 3,
    });
    assert.equal(line.certainty, 'CONFIRMED');
    assert.match(line.text, /신규 비용 0_KRW/);
    assert.match(line.text, /실계좌 조회 3회/);
    assert.match(line.text, /주문 0건/);
  });

  it('숫자 필드가 비정상이면 UNKNOWN 으로 후퇴한다', () => {
    const line = journalSafetyLine({
      finalCostDelta: '0_KRW', actualOrderRequests: Number.NaN, cancelRequests: 0, amendRequests: 0, privateBrokerRequests: 0,
    });
    assert.equal(line.certainty, 'UNKNOWN');
  });

  it('Toss 실조회 값이 비면 확인 중으로 표시한다', () => {
    assert.match(tossLiveReadLine(null), /확인 중/);
    assert.match(tossLiveReadLine('READY'), /Toss 실조회: READY/);
  });
});
