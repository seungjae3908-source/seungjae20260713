/**
 * TAURIC-AGENT-POLICY-V1
 *
 * Tauric Research `TradingAgents` 엔진을 우리 앱에 붙일 때의 정책 계층.
 *
 * 원칙:
 *  1) 무료 등급 모델만 사용한다. 승인 목록은 research-production 의 단일 정본에서 가져온다
 *     (정책을 두 곳에 적으면 조용히 갈라진다).
 *  2) 유료 제공자 키는 자식 프로세스 환경에서 "물리적으로 제거" 한다. 문서상
 *     "A key in the environment is used over a stored one" 이므로, 키가 있으면 조용히 그걸 쓴다.
 *     즉 정책 문구가 아니라 환경 격리로 막는다.
 *  3) paidFallback 은 항상 false. 대체 제공자로 넘어가지 않는다.
 *  4) 리서치 전용. executionAuthority='NONE', orderAllowed=false, numericPerformanceAuthority=false.
 */
import {
  APPROVED_FREE_GEMINI_MODELS,
  APPROVED_FREE_GROQ_MODELS,
} from '../../research-production/src/research-dual-ai-model-policy-v1.mjs';

export const TAURIC_AGENT_POLICY_VERSION = 'tauric-agent-policy-v1';

/** 무료 등급으로 승인된 모델만. 값은 정본 모듈에서 그대로 가져온다. */
export const APPROVED_MODELS = Object.freeze({
  gemini: Object.freeze([...APPROVED_FREE_GEMINI_MODELS]),
  groq: Object.freeze([...APPROVED_FREE_GROQ_MODELS]),
});

export const DEFAULT_MODEL = Object.freeze({
  gemini: APPROVED_FREE_GEMINI_MODELS[0],
  groq: APPROVED_FREE_GROQ_MODELS[0],
});

/** 엔진에 넘길 `provider/id`. Groq 은 OpenAI 호환이므로 openai-compatible 경로를 쓴다. */
export const GROQ_BASE_URL = 'https://api.groq.com/openai/v1';

/**
 * 절대 자식에게 넘기지 않는 키. 하나라도 넘어가면 무료 전용 정책이 무너진다.
 * GEMINI_API_KEY/GOOGLE_API_KEY/TRADINGAGENTS_MODEL_API_KEY 는 "그 제공자를 쓸 때만" 허용한다.
 */
export const FORBIDDEN_CHILD_KEYS = Object.freeze([
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'DEEPSEEK_API_KEY',
  'DEEPSEEK_BILLING_ACK',
  'OPENROUTER_API_KEY',
  'TAURIC_API_KEY',
]);

/** 자식에게 넘겨도 되는 비밀이 아닌 환경 변수. */
const PASSTHROUGH = Object.freeze(['PATH', 'HOME', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR', 'SYSTEMROOT']);

export class TauricAgentPolicyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'TauricAgentPolicyError';
    this.code = code;
  }
}

/**
 * 제공자별 "엔진을 돌릴 수 있는가" 실측 근거.
 *
 * 타우릭 엔진은 질문 1건에도 메인 에이전트 시스템 프롬프트 + 도구 스키마 + 에이전트/스킬 카탈로그를
 * 매 요청에 싣는다. 실측값(2026-12-07, HOME 격리 후):
 *   요청 토큰 ≈ 11,760
 * 따라서 분당 8,000 토큰인 Groq 무료 등급으로는 단일 요청조차 거부된다.
 * Groq 은 이 경로의 두뇌로 쓸 수 없고, 가벼운 교차검증(research-production)에만 쓴다.
 */
export const ENGINE_PROMPT_TOKENS = 11_760;

export const PROVIDER_TOKEN_BUDGET = Object.freeze({
  gemini: 1_000_000,
  groq: 8_000,
});

