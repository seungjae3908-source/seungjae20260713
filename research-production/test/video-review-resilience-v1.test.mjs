// P2-VIDEO-AI-REVIEW-RESILIENCE: Retry-After·영속 실패 격리·1건 체크포인트·무료 모델 고정.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  MAX_RETRY_AFTER_MS_V1,
  PROVIDER_FAILURE_TTL_MS_V1,
  assertFreeModelsOnlyV1,
  classifyProviderFailureV1,
  decideProviderCallV1,
  emptyCheckpointV1,
  emptyProviderHealthV1,
  markVideoDoneV1,
  nextPendingVideosV1,
  parseRetryAfterMsV1,
  providerStatusV1,
  recordProviderFailureV1,
  recordProviderSuccessV1,
  reviewSafetyBlockV1,
} from '../src/video-review-resilience-v1.mjs';

const NOW = Date.UTC(2026, 11, 9, 0, 0);

test('Retry-After 초/HTTP-date 를 해석하고 상한을 넘지 않는다', () => {
  assert.equal(parseRetryAfterMsV1('120', NOW), 120_000);
  assert.equal(parseRetryAfterMsV1(new Date(NOW + 90_000).toUTCString(), NOW), 90_000);
  assert.equal(parseRetryAfterMsV1('999999', NOW), MAX_RETRY_AFTER_MS_V1, '상한 6시간으로 자른다');
  assert.equal(parseRetryAfterMsV1('0', NOW), null);
  assert.equal(parseRetryAfterMsV1('not-a-date', NOW), null);
  assert.equal(parseRetryAfterMsV1(null, NOW), null);
  assert.equal(parseRetryAfterMsV1(new Date(NOW - 10_000).toUTCString(), NOW), null, '과거 시각은 무시');
});

test('실패 사유를 auth/rateLimit/server/network 로 분류한다', () => {
  assert.equal(classifyProviderFailureV1('GEMINI_HTTP_401'), 'auth');
  assert.equal(classifyProviderFailureV1('GEMINI_HTTP_403'), 'auth');
  assert.equal(classifyProviderFailureV1('GROQ_HTTP_429'), 'rateLimit');
  assert.equal(classifyProviderFailureV1('RESOURCE_EXHAUSTED'), 'rateLimit');
  assert.equal(classifyProviderFailureV1('GEMINI_HTTP_503'), 'server');
  assert.equal(classifyProviderFailureV1('GEMINI_ERROR_TypeError'), 'network');
});

test('401 은 6시간 영속 격리되고 그 전에는 호출하지 않는다(607회 무효 호출 방지)', () => {
  const health = recordProviderFailureV1({ health: emptyProviderHealthV1(), provider: 'gemini', reason: 'GEMINI_HTTP_401', nowMs: NOW });
  const status = providerStatusV1(health, 'gemini', NOW + 60_000);
  assert.equal(status.disabled, true);
  assert.equal(status.consecutiveFailures, 1);
  assert.equal(status.disabledUntilMs, NOW + PROVIDER_FAILURE_TTL_MS_V1.auth);

  const decision = decideProviderCallV1({ health, provider: 'gemini', nowMs: NOW + 60_000 });
  assert.equal(decision.action, 'SKIP_CYCLE');
  assert.equal(decision.reason, 'GEMINI_HTTP_401');
});

test('금지 시각이 지나면 다시 호출 가능해진다', () => {
  const health = recordProviderFailureV1({ health: emptyProviderHealthV1(), provider: 'groq', reason: 'GROQ_HTTP_429', retryAfterMs: 60_000, nowMs: NOW });
  assert.equal(decideProviderCallV1({ health, provider: 'groq', nowMs: NOW + 30_000 }).action, 'SKIP_CYCLE');
  assert.equal(decideProviderCallV1({ health, provider: 'groq', nowMs: NOW + 61_000 }).action, 'CALL');
});

