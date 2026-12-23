/**
 * 타우릭 엔진 래퍼의 정책 계약 테스트.
 *
 * 네트워크를 쓰지 않는다. 검증 대상은 "무료 모델만", "유료 키 격리", "실패를 0건으로 꾸미지 않음" 이다.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AUTHORITY,
  DEFAULT_LIMITS,
  FORBIDDEN_CHILD_KEYS,
  TAURIC_AGENT_POLICY_VERSION,
  TauricAgentPolicyError,
  buildChildEnv,
  buildEngineConfig,
  engineModelRoute,
  evaluateQuota,
  nextQuotaState,
  parseJsonl,
  providerCanHostEngine,
  resolveModel,
} from './policy.mjs';

const KEY = 'test-key-0123456789';

test('무료 승인 목록에 없는 모델은 유료로 대체하지 않고 거부한다', () => {
  assert.throws(() => resolveModel('gemini', 'gemini-9-ultra'), /TAURIC_MODEL_NOT_APPROVED|not an approved/u);
  assert.throws(() => resolveModel('groq', 'llama-3.3-70b-versatile'), (error) => {
    assert.ok(error instanceof TauricAgentPolicyError);
    assert.equal(error.code, 'TAURIC_MODEL_NOT_APPROVED');
    return true;
  });
  assert.throws(() => resolveModel('deepseek', 'deepseek-flash'), /TAURIC_PROVIDER_NOT_APPROVED|not approved/u);
});

test('승인된 무료 모델만 통과하고 엔진 표기로 변환된다', () => {
  const gemini = resolveModel('gemini', null);
  assert.equal(gemini.provider, 'gemini');
  assert.equal(gemini.engineModel, `google/${gemini.model}`);
  const groq = resolveModel('groq', null);
  assert.equal(groq.engineModel, `openai-compatible/${groq.model}`);
  assert.equal(engineModelRoute('gemini', 'gemini-3.5-flash-lite'), 'google/gemini-3.5-flash-lite');
});

test('유료 제공자 키는 baseEnv 에 있어도 자식에게 넘어가지 않는다', () => {
  const baseEnv = {
    PATH: '/usr/bin',
    HOME: '/root',
    OPENAI_API_KEY: 'sk-paid',
    ANTHROPIC_API_KEY: 'sk-ant-paid',
    DEEPSEEK_API_KEY: 'sk-ds-paid',
    TAURIC_API_KEY: 'tauric-paid',
    OPENROUTER_API_KEY: 'or-paid',
  };
  const env = buildChildEnv(baseEnv, { provider: 'gemini', key: KEY, home: '/tmp/home' });
  for (const forbidden of FORBIDDEN_CHILD_KEYS) {
    assert.equal(env[forbidden], undefined, `${forbidden} must not reach the child`);
  }
  assert.equal(env.GEMINI_API_KEY, KEY);
  assert.equal(env.TRADINGAGENTS_SYNC, 'off');
  assert.equal(env.TRADINGAGENTS_HOME, '/tmp/home');
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HOME, '/tmp/home', 'HOME 은 엔진 전용 디렉터리로 격리된다(다른 스킬·자격증명을 읽지 않도록)');
});

test('groq 는 OpenAI 호환 주소와 모델 키로만 연결되고 Gemini 키는 넘기지 않는다', () => {
  const env = buildChildEnv({ PATH: '/usr/bin', GEMINI_API_KEY: 'gemini-key' }, { provider: 'groq', key: KEY, home: '/tmp/h' });
  assert.equal(env.TRADINGAGENTS_BASE_URL, 'https://api.groq.com/openai/v1');
  assert.equal(env.TRADINGAGENTS_MODEL_API_KEY, KEY);
  assert.equal(env.GEMINI_API_KEY, undefined);
  assert.match(env.TRADINGAGENTS_MODEL, /^openai-compatible\//u);
});

test('키가 없으면 실행하지 않는다', () => {
  assert.throws(() => buildChildEnv({ PATH: '/usr/bin' }, { provider: 'gemini', key: '', home: '/tmp/h' }), (error) => {
    assert.equal(error.code, 'TAURIC_KEY_MISSING');
    return true;
  });
});

test('엔진 설정은 sync 를 끄고 승인 모델만 쓴다', () => {
  const config = buildEngineConfig({ provider: 'gemini', model: 'gemini-3.5-flash-lite', contextWindow: 1_000_000, limits: DEFAULT_LIMITS });
  assert.equal(config.sync, 'off');
  assert.equal(config.model, 'google/gemini-3.5-flash-lite');
  assert.equal(config.providers.google.contextWindow, 1_000_000);
  assert.ok(config.limits.question.steps <= 10, '무료 등급에서는 스텝 상한을 낮게 잡는다');
});

test('정상 종료는 답변과 번호 출처로 정규화된다', () => {
  const stdout = [
    JSON.stringify({ event: { type: 'session.started', model: 'gemini-3.5-flash-lite' } }),
    JSON.stringify({ event: { type: 'tool.called', name: 'calc', label: 'mean(...)' } }),
    JSON.stringify({
      event: {
        type: 'turn.completed',
        answer: '0.38, 1.344 [e1]',
        sources: [{ n: 1, id: 'e1', tool: 'calc', label: 'mean(...)', source: 'computed' }],
        usage: { inputTokens: 100, outputTokens: 10 },
        durationMs: 2500,
      },
    }),
  ].join('\n');
  const parsed = parseJsonl(stdout);
  assert.equal(parsed.status, 'COMPLETED');
  assert.equal(parsed.answer, '0.38, 1.344 [e1]');
  assert.equal(parsed.sources.length, 1);
  assert.equal(parsed.tools[0].name, 'calc');
});

test('실패는 0건이 아니라 FAILED 로 남고 사유를 보존한다', () => {
  const parsed = parseJsonl(
    JSON.stringify({ event: { type: 'turn.failed', error: { kind: 'context', message: 'too long' } } }),
  );
  assert.equal(parsed.status, 'FAILED');
  assert.equal(parsed.answer, null, '실패를 빈 답변으로 꾸미지 않는다');
  assert.match(parsed.reason, /context:too long/u);
});

test('종료 이벤트가 없으면 NO_OUTCOME 이며 0건으로 처리하지 않는다', () => {
  const parsed = parseJsonl('{"event":{"type":"session.started","model":"m"}}\nnot-json-line\n');
  assert.equal(parsed.status, 'NO_OUTCOME');
  assert.equal(parsed.brokenLines, 1);
  assert.equal(parsed.reason, 'NO_TURN_TERMINAL_EVENT');
});

test('일일 쿼터는 상한에서 멈추고 이유를 남긴다', () => {
  const now = new Date('2026-12-07T02:00:00.000Z');
  const fresh = evaluateQuota(null, { now, limitPerDay: 2 });
  assert.equal(fresh.allowed, true);
  assert.equal(fresh.remaining, 2);
  const afterOne = nextQuotaState(fresh);
  const atLimit = evaluateQuota({ ...afterOne, count: 2 }, { now, limitPerDay: 2 });
  assert.equal(atLimit.allowed, false);
  assert.equal(atLimit.reason, 'TAURIC_DAILY_QUOTA_EXHAUSTED');
  const nextDay = evaluateQuota({ day: '2026-12-06', count: 9 }, { now, limitPerDay: 2 });
  assert.equal(nextDay.allowed, true, '날짜가 바뀌면 다시 센다');
});

test('권한 불변식: 주문 권한·숫자 권한·유료 폴백은 항상 없다', () => {  assert.equal(TAURIC_AGENT_POLICY_VERSION, 'tauric-agent-policy-v1');
  assert.equal(AUTHORITY.executionAuthority, 'NONE');
  assert.equal(AUTHORITY.orderAllowed, false);
  assert.equal(AUTHORITY.numericPerformanceAuthority, false);
  assert.equal(AUTHORITY.paidFallback, false);
});

test('무료 토큰 한도가 엔진 프롬프트보다 작은 제공자는 실행 전에 차단한다', () => {
  const gemini = providerCanHostEngine('gemini');
  assert.equal(gemini.allowed, true);
  assert.equal(gemini.budget, 1_000_000);
  // Groq 무료 등급은 분당 8,000 토큰이라 엔진 프롬프트(11,760)를 담지 못한다.
  const groq = providerCanHostEngine('groq');
  assert.equal(groq.allowed, false);
  assert.equal(groq.reason, 'TAURIC_PROVIDER_PROMPT_TOO_LARGE');
  assert.ok(groq.required > groq.budget, '실측 요청 토큰이 한도보다 커야 차단 근거가 성립한다');
  assert.equal(providerCanHostEngine('deepseek').allowed, false);
});
