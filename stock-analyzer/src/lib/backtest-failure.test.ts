import test from 'node:test';
import assert from 'node:assert/strict';

import { backtestFailureCodeForDisplay, classifyBacktestFailure } from './backtest-failure.ts';

test('시간 초과(중단)는 BACKTEST_TIMEOUT + 기간 축소 안내', () => {
  const abort = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
  const failure = classifyBacktestFailure({ error: abort });
  assert.equal(failure.code, 'BACKTEST_TIMEOUT');
  assert.equal(failure.retryable, true);
  assert.equal(failure.suggestRangeReduction, true);
});

test('네트워크 단절은 NETWORK_ERROR 로 구분된다(개발자 문구 노출 금지)', () => {
  const failure = classifyBacktestFailure({ error: new TypeError('Failed to fetch') });
  assert.equal(failure.code, 'NETWORK_ERROR');
  assert.equal(backtestFailureCodeForDisplay(failure), 'NETWORK_ERROR');
});

test('5xx 는 재시도 + 기간 축소 안내, 403 은 재시도 불가', () => {
  const server = classifyBacktestFailure({ status: 504 });
  assert.equal(server.code, 'HTTP_5xx');
  assert.equal(backtestFailureCodeForDisplay(server), 'HTTP_504');
  assert.equal(server.retryable, true);

  const forbidden = classifyBacktestFailure({ status: 403 });
  assert.equal(forbidden.code, 'HTTP_4xx');
  assert.equal(forbidden.retryable, false);
  assert.equal(backtestFailureCodeForDisplay(forbidden), 'HTTP_403');

  assert.equal(classifyBacktestFailure({ status: 429 }).retryable, true);
});

test('알 수 없는 오류도 재시도 가능으로 안전하게 처리한다', () => {
  const unknown = classifyBacktestFailure({ error: new Error('BOOM') });
  assert.equal(unknown.code, 'BACKTEST_UNKNOWN');
  assert.equal(unknown.retryable, true);
});