export function providerCanHostEngine(provider) {
  if (!Object.hasOwn(PROVIDER_TOKEN_BUDGET, provider)) {
    return { allowed: false, reason: 'TAURIC_PROVIDER_NOT_APPROVED', budget: null, required: ENGINE_PROMPT_TOKENS };
  }
  const budget = PROVIDER_TOKEN_BUDGET[provider];
  return {
    allowed: ENGINE_PROMPT_TOKENS <= budget,
    reason: ENGINE_PROMPT_TOKENS <= budget ? null : 'TAURIC_PROVIDER_PROMPT_TOO_LARGE',
    budget,
    required: ENGINE_PROMPT_TOKENS,
  };
}

/** 승인된 무료 모델만 통과. 승인 목록에 없으면 유료로 대체하지 않고 fail-closed. */
export function resolveModel(provider, model) {
  if (!Object.hasOwn(APPROVED_MODELS, provider)) {
    throw new TauricAgentPolicyError('TAURIC_PROVIDER_NOT_APPROVED', `provider not approved: ${provider}`);
  }
  const chosen = model ?? DEFAULT_MODEL[provider];
  if (!APPROVED_MODELS[provider].includes(chosen)) {
    throw new TauricAgentPolicyError(
      'TAURIC_MODEL_NOT_APPROVED',
      `model "${chosen}" is not an approved free model for ${provider}`,
    );
  }
  return { provider, model: chosen, engineModel: engineModelRoute(provider, chosen) };
}

/** 우리 모델 id → 타우릭 엔진이 이해하는 `provider/id` 표기. */
export function engineModelRoute(provider, model) {
  if (provider === 'gemini') return `google/${model}`;
  if (provider === 'groq') return `openai-compatible/${model}`;
  throw new TauricAgentPolicyError('TAURIC_PROVIDER_NOT_APPROVED', `provider not approved: ${provider}`);
}

/**
 * 자식 프로세스 환경을 만든다. 허용 목록에 있는 것만 남기고,
 * 사용하지 않는 제공자 키는 값이 있더라도 넘기지 않는다.
 */
export function buildChildEnv(baseEnv, { provider, key, home, extra = {} }) {
  if (!['gemini', 'groq'].includes(provider)) {
    throw new TauricAgentPolicyError('TAURIC_PROVIDER_NOT_APPROVED', `provider not approved: ${provider}`);
  }
  if (typeof key !== 'string' || key.length < 8) {
    throw new TauricAgentPolicyError('TAURIC_KEY_MISSING', `no API key supplied for ${provider}`);
  }
  const env = {};
  for (const name of PASSTHROUGH) {
    if (typeof baseEnv?.[name] === 'string') env[name] = baseEnv[name];
  }
  // 금지 키는 baseEnv 에 있더라도 절대 복사하지 않는다(위 루프가 PASSTHROUGH 만 옮기므로 자동 차단).
  for (const name of FORBIDDEN_CHILD_KEYS) {
    if (env[name] !== undefined) {
      throw new TauricAgentPolicyError('TAURIC_PAID_KEY_LEAKED', `forbidden key present: ${name}`);
    }
  }
  env.TRADINGAGENTS_HOME = home;
  env.TRADINGAGENTS_NO_UPDATE_CHECK = '1';
  env.TRADINGAGENTS_SYNC = 'off';
  // HOME 을 엔진 전용 디렉터리로 격리한다. 이유가 두 가지다:
  //  1) 보안 — 엔진이 /root 전체(~/.config, 자격증명)를 읽지 못하게 한다.
  //  2) 쿼터 — ~/.agents/skills 를 통째로 읽으면 프롬프트가 수만 토큰이 되어
  //     무료 등급(Groq 8k TPM)에서 요청이 거부된다. 스킬은 명시적으로 고를 때만 붙인다.
  env.HOME = home;
  if (provider === 'gemini') {
    env.GEMINI_API_KEY = key;
    env.TRADINGAGENTS_MODEL = engineModelRoute('gemini', APPROVED_MODELS.gemini[0]);
  } else {
    env.TRADINGAGENTS_BASE_URL = GROQ_BASE_URL;
    env.TRADINGAGENTS_MODEL_API_KEY = key;
    env.TRADINGAGENTS_MODEL = engineModelRoute('groq', APPROVED_MODELS.groq[0]);
  }
  return Object.freeze({ ...env, ...extra });
}

