/**
 * 유료 AI 최후 폴백(대표 지시 2026-12-20) — 무료 제공자가 전부 소진·쿨다운일 때만 DeepSeek 유료 API를 호출한다.
 *
 * 동작:
 *  - 무료 우선: 파이프라인·청산 AI 체인의 앞쪽 무료 제공자(gemini/groq/openrouter/cloudflare)가 하나라도 성공하면 이 함수는 호출되지 않는다.
 *  - 자동 복귀: 무료 제공자의 쿨다운이 풀리면(일일 한도 리셋 포함) 다음 호출부터 무료가 다시 1순위로 쓰인다.
 *    유료는 항상 체인의 마지막에서만 시도된다.
 *  - 안전장치: 유료 일일 상한(WEB_GRID_PAID_DAILY_MAX_CALLS, 기본 300회/UTC일), 하드 스위치(FUTURES_WEB_GRID_PAID_FALLBACK=false),
 *    잔액·인증 오류(HTTP 401/402/403) 시 12시간 쿨다운, 없는 모델(404) 24시간 쿨다운,
 *    호출 1건마다 ai_usage.json(byProvider.deepseek)에 기록 + 성공 시 로그 1줄.
 *  - 키 미설정(DEEPSEEK_API_KEY 없음)이면 항상 PAID_KEY_MISSING — 유료 없이 기존 무료 동작 그대로.
 */
import { loadWebGridAiCooldown, saveWebGridAiCooldown, webGridAiCooldown } from './futures-web-grid-ai-cooldown';
import { readWebGridAiUsage, recordWebGridAiAttempt } from './futures-web-grid-ai-usage';

export const PAID_FALLBACK_DEFAULT_MODEL = 'deepseek-flash';
export const PAID_FALLBACK_DEFAULT_DAILY_MAX = 300;

export type PaidAiFallbackResult =
  | { ok: true; text: string; provider: string }
  | { ok: false; error: string; timedOut?: boolean; rateLimited?: boolean };

/** 응답 스트림이 멈춰 AbortController 가 무시돼도 호출이 영구 대기하지 않도록 하드 타임아웃을 건다. */
function withPaidHardTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; resolve(fallback); } }, ms);
    promise.then(
      (value) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } },
      () => { if (!settled) { settled = true; clearTimeout(timer); resolve(fallback); } },
    );
  });
}

function paidModel(env: NodeJS.ProcessEnv): string {
  return env.DEEPSEEK_MODEL?.trim() || PAID_FALLBACK_DEFAULT_MODEL;
}

function paidDailyMax(env: NodeJS.ProcessEnv): number {
  const parsed = Number(env.WEB_GRID_PAID_DAILY_MAX_CALLS);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : PAID_FALLBACK_DEFAULT_DAILY_MAX;
}

/** 오늘(UTC) 유료 호출 시도 수 — ai_usage.json byProvider.deepseek 기준(성공+실패). */
export function paidAiFallbackDailyUsed(nowMs: number = Date.now()): number {
  const usage = readWebGridAiUsage(nowMs);
  const row = usage.byProvider.deepseek;
  return (row?.ok ?? 0) + (row?.fail ?? 0);
}

export function paidAiFallbackStatus(env: NodeJS.ProcessEnv = process.env, nowMs: number = Date.now()): {
  configured: boolean; enabled: boolean; model: string; dailyMax: number; dailyUsed: number; remaining: number; cooling: boolean;
} {
  loadWebGridAiCooldown();
  const model = paidModel(env);
  const dailyMax = paidDailyMax(env);
  const dailyUsed = paidAiFallbackDailyUsed(nowMs);
  return {
    configured: Boolean(env.DEEPSEEK_API_KEY?.trim()),
    enabled: env.FUTURES_WEB_GRID_PAID_FALLBACK !== 'false',
    model,
    dailyMax,
    dailyUsed,
    remaining: Math.max(0, dailyMax - dailyUsed),
    cooling: (webGridAiCooldown.get('deepseek') ?? 0) > nowMs || (webGridAiCooldown.get(`deepseek:${model}`) ?? 0) > nowMs,
  };
}

