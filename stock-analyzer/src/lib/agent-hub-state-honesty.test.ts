import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const page = readFileSync(new URL('../pages/agent-hub-control.tsx', import.meta.url), 'utf8');

describe('Agent Hub 제어센터는 조회 실패를 실제 상태로 위장하지 않는다', () => {
  it('상태 조회 전에는 null 로 두고 로딩/실패를 별도로 기록한다', () => {
    assert.ok(page.includes('useState<BridgeStatus | null>(null)'));
    assert.ok(page.includes("setStatusRead('loading')"));
    assert.ok(page.includes("setStatusRead('failed')"));
    assert.equal(page.includes("{ configured: false, executionState: 'NOT_CONFIGURED' }"), false);
  });

  it('조회 실패를 FAILED_CLOSED 로 단정하지 않는다', () => {
    const catchBlock = page.slice(page.indexOf(".catch(() => {"));
    assert.ok(catchBlock.includes("setStatusRead('failed')"));
    assert.equal(catchBlock.slice(0, 260).includes("executionState: 'FAILED_CLOSED'"), false);
  });

  it('화면은 확인 중 / 미확인(조회 실패) / 실제 상태를 구분해 보여준다', () => {
    assert.ok(page.includes("statusRead === 'loading' ? '확인 중'"));
    assert.ok(page.includes("'미확인(조회 실패)'"));
    assert.ok(page.includes('Hub 상태를 불러오지 못했습니다'));
  });

  it('상태를 확인하기 전에는 명령 전송을 막는다', () => {
    assert.ok(page.includes("statusRead !== 'ready'"));
  });

  it('전송 실패 메시지는 공통 오류 매핑을 거친다', () => {
    assert.ok(page.includes('describeErrorForDisplay(cause'));
    assert.equal(page.includes('`명령 전달 실패: ${reason}`'), false);
  });
});
