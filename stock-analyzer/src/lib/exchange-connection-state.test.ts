import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import {
  classifyExchangeError,
  createExchangeRequestError,
  describeExchangeConnection,
} from './exchange-connection-state.ts';

const NOW = 1_800_000_000_000;
const base = { subject: 'account' as const, hasData: true, dataUpdatedAt: NOW - 2_000, now: NOW, intervalMs: 10_000 };

function repoFile(relative: string) {
  const here = dirname(fileURLToPath(import.meta.url));
  return readFileSync(resolve(here, '..', relative), 'utf8');
}

describe('거래소 오류 유형 분리', () => {
  it('HTTP 401 은 인증 오류로 분류하고 재시도를 권하지 않는다', () => {
    const error = createExchangeRequestError(401, { error: 'BITGET_AUTH_FAILED', message: '인증 실패' }, 'HTTP_401');
    assert.equal(error.status, 401);
    assert.equal(error.code, 'BITGET_AUTH_FAILED');
    const classified = classifyExchangeError(error);
    assert.equal(classified?.state, 'AUTH_ERROR');
    assert.equal(classified?.retryable, false);
  });

  it('비활성(차단) 응답을 연결 오류로 오표기하지 않는다', () => {
    const error = createExchangeRequestError(403, {
      error: 'PRIVATE_EXCHANGE_API_DISABLED',
      message: 'Release Candidate에서는 거래소 비공개 계좌·포지션·주문 API를 호출하지 않습니다.',
    }, 'HTTP_403');
    const summary = describeExchangeConnection({ ...base, error: classifyExchangeError(error) });
    assert.equal(summary.state, 'DISABLED');
    assert.match(summary.label, /비활성/);
    assert.doesNotMatch(summary.label, /연결 오류/);
    assert.equal(summary.retryable, false);
  });

  it('세션 로그인 필요와 거래소 API Key 인증 실패를 구분한다', () => {
    const session = describeExchangeConnection({
      ...base,
      hasData: false,
      error: classifyExchangeError(createExchangeRequestError(401, { error: 'LOGIN_REQUIRED' }, 'HTTP_401')),
    });
    assert.equal(session.state, 'AUTH_ERROR');
    assert.match(session.detail, /로그인 세션/);
    assert.doesNotMatch(session.detail, /API Key 설정을 확인/);

    const key = describeExchangeConnection({
      ...base,
      hasData: false,
      error: classifyExchangeError(createExchangeRequestError(401, { error: 'BITGET_AUTH_FAILED' }, 'HTTP_401')),
    });
    assert.match(key.detail, /API Key/);
  });

  it('403(권한)과 429(한도)와 5xx(일시 장애)를 구분한다', () => {
    assert.equal(classifyExchangeError({ status: 403, code: 'BITGET_AUTH_OR_IP_REJECTED' })?.state, 'PERMISSION_ERROR');
    assert.equal(classifyExchangeError({ status: 429 })?.state, 'RATE_LIMITED');
    assert.equal(classifyExchangeError({ status: 429 })?.retryable, true);
    assert.equal(classifyExchangeError({ status: 502, code: 'BITGET_UNAVAILABLE' })?.state, 'EXCHANGE_UNAVAILABLE');
    assert.equal(classifyExchangeError({ status: 503 })?.state, 'EXCHANGE_UNAVAILABLE');
  });

  it('네트워크 실패·타임아웃은 연결 오류로, 재시도 가능으로 분류한다', () => {
    assert.equal(classifyExchangeError(new TypeError('Failed to fetch'))?.state, 'NETWORK_ERROR');
    assert.equal(classifyExchangeError({ status: 504 })?.state, 'NETWORK_ERROR');
    assert.equal(classifyExchangeError({ code: 'BITGET_TIMEOUT' })?.state, 'NETWORK_ERROR');
    assert.equal(classifyExchangeError({ code: 'BITGET_TIMEOUT' })?.retryable, true);
  });
});

describe('캐시·신선도 정직성', () => {
  it('오류가 나도 마지막 성공 값을 0으로 바꾸지 않고 "마지막 확인 값 · 실시간 아님"으로 표시한다', () => {
    const summary = describeExchangeConnection({
      ...base,
      error: classifyExchangeError({ status: 504 }),
    });
    assert.equal(summary.state, 'NETWORK_ERROR');
    assert.equal(summary.showsLastKnownValue, true);
    assert.equal(summary.isLive, false);
    assert.match(summary.label, /마지막 확인 값/);
    assert.match(summary.detail, /실시간 아님/);
    assert.match(summary.detail, /2초 전/);
  });

  it('값이 아예 없으면 UNKNOWN 이며 "0"으로 단정하지 않는다', () => {
    const summary = describeExchangeConnection({ ...base, hasData: false, dataUpdatedAt: 0 });
    assert.equal(summary.state, 'UNKNOWN');
    assert.match(summary.detail, /0으로 간주하지 않습니다/);
    assert.doesNotMatch(summary.label, /실시간/);
  });

  it('오류 없이 3주기를 넘긴 값은 지연으로 표시하고 실시간이라 하지 않는다', () => {
    const summary = describeExchangeConnection({ ...base, dataUpdatedAt: NOW - 40_000 });
    assert.equal(summary.state, 'DELAYED');
    assert.equal(summary.isLive, false);
    assert.doesNotMatch(summary.label, /실시간/);
    assert.match(summary.detail, /실시간 아님/);
  });

  it('신선한 값에서만 실시간으로 표시한다', () => {
    const summary = describeExchangeConnection(base);
    assert.equal(summary.state, 'LIVE');
    assert.equal(summary.isLive, true);
    assert.match(summary.label, /실시간/);
  });

  it('미래 시각은 실시간으로 승격하지 않고 UNKNOWN 으로 후퇴한다', () => {
    assert.equal(describeExchangeConnection({ ...base, dataUpdatedAt: NOW + 60_000 }).state, 'UNKNOWN');
  });
});

describe('화면 계약: 포지션 0개 단정 금지', () => {
  const page = repoFile('components/crypto-trading-workspace.tsx');

  it('계좌·포지션 상태를 분류 헬퍼로 표시한다', () => {
    assert.match(page, /describeExchangeConnection/);
    assert.match(page, /data-connection-state=\{accountConnection\.state\}/);
    assert.match(page, /data-connection-state=\{positionsConnection\.state\}/);
  });

  it('포지션 데이터가 없는데 "포지션 없음"으로 단정하지 않는다', () => {
    assert.doesNotMatch(page, /!positionsQuery\.isLoading && !positions\.length && <p[^>]*>현재 보유 중인 비트겟 선물 포지션이 없습니다/);
    assert.match(page, /positionsQuery\.isSuccess/);
  });

  it('HTTP 오류의 상태 코드와 공급자 코드를 보존한다', () => {
    assert.match(page, /createExchangeRequestError/);
  });

  it('차트 머리글도 신선도와 무관하게 "실시간"을 고정 표기하지 않는다', () => {
    assert.doesNotMatch(page, />AI 차트 실시간 생중계</);
    assert.match(page, /chartConnection\.isLive/);
    assert.match(page, /data-testid="crypto-chart-headline"/);
  });
});
