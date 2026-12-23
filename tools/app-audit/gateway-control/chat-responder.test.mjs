/** chat-responder 테스트 — 작업을 멈추지 않고 "실제 사실"로만 답하는지 확인. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildChatFacts, fallbackAnswer, answerQuestion, loadFreeChatProvider } from './chat-responder.mjs';

const summary = {
  state: 'RUNNING',
  stateLabel: '실행 중',
  task: { taskId: 'T-42', goal: 'AI 차트 재연결', model: 'deepseek-flash', phase: 'TEST' },
  processes: { taskPids: [{ pid: 501 }, { pid: 502 }], gateway: { pid: 400616 } },
  checkpoint: { found: true, phase: 'TEST', status: 'RUNNING', updatedAtIso: '2026-12-06T00:00:00Z', completedTasks: 3 },
  queue: { total: 97, open: 24, done: 64, blocked: 9 },
  stop: null,
};

test('buildChatFacts 는 실제 PID/단계/체크포인트만 뽑는다', () => {
  const facts = buildChatFacts({ summary, checkpoint: { taskId: 'T-42', phase: 'TEST' }, logTail: ['{"event":"CYCLE_RESULT"}'] });
  assert.equal(facts.state, 'RUNNING');
  assert.deepEqual(facts.pids, [501, 502]);
  assert.equal(facts.phase, 'TEST');
  assert.equal(facts.checkpoint.completed, 3);
  assert.equal(facts.checkpointTaskId, 'T-42');
});

test('fallbackAnswer 는 작업이 중단되지 않았음을 실제 상태로 설명한다', () => {
  const facts = buildChatFacts({ summary });
  const text = fallbackAnswer({ facts, question: '지금 어디까지 했어?' });
  assert.match(text, /계속 돌고 있습니다/);
  assert.match(text, /T-42/);
  assert.match(text, /pid 501|501, 502/);
  assert.match(text, /대화형 모델을 사용할 수 없어/);
});

test('모델 응답이 있으면 그 문장을 그대로 쓴다', async () => {
  const facts = buildChatFacts({ summary });
  const fakeFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ candidates: [{ content: { parts: [{ text: '지금 TEST 단계이며 PID 501/502 가 살아 있습니다.' }] } }] }),
  });
  const result = await answerQuestion({ question: '상태?', facts, apiKey: 'dummy', model: 'gemini-3.1-flash-lite', fetchImpl: fakeFetch });
  assert.equal(result.reason, 'MODEL_OK');
  assert.match(result.text, /TEST 단계/);
});

test('모델 호출이 실패해도 응답이 누락되지 않는다(fallback)', async () => {
  const facts = buildChatFacts({ summary });
  const failingFetch = async () => ({ ok: false, status: 503, json: async () => ({}) });
  const result = await answerQuestion({ question: '상태?', facts, apiKey: 'dummy', fetchImpl: failingFetch });
  assert.equal(result.ok, true);
  assert.equal(result.model, 'deterministic-fallback');
  assert.match(result.text, /GEMINI_HTTP_503|계속 돌고 있습니다/);
});

test('키가 없으면 결정론적 답변으로 즉시 응답한다', async () => {
  const facts = buildChatFacts({ summary });
  const result = await answerQuestion({ question: '상태?', facts, apiKey: null });
  assert.equal(result.reason, 'NO_API_KEY');
  assert.match(result.text, /실행 중/);
});

test('무료 Gemini 키는 env 파일에서 읽되 값은 노출하지 않는다', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gwctl-chat-'));
  const file = join(dir, 'providers.env');
  writeFileSync(file, 'GEMINI_API_KEY=abc123\nGEMINI_MODEL=gemini-3.1-flash-lite\n');
  const provider = loadFreeChatProvider({ path: file, env: {} });
  assert.equal(provider.apiKey, 'abc123');
  assert.equal(provider.model, 'gemini-3.1-flash-lite');
  assert.deepEqual(Object.keys(provider).sort(), ['apiKey', 'model']);
});
