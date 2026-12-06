import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { describeHttpFailure } from './error-reason.ts';

const priceAlert = readFileSync(new URL('../components/price-alert-card.tsx', import.meta.url), 'utf8');
const backtestPreview = readFileSync(new URL('../components/backtest-paper-candidate-preview.tsx', import.meta.url), 'utf8');
const autoSettings = readFileSync(new URL('../components/trade-automation-settings.tsx', import.meta.url), 'utf8');

describe('HTTP 실패 문구는 권한 오류와 서버 오류를 구분한다', () => {
  test('401 은 로그인 만료, 403 은 권한 없음으로 구분한다', () => {
    const unauthorized = describeHttpFailure(401, '알림 삭제');
    const forbidden = describeHttpFailure(403, '알림 삭제');
    assert.match(unauthorized, /로그인/u);
    assert.match(forbidden, /권한이 없습니다/u);
    assert.notEqual(unauthorized, forbidden);
  });

  test('5xx 는 서버 오류로 표시하고 상태코드를 남긴다', () => {
    const message = describeHttpFailure(503, '알림 저장');
    assert.match(message, /서버 오류/u);
    assert.match(message, /503/u);
  });

  test('404/409/429 를 각각 다른 문구로 안내한다', () => {
    assert.match(describeHttpFailure(404, '알림 삭제'), /찾을 수 없습니다/u);
    assert.match(describeHttpFailure(409, '알림 저장'), /충돌/u);
    assert.match(describeHttpFailure(429, '알림 저장'), /너무 많습니다/u);
  });

  test('응답 없음(null)은 네트워크 안내로 처리한다', () => {
    assert.match(describeHttpFailure(null, '알림 삭제'), /네트워크/u);
  });
});

describe('지정가 알림 삭제는 실패를 숨기지 않고 중복 요청을 막는다', () => {
  test('중복 클릭 가드와 처리 중 비활성화가 있다', () => {
    assert.ok(/const \[deletingId, setDeletingId\]/u.test(priceAlert), '삭제 중 상태가 필요하다');
    assert.ok(/if \(deletingId\) return;/u.test(priceAlert), '동시 삭제 요청 가드가 필요하다');
    assert.ok(/disabled=\{deletingId === row\.id\}/u.test(priceAlert), '삭제 중 버튼 비활성화가 필요하다');
    assert.ok(/aria-busy=\{deletingId === row\.id\}/u.test(priceAlert), '처리 중 접근성 상태가 필요하다');
    assert.ok(/setDeletingId\(null\)/u.test(priceAlert), '처리 후 상태 해제가 필요하다');
  });

  test('실패 시 상태코드 기반 문구를 표시하고 성공 문구를 쓰지 않는다', () => {
    assert.ok(/describeHttpFailure\(response\.status, '알림 삭제'\)/u.test(priceAlert));
    assert.ok(/describeHttpFailure\(null, '알림 삭제'\)/u.test(priceAlert));
    const removeBody = priceAlert.slice(priceAlert.indexOf('const remove = async'), priceAlert.indexOf('const summary ='));
    // 실패 분기에서 즉시 return 해 성공 문구/재조회로 흘러가지 않아야 한다.
    assert.ok(/setMessage\(describeHttpFailure\(response\.status, '알림 삭제'\)\);\s*\n\s*return;/u.test(removeBody));
    assert.equal(/throw new Error\(String\(response\.status\)\)/u.test(removeBody), false, '상태코드를 뭉개는 예외로 바꾸지 않는다');
  });

  test('오류 문구는 접힌 상태에서도 보이도록 헤더 밖에 렌더링한다', () => {
    assert.ok(/data-testid="price-alert-message"/u.test(priceAlert));
    const messageIndex = priceAlert.indexOf('data-testid="price-alert-message"');
    const openIndex = priceAlert.indexOf('{open && (');
    assert.ok(messageIndex > 0 && openIndex > 0);
    assert.ok(messageIndex < openIndex, '메시지는 {open && ...} 블록보다 앞에 있어야 접힌 상태에서도 보인다');
    assert.ok(/role="status"/u.test(priceAlert));
  });
});

describe('백테스트→Paper 참조 검증은 HTTP 상태를 구분한다', () => {
  test('비정상 응답을 상태코드 문구로 표시하고 계약 거부와 분리한다', () => {
    assert.ok(/describeHttpFailure\(response\.status, '서버 run 참조 검증'\)/u.test(backtestPreview));
    assert.ok(/if \(!response\.ok\)/u.test(backtestPreview), 'HTTP 상태 검사가 필요하다');
    assert.ok(/await response\.json\(\)\.catch\(\(\) => null\)/u.test(backtestPreview), 'JSON 파싱 실패를 따로 처리해야 한다');
    assert.ok(/검증 거부/u.test(backtestPreview), '계약 거부 문구는 유지한다');
  });
});

describe('자동매매 비상정지는 실패를 숨기지 않고 중복 요청을 막는다', () => {
  const body = () => autoSettings.slice(autoSettings.indexOf('async function emergencyStop()'), autoSettings.indexOf('const connections = '));

  test('try/catch 로 네트워크 예외까지 사용자에게 알린다', () => {
    const fn = body();
    assert.ok(/try\s*\{/u.test(fn), '비상정지 요청은 try 로 감싸야 한다');
    assert.ok(/catch\s*\{/u.test(fn), '네트워크 예외를 잡아야 한다');
    assert.ok(/describeHttpFailure\(null, '비상정지'\)/u.test(fn), '네트워크 실패 문구가 필요하다');
  });

  test('JSON 파싱 실패가 예외로 새지 않는다', () => {
    assert.ok(/await response\.json\(\)\.catch\(\(\) => null\)/u.test(body()), 'JSON 파싱 실패를 흡수해야 한다');
  });

  test('중복 클릭 가드와 처리 중 비활성화가 있다', () => {
    const fn = body();
    assert.ok(/if \(stopping\) return;/u.test(fn), '동시 요청 가드가 필요하다');
    assert.ok(/setStopping\(true\)/u.test(fn) && /setStopping\(false\)/u.test(fn), '처리 중 상태 토글이 필요하다');
    assert.ok(/disabled=\{stopping\}/u.test(autoSettings), '비상정지 버튼 비활성화가 필요하다');
    assert.ok(/aria-busy=\{stopping\}/u.test(autoSettings), '처리 중 접근성 상태가 필요하다');
  });

  test('실패 분기에서 성공 문구를 쓰지 않는다', () => {
    const fn = body();
    const failStart = fn.indexOf('if (!response.ok)');
    const successAt = fn.indexOf("setMessage('비상정지: 4시장", failStart);
    assert.ok(failStart > 0 && successAt > failStart, '실패 분기와 성공 분기가 모두 있어야 한다');
    const failBranch = fn.slice(failStart, successAt);
    assert.match(failBranch, /return;/u);
    assert.equal(failBranch.includes('4시장 신규 주문이 모두 차단되었습니다'), false);
  });
});