export async function callPaidAiFallback(input: {
  agent?: string | null;
  system: string;
  user: string;
  maxTokens: number;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  nowMs?: number;
}): Promise<PaidAiFallbackResult> {
  const env = input.env ?? process.env;
  const fetchImpl = input.fetchImpl ?? fetch;
  const key = env.DEEPSEEK_API_KEY?.trim() ?? '';
  if (!key) return { ok: false, error: 'PAID_KEY_MISSING' };
  if (env.FUTURES_WEB_GRID_PAID_FALLBACK === 'false') return { ok: false, error: 'PAID_FALLBACK_DISABLED' };
  loadWebGridAiCooldown();
  const model = paidModel(env);
  const modelKey = `deepseek:${model}`;
  const cooling = (mapKey: string) => (webGridAiCooldown.get(mapKey) ?? 0) > Date.now();
  if (cooling('deepseek') || cooling(modelKey)) return { ok: false, error: 'PAID_COOLDOWN' };
  if (paidAiFallbackDailyUsed(input.nowMs) >= paidDailyMax(env)) return { ok: false, error: 'PAID_DAILY_LIMIT' };
  const base = (env.DEEPSEEK_BASE_URL?.trim() || 'https://api.deepseek.com').replace(/\/+$/, '');
  const timeoutMs = input.timeoutMs ?? 12_000;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  const coolDown = (ms: number) => {
    webGridAiCooldown.set('deepseek', Date.now() + Math.min(ms, 60_000));
    webGridAiCooldown.set(modelKey, Date.now() + ms);
    saveWebGridAiCooldown();
  };
  try {
    const body: Record<string, unknown> = {
      model,
      temperature: 0.2,
      max_tokens: input.maxTokens,
      messages: [{ role: 'system', content: input.system }, { role: 'user', content: input.user }],
    };
    // deepseek-reasoner 계열은 response_format 미지원 → 기본 chat 모델에만 JSON 모드 강제.
    if (!model.includes('reasoner')) body.response_format = { type: 'json_object' };
    const hardMs = timeoutMs + 500;
    const response = await withPaidHardTimeout(fetchImpl(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: controller.signal,
    }), hardMs, null);
    if (!response) {
      timedOut = true;
      recordWebGridAiAttempt('deepseek', false);
      coolDown(2 * 60_000);
      return { ok: false, error: 'TIMEOUT', timedOut: true };
    }
    if (response.status === 429) {
      const detail = await withPaidHardTimeout(response.text().catch(() => ''), hardMs, '');
      const daily = /per day|RPD|per-day|daily/i.test(detail);
      recordWebGridAiAttempt('deepseek', false);
      coolDown(daily ? 15 * 60_000 : 2 * 60_000);
      return { ok: false, error: daily ? 'RATE_LIMITED_DAILY' : 'RATE_LIMITED', rateLimited: true };
    }
    if (response.status === 401 || response.status === 402 || response.status === 403) {
      // 잔액 부족·키 오류 — 12시간 쉬고 다시 확인한다(과금 오류 반복 방지).
      recordWebGridAiAttempt('deepseek', false);
      coolDown(12 * 60 * 60_000);
      return { ok: false, error: `HTTP_${response.status}` };
    }
    if (response.status === 404) {
      recordWebGridAiAttempt('deepseek', false);
      coolDown(24 * 60 * 60_000);
      return { ok: false, error: 'HTTP_404' };
    }
    if (!response.ok) {
      recordWebGridAiAttempt('deepseek', false);
      if (response.status >= 500) coolDown(60_000);
      return { ok: false, error: `HTTP_${response.status}` };
    }
    const payload = await withPaidHardTimeout(
      response.json() as Promise<{ choices?: Array<{ message?: { content?: unknown } }> }>,
      hardMs, null,
    );
    if (!payload) {
      timedOut = true;
      recordWebGridAiAttempt('deepseek', false);
      coolDown(2 * 60_000);
      return { ok: false, error: 'TIMEOUT', timedOut: true };
    }
    const text = payload?.choices?.[0]?.message?.content;
    if (typeof text !== 'string' || !text.trim()) {
      recordWebGridAiAttempt('deepseek', false);
      return { ok: false, error: 'EMPTY_RESPONSE' };
    }
    if (webGridAiCooldown.delete('deepseek') || webGridAiCooldown.delete(modelKey)) saveWebGridAiCooldown();
    recordWebGridAiAttempt('deepseek', true);
    console.log('[futures-web-grid] paid-ai-fallback', JSON.stringify({
      provider: modelKey, agent: input.agent ?? null,
      dailyPaidCalls: paidAiFallbackDailyUsed(), dailyPaidMax: paidDailyMax(env),
    }));
    return { ok: true, text, provider: modelKey };
  } catch {
    recordWebGridAiAttempt('deepseek', false);
    if (timedOut) coolDown(2 * 60_000);
    return { ok: false, error: timedOut ? 'TIMEOUT' : 'NETWORK_ERROR', timedOut };
  } finally {
    clearTimeout(timer);
  }
}