test('Retry-After 가 있으면 기본 TTL 보다 우선하되 상한을 지킨다', () => {
  const short = recordProviderFailureV1({ health: emptyProviderHealthV1(), provider: 'groq', reason: 'GROQ_HTTP_429', retryAfterMs: 30_000, nowMs: NOW });
  assert.equal(providerStatusV1(short, 'groq', NOW).disabledUntilMs, NOW + 30_000);

  const huge = recordProviderFailureV1({ health: emptyProviderHealthV1(), provider: 'groq', reason: 'GROQ_HTTP_429', retryAfterMs: 48 * 3600_000, nowMs: NOW });
  assert.equal(providerStatusV1(huge, 'groq', NOW).disabledUntilMs, NOW + MAX_RETRY_AFTER_MS_V1);
});

test('연속 실패는 지수 백오프로 늘어나고, 기존 금지 시각을 줄이지 않는다', () => {
  let health = recordProviderFailureV1({ health: emptyProviderHealthV1(), provider: 'gemini', reason: 'GEMINI_HTTP_500', nowMs: NOW });
  const first = providerStatusV1(health, 'gemini', NOW).disabledUntilMs;
  health = recordProviderFailureV1({ health, provider: 'gemini', reason: 'GEMINI_HTTP_500', nowMs: NOW });
  const second = providerStatusV1(health, 'gemini', NOW).disabledUntilMs;
  assert.ok(second > first, '두 번째 실패는 더 길게 막는다');
  assert.equal(providerStatusV1(health, 'gemini', NOW).consecutiveFailures, 2);

  // 더 짧은 대기 요청이 들어와도 남은 금지 시간을 앞당기지 않는다.
  const shortened = recordProviderFailureV1({ health, provider: 'gemini', reason: 'GEMINI_HTTP_429', retryAfterMs: 1_000, nowMs: NOW });
  assert.equal(providerStatusV1(shortened, 'gemini', NOW).disabledUntilMs, second);
});

test('성공은 금지를 해제하고 연속 실패를 0으로 되돌린다', () => {
  const failed = recordProviderFailureV1({ health: emptyProviderHealthV1(), provider: 'gemini', reason: 'GEMINI_HTTP_401', nowMs: NOW });
  const recovered = recordProviderSuccessV1({ health: failed, provider: 'gemini', nowMs: NOW + 1000 });
  assert.equal(decideProviderCallV1({ health: recovered, provider: 'gemini', nowMs: NOW + 1000 }).action, 'CALL');
  assert.equal(providerStatusV1(recovered, 'gemini', NOW + 1000).consecutiveFailures, 0);
  assert.equal(providerStatusV1(recovered, 'gemini', NOW + 1000).reason, null);
});

test('1건 단위 체크포인트로 중단 지점부터 재개한다', () => {
  const videos = [{ videoId: 'a' }, { videoId: 'b' }, { videoId: 'c' }];
  let checkpoint = emptyCheckpointV1(NOW);
  checkpoint = markVideoDoneV1({ checkpoint, videoId: 'a', nowMs: NOW });
  checkpoint = markVideoDoneV1({ checkpoint, videoId: 'b', nowMs: NOW });
  const pending = nextPendingVideosV1({ videos, checkpoint });
  assert.deepEqual(pending.map((video) => video.videoId), ['c'], '이미 끝난 영상은 다시 하지 않는다');
  assert.equal(markVideoDoneV1({ checkpoint, videoId: 'c', nowMs: NOW }).doneIds.length, 3);
  assert.throws(() => markVideoDoneV1({ checkpoint, videoId: '  ' }), /VIDEO_ID_REQUIRED/u);
});

test('유료/미확인 모델 전환은 금지된다(무료 티어만)', () => {
  assert.equal(assertFreeModelsOnlyV1(['gemini-3.1-flash-lite', 'openai/gpt-oss-20b']), true);
  assert.throws(() => assertFreeModelsOnlyV1(['gpt-4o']), /PAID_FALLBACK_FORBIDDEN|PAID_OR_UNKNOWN_MODEL/u);
});

test('결과 안전 블록은 실거래/주문/유료 폴백을 항상 false 로 고정한다', () => {
  const safety = reviewSafetyBlockV1();
  assert.equal(safety.liveTrading, false);
  assert.equal(safety.orderAllowed, undefined);
  assert.equal(safety.executionAuthority, 'NONE');
  assert.equal(safety.paidFallback, false);
  assert.equal(safety.researchOnly, true);
});
