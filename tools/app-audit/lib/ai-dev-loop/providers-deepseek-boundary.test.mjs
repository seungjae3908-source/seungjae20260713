// P2-DEEPSEEK-INTEGRATION: DeepSeek 도입 경계를 고정한다.
// DeepSeek은 '패치 작성자'로만 쓰이고, 검토자(Gemini/Groq)와 역할이 섞이지 않는다.
// 유료 폴백(paidFallback)은 어떤 경우에도 열리지 않는다.
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createDeepSeekPatchProvider, createDualReviewer } from './providers.mjs';

const BASE_ENV = Object.freeze({
  DEEPSEEK_API_KEY: 'test-key-not-real',
  DEEPSEEK_MODEL: 'deepseek-flash',
  DEEPSEEK_BILLING_ACK: 'USER_FUNDED',
  AI_DEV_LOOP_DEEPSEEK_ENABLED: 'true',
});

function neverFetch() {
  const calls = [];
  const fetchImpl = async (...args) => { calls.push(args); throw new Error('NETWORK_MUST_NOT_BE_CALLED'); };
  return { fetchImpl, calls };
}

test('키가 없으면 사용 불가로 알리고 네트워크를 호출하지 않는다', async () => {
  const { fetchImpl, calls } = neverFetch();
  const provider = createDeepSeekPatchProvider({ env: { ...BASE_ENV, DEEPSEEK_API_KEY: '' }, fetchImpl });
  assert.equal(provider.available, false);
  assert.equal(provider.reason, 'DEEPSEEK_KEY_ABSENT');
  assert.equal(provider.paidFallbackAllowed, false);
  await assert.rejects(() => provider.proposePatch({ task: { id: 't' }, files: [] }), /DEEPSEEK_KEY_ABSENT/u);
  assert.equal(calls.length, 0);
});

test('승인되지 않은 모델은 거부한다(무료 대체/유료 모델 자동 선택 금지)', () => {
  const { fetchImpl } = neverFetch();
  const provider = createDeepSeekPatchProvider({ env: { ...BASE_ENV, DEEPSEEK_MODEL: 'deepseek-chat-pro' }, fetchImpl });
  assert.equal(provider.available, false);
  assert.equal(provider.reason, 'DEEPSEEK_MODEL_NOT_APPROVED');
});

test('사용자 충전 동의(DEEPSEEK_BILLING_ACK) 없이는 호출하지 않는다', () => {
  const { fetchImpl } = neverFetch();
  const provider = createDeepSeekPatchProvider({ env: { ...BASE_ENV, DEEPSEEK_BILLING_ACK: '' }, fetchImpl });
  assert.equal(provider.available, false);
  assert.equal(provider.reason, 'DEEPSEEK_BILLING_ACK_MISSING');
});

test('모든 게이트가 맞아도 명시적 승인 플래그가 없으면 대기 상태다', () => {
  const { fetchImpl } = neverFetch();
  const provider = createDeepSeekPatchProvider({ env: { ...BASE_ENV, AI_DEV_LOOP_DEEPSEEK_ENABLED: 'false' }, fetchImpl });
  assert.equal(provider.available, false);
  assert.equal(provider.reason, 'DEEPSEEK_NOT_ENABLED_REQUIRES_APPROVAL');
});

test('게이트를 모두 통과하면 패치 작성자로 동작하고 thinking 은 꺼서 보낸다', async () => {
  const bodies = [];
  const fetchImpl = async (url, init) => {
    bodies.push({ url, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [{
          finish_reason: 'stop',
          message: {
            content: JSON.stringify({
              rationale: 'adjust second line',
              diff: ['--- a/a.txt', '+++ b/a.txt', '@@ -1,2 +1,2 @@', ' line1', '-line2', '+line2 changed'].join('\n'),
            }),
          },
        }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }),
    };
  };
  const repoRoot = await mkdtemp(join(tmpdir(), 'ds-boundary-'));
  await writeFile(join(repoRoot, 'a.txt'), 'line1\nline2', 'utf8');
  const provider = createDeepSeekPatchProvider({ env: BASE_ENV, fetchImpl, repoRoot });
  assert.equal(provider.available, true);
  assert.equal(provider.reason, 'ENABLED');
  assert.equal(provider.tier, 'USER_FUNDED');

  const patch = await provider.proposePatch({
    task: { id: 'P2-DEEPSEEK-INTEGRATION', title: 'probe', acceptance: ['x'] },
    limits: { maxFilesPerTask: 1 },
    files: [{ path: 'a.txt', content: 'line1\nline2' }],
  });

  assert.equal(bodies.length, 1, '게이트 통과 시에만 1회 호출한다');
  assert.deepEqual(bodies[0].body.thinking, { type: 'disabled' }, 'flash 모델은 추론 토큰으로 출력이 비지 않도록 thinking 을 끈다');
  assert.equal(bodies[0].body.stream, false);
  assert.equal(patch.provider, 'deepseek');
  assert.equal(patch.contract, 'ai-dev-loop-patch-diff/v1');
  assert.equal(patch.tier, 'USER_FUNDED');
  assert.ok(patch.changedLines >= 1, '실제 적용된 변경 줄 수를 보고한다');
  assert.equal(patch.files[0].content, 'line1\nline2 changed', '모델 diff 가 디스크 기준으로 적용된다');
  assert.match(patch.baseHashes['a.txt'], /^[0-9a-f]{64}$/u, '적용 전 기준 해시를 남긴다');
});

test('교차검토는 Gemini/Groq 두 다리만 쓴다 — DeepSeek은 검토자가 아니다', async () => {
  const reviewer = createDualReviewer({ env: { GEMINI_API_KEY: '', GROQ_API_KEY: '', DEEPSEEK_API_KEY: 'test-key-not-real' }, fetchImpl: neverFetch().fetchImpl });
  const review = await reviewer.reReview({ task: { id: 't', title: 'x', acceptance: [] }, patch: { files: [] } });
  const legs = Object.keys(review).filter((key) => ['gemini', 'groq', 'deepseek'].includes(key));
  assert.deepEqual(legs.sort(), ['gemini', 'groq'], 'DeepSeek 다리가 검토에 끼면 안 된다');
  assert.equal(review.deepseek, undefined);
  assert.equal(review.gemini.ok, false);
  assert.equal(review.gemini.errorCode, 'GEMINI_KEY_ABSENT');
  assert.equal(review.groq.errorCode, 'GROQ_KEY_ABSENT');
});