/** run 별 설정. 모델은 이 파일을 통해 해석하고, sync 는 끈다. */
export function buildEngineConfig({ provider, model, contextWindow, limits }) {
  const providerBlock = provider === 'gemini' ? { google: { contextWindow } } : { 'openai-compatible': { baseURL: GROQ_BASE_URL, contextWindow } };
  return {
    model: engineModelRoute(provider, model),
    providers: providerBlock,
    sync: 'off',
    limits,
  };
}

/** 무료 등급에서 한 질문이 쓸 수 있는 상한. 경량 모델 + 무료 쿼터 기준. */
export const DEFAULT_LIMITS = Object.freeze({
  question: Object.freeze({ time: '3m', steps: 10 }),
  subagentsPerQuestion: 2,
});

/** JSONL 을 읽어 답변·출처·사용량으로 정규화한다. 실패는 0건으로 꾸미지 않고 상태로 남긴다. */
export function parseJsonl(text) {
  const events = [];
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // 깨진 줄은 버리되 개수는 센다(조용히 사라지면 안 된다).
    }
  }
  const brokenLines = String(text ?? '').split('\n').filter((l) => l.trim()).length - events.length;
  let completed = null;
  let failed = null;
  let started = null;
  const tools = [];
  for (const envelope of events) {
    const event = envelope?.event ?? {};
    if (event.type === 'session.started') started = event;
    if (event.type === 'tool.called') tools.push({ name: event.name, label: event.label ?? null });
    if (event.type === 'turn.completed') completed = event;
    if (event.type === 'turn.failed') failed = event;
  }
  if (completed) {
    return {
      status: 'COMPLETED',
      answer: typeof completed.answer === 'string' ? completed.answer : null,
      sources: Array.isArray(completed.sources) ? completed.sources : [],
      usage: completed.usage ?? null,
      durationMs: typeof completed.durationMs === 'number' ? completed.durationMs : null,
      tools,
      brokenLines,
      model: started?.model ?? null,
      reason: null,
    };
  }
  if (failed) {
    return {
      status: 'FAILED',
      answer: null,
      sources: [],
      usage: null,
      durationMs: null,
      tools,
      brokenLines,
      model: started?.model ?? null,
      reason: failed.error?.kind ? `${failed.error.kind}:${failed.error.message ?? ''}` : 'TURN_FAILED',
    };
  }
  return {
    status: 'NO_OUTCOME',
    answer: null,
    sources: [],
    usage: null,
    durationMs: null,
    tools,
    brokenLines,
    model: started?.model ?? null,
    reason: 'NO_TURN_TERMINAL_EVENT',
  };
}

/** 하루 호출 상한. 무료 쿼터를 우리 쪽에서 먼저 소진하지 않기 위한 장치. */
export function evaluateQuota(state, { now = new Date(), limitPerDay = 20 } = {}) {
  const day = now.toISOString().slice(0, 10);
  const used = state?.day === day && Number.isFinite(state?.count) ? state.count : 0;
  return {
    day,
    used,
    limitPerDay,
    allowed: used < limitPerDay,
    remaining: Math.max(0, limitPerDay - used),
    reason: used < limitPerDay ? null : 'TAURIC_DAILY_QUOTA_EXHAUSTED',
  };
}

export function nextQuotaState(quota) {
  return { day: quota.day, count: quota.used + 1 };
}

export const AUTHORITY = Object.freeze({
  executionAuthority: 'NONE',
  orderAllowed: false,
  numericPerformanceAuthority: false,
  paidFallback: false,
  researchProposalOnly: true,
});
