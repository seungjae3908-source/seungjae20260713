import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { markNotificationRead, notificationReadPath } from './notification-read.ts';

const alertsPage = readFileSync(new URL('../pages/alerts.tsx', import.meta.url), 'utf8');

describe('알림 읽음 처리는 실패를 삼키지 않는다', () => {
  test('이미 읽은 알림은 API 를 호출하지 않는다', async () => {
    let called = 0;
    const result = await markNotificationRead({ id: 'n1', read_at: '2026-12-05T00:00:00Z' }, async () => {
      called += 1;
      return { ok: true, status: 200 };
    });
    assert.deepEqual(result, { status: 'already-read' });
    assert.equal(called, 0);
  });

  test('성공하면 marked 를 돌려주고 PATCH 로 호출한다', async () => {
    const calls: Array<{ input: string; init: { method: string } }> = [];
    const result = await markNotificationRead({ id: 'n-2', read_at: null }, async (input, init) => {
      calls.push({ input, init });
      return { ok: true, status: 204 };
    });
    assert.deepEqual(result, { status: 'marked' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.method, 'PATCH');
    assert.equal(calls[0].input, '/api/notifications/history/n-2/read');
  });

  test('HTTP 500 은 실패로 보고하고 상태코드를 남긴다', async () => {
    const result = await markNotificationRead({ id: 'n3' }, async () => ({ ok: false, status: 500 }));
    assert.equal(result.status, 'failed');
    if (result.status !== 'failed') return;
    assert.equal(result.httpStatus, 500);
    assert.match(result.message, /HTTP 500/u);
  });

  test('HTTP 401 은 로그인/권한 안내로 바꾼다', async () => {
    const result = await markNotificationRead({ id: 'n4' }, async () => ({ ok: false, status: 401 }));
    assert.equal(result.status, 'failed');
    if (result.status !== 'failed') return;
    assert.equal(result.httpStatus, 401);
    assert.match(result.message, /로그인 상태/u);
  });

  test('네트워크 예외는 실패로 변환하고 예외를 밖으로 던지지 않는다', async () => {
    const result = await markNotificationRead({ id: 'n5' }, async () => {
      throw new Error('network down');
    });
    assert.equal(result.status, 'failed');
    if (result.status !== 'failed') return;
    assert.equal(result.httpStatus, null);
    assert.ok(result.message.length > 0);
  });

  test('응답이 null 이어도 실패로 처리한다', async () => {
    const result = await markNotificationRead({ id: 'n6' }, async () => null);
    assert.equal(result.status, 'failed');
  });

  test('알림 id 는 경로에 안전하게 인코딩된다', () => {
    assert.equal(notificationReadPath('a/b c'), '/api/notifications/history/a%2Fb%20c/read');
  });
});

describe('알림 화면은 읽음 처리 실패를 사용자에게 보여준다', () => {
  test('실패 결과를 상태로 반영하고 화면 이동을 하지 않는다', () => {
    assert.ok(/markNotificationRead\(row/u.test(alertsPage), '읽음 처리 로직을 모듈로 위임해야 한다');
    assert.ok(/result\.status === 'failed'/u.test(alertsPage), '실패 분기를 명시해야 한다');
    assert.ok(/setActionError\(result\.message\)/u.test(alertsPage), '실패 사유를 상태로 남겨야 한다');
    assert.ok(/data-testid="notification-history-action-error"/u.test(alertsPage), '실패를 표시할 영역이 필요하다');
    assert.ok(/role="alert"/u.test(alertsPage), '실패는 접근성 알림으로 표시해야 한다');
    // 실패 시 조기 return 으로 이동/재조회를 막는지 확인
    const failedBranch = alertsPage.slice(alertsPage.indexOf("result.status === 'failed'"), alertsPage.indexOf("if (row.url)"));
    assert.ok(/return;/u.test(failedBranch), '실패 시 즉시 return 해야 한다(화면 이동 금지)');
  });

  test('중복 클릭을 막기 위해 처리 중에는 버튼을 비활성화한다', () => {
    assert.ok(/const \[pendingId, setPendingId\]/u.test(alertsPage), '처리 중 상태가 필요하다');
    assert.ok(/disabled=\{pendingId === row\.id\}/u.test(alertsPage), '처리 중 버튼 비활성화가 필요하다');
    assert.ok(/if \(pendingId\) return;/u.test(alertsPage), '동시 요청 가드가 필요하다');
  });

  test('훅 선언이 조기 return 보다 앞에 있어야 한다', () => {
    const hookIndex = alertsPage.indexOf('const [pendingId, setPendingId]');
    const earlyReturnIndex = alertsPage.indexOf('if (query.isLoading) return');
    assert.ok(hookIndex > 0 && earlyReturnIndex > 0);
    assert.ok(hookIndex < earlyReturnIndex, '조기 return 뒤에 훅이 오면 React 규칙 위반이다');
  });
});
