// RESEARCH_DUAL_AI_MODEL_POLICY_V1 — 교차검토 모델은 "무료 확인된" 모델만 사용한다.
//
// 배경(37차 감사 F9): research-dual-ai-verify.mjs 의 폴백 기본값이
//   gemini-2.5-flash / llama-3.3-70b-versatile
// 로 남아 있어 registry(data/ai-working-models.json: gemini-3.5-flash-lite / openai/gpt-oss-20b)
// 및 앱 기본값과 어긋났다. 또한 후보 목록에 gemini-2.0-flash 계열이 하드코딩되어 있었고,
// API 모델 목록 자동 탐색이 무료 확인 여부와 무관하게 임의 모델을 후보로 넣을 수 있었다.
//
// 원칙:
//   1) 기본값은 registry 와 동일한 무료 확인 모델을 쓴다.
//   2) 후보 목록은 승인된 무료 모델 allowlist 로만 구성한다(동적 탐색 결과도 필터링).
//   3) 승인되지 않은 모델이 설정되어 있으면 유료/미확인 모델로 대체하지 않고 fail-closed 한다.
import { readFileSync } from 'node:fs';

export const RESEARCH_DUAL_AI_MODEL_POLICY_V1 = 'RESEARCH_DUAL_AI_MODEL_POLICY_V1';

export const APPROVED_FREE_GEMINI_MODELS = Object.freeze([
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
]);

// qwen/qwen3.8-27b: 2026-12-24 무료 Groq 키로 HTTP 200 실측 확인 + registry FREE_CONFIRMED.
// openai/gpt-oss-20b: 2026-12-24 무료 Groq 키로 HTTP 200 실측 확인(연구 워커 env 기본값).
export const APPROVED_FREE_GROQ_MODELS = Object.freeze([
  'qwen/qwen3.8-27b',
  'openai/gpt-oss-20b',
]);

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_GROQ_MODEL = 'qwen/qwen3.8-27b';

const PAID_MODEL_MARKERS = /(^|[-_/])(pro|ultra|max|opus|sonnet|gpt-4|gpt-5|o1|o3)([-_/]|$)/iu;

/**
 * DeepSeek 는 무료 등급이 아니다. 사용자가 충전한 API 로 호출하는 "USER_FUNDED" 등급으로
 * 별도 승인한다. 이 등급은 자동 폴백 대상이 아니며, 호출에는 명시적
 * DEEPSEEK_BILLING_ACK=USER_FUNDED 동의가 필요하다(paidFallback=false 불변식 유지).
 */
export const APPROVED_USER_FUNDED_DEEPSEEK_MODELS = Object.freeze([
  'deepseek-flash',
]);

export const DEFAULT_DEEPSEEK_MODEL = 'deepseek-flash';

export const MODEL_TIERS_V1 = Object.freeze({
  gemini: 'FREE',
  groq: 'FREE',
  deepseek: 'USER_FUNDED',
});

export function isApprovedFreeModel(provider, model) {
  const name = String(model ?? '').trim();
  if (!name) return false;
  if (PAID_MODEL_MARKERS.test(name)) return false;
  if (provider === 'gemini') return APPROVED_FREE_GEMINI_MODELS.includes(name);
  if (provider === 'groq') return APPROVED_FREE_GROQ_MODELS.includes(name);
  return false;
}

/** 승인 등급 해석. 미승인/유료 마커 모델은 null(fail-closed). */
export function resolveModelTier(provider, model) {
  const name = String(model ?? '').trim();
  if (!name) return null;
  if (PAID_MODEL_MARKERS.test(name)) return null;
  if (isApprovedFreeModel(provider, name)) return MODEL_TIERS_V1[provider] ?? 'FREE';
  if (provider === 'deepseek' && APPROVED_USER_FUNDED_DEEPSEEK_MODELS.includes(name)) return 'USER_FUNDED';
  return null;
}

export function isApprovedModel(provider, model) {
  return resolveModelTier(provider, model) !== null;
}

function unique(values) {
  return Array.from(new Set(values.filter(Boolean)));
}

export function filterApprovedGeminiModels(models) {
  return unique(Array.isArray(models) ? models.map((model) => String(model ?? '').trim()) : [])
    .filter((model) => isApprovedFreeModel('gemini', model));
}

export function resolveDualAiModelPolicy({ env = process.env } = {}) {
  const configuredGemini = String(env.GEMINI_MODEL ?? '').trim() || DEFAULT_GEMINI_MODEL;
  const configuredGroq = String(env.GROQ_MODEL ?? '').trim() || DEFAULT_GROQ_MODEL;
  const requestedFallbacks = unique(String(env.GEMINI_FALLBACK_MODELS ?? '')
    .split(',')
    .map((value) => value.trim()));

  const geminiModelApproved = isApprovedFreeModel('gemini', configuredGemini);
  const groqModelApproved = isApprovedFreeModel('groq', configuredGroq);
  const approvedFallbacks = requestedFallbacks.filter((model) => isApprovedFreeModel('gemini', model));
  const rejectedFallbacks = requestedFallbacks.filter((model) => !isApprovedFreeModel('gemini', model));

  const geminiCandidates = geminiModelApproved
    ? unique([configuredGemini, ...approvedFallbacks, ...APPROVED_FREE_GEMINI_MODELS])
    : [];

  return Object.freeze({
    contract: RESEARCH_DUAL_AI_MODEL_POLICY_V1,
    geminiModel: configuredGemini,
    geminiModelApproved,
    groqModel: configuredGroq,
    groqModelApproved,
    geminiCandidates: Object.freeze(geminiCandidates),
    rejectedFallbacks: Object.freeze(rejectedFallbacks),
    approvedFreeGeminiModels: APPROVED_FREE_GEMINI_MODELS,
    approvedFreeGroqModels: APPROVED_FREE_GROQ_MODELS,
    paidFallback: false,
  });
}

// registry(data/ai-working-models.json) 와 정책 기본값의 드리프트를 읽기 전용으로 비교한다.
export function auditRegistryDrift({ registryPath, env = process.env } = {}) {
  const policy = resolveDualAiModelPolicy({ env });
  let registry = null;
  try {
    registry = JSON.parse(readFileSync(registryPath, 'utf8'));
  } catch {
    return Object.freeze({ registryReadable: false, drift: null, policy });
  }
  const registryGemini = String(registry?.providers?.gemini?.model ?? '').trim() || null;
  const registryGroq = String(registry?.providers?.groq?.model ?? '').trim() || null;
  const drift = [
    ...(registryGemini && registryGemini !== DEFAULT_GEMINI_MODEL
      ? [{ provider: 'gemini', registry: registryGemini, policyDefault: DEFAULT_GEMINI_MODEL }] : []),
    ...(registryGroq && registryGroq !== DEFAULT_GROQ_MODEL
      ? [{ provider: 'groq', registry: registryGroq, policyDefault: DEFAULT_GROQ_MODEL }] : []),
  ];
  return Object.freeze({
    registryReadable: true,
    registryGemini,
    registryGroq,
    drift,
    driftCount: drift.length,
    policy,
  });
}
