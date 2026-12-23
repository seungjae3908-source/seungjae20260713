/**
 * 코인선물 거미줄 — AI 포지션 관리 판단(단일 호출).
 *
 * 13명 파이프라인은 진입 방향 판정에 쓰고, 보유 중 추가칸/청산 판단은
 * 이 가벼운 단일 AI 호출이 5분마다 담당한다(무료 API 쿼터 보호).
 * 제공자 체인: OpenRouter → Groq → Gemini. 모두 실패하면 null(규칙으로 대체하지 않고 보류).
 */
import { loadWebGridAiCooldown, saveWebGridAiCooldown, webGridAiCooldown } from './futures-web-grid-ai-cooldown';
import { recordWebGridAiAttempt } from './futures-web-grid-ai-usage';
import { callPaidAiFallback } from './futures-web-grid-paid-ai-fallback';

export type WebGridAiSide = 'long' | 'short';
export type WebGridAiAction = 'ADD' | 'HOLD' | 'CLOSE';

export type WebGridAiDecision = {
  side: WebGridAiSide;
  action: WebGridAiAction;
  confidence: number;
  reason: string;
  atMs: number;
  source: string;
  /** 가드레일이 CLOSE를 HOLD로 강등했을 때의 원래 판단과 사유(근거 없는 AI 손절 방지). */
  downgradedFrom?: 'CLOSE' | null;
  guard?: string | null;
};

export const WEB_GRID_AI_DECISION_TTL_MS = 10 * 60_000;
/** OpenRouter 무료(가격 0) 모델 회전 목록 — 2026-12-20 /models 실측. 유료 모델은 넣지 않는다. */
// 2026-12-20 실측 Cloudflare Workers AI(무료 1만 neurons/일) — @cf 모델 3종 정상 응답 확인.
export const WEB_GRID_CLOUDFLARE_MODELS: readonly string[] = [
  '@cf/meta/llama-3.1-8b-instruct',
  '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
  '@cf/mistralai/mistral-small-3.1-24b-instruct',
];
export const WEB_GRID_OPENROUTER_MODELS: readonly string[] = [
  'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free',
  'z-ai/glm-5.3:free',
  'google/gemma-4-31b-it:free',
  'google/gemma-4-26b-a4b-it:free',
  'nvidia/nemotron-3.5-lightning:free',
  'nvidia/nemotron-3-ultra-550b-a55b:free',
  'recursive/flint-v1.1:free',
  'prime-intellect/intellect-4:free',
  'openrouter/free',
];

// 한도 초과(429)·없는 모델(404)을 확인한 프로바이더/모델은 잠시 건너뛴다.
// 13인 파이프라인과 같은 쿨다운 맵을 공유한다(한쪽 성공/실패가 다른 쪽에 즉시 반영).
const aiProviderCooldown = webGridAiCooldown;
function setAiCooldown(key: string, untilMs: number) { aiProviderCooldown.set(key, untilMs); saveWebGridAiCooldown(); }
function clearAiCooldown(key: string) { if (aiProviderCooldown.delete(key)) saveWebGridAiCooldown(); }
loadWebGridAiCooldown();

type AttemptResult = { ok: true; text: string; provider: string } | { ok: false; error: string };

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function parseJsonLoose(text: string): unknown {
  const trimmed = text.trim().replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
  try { return JSON.parse(trimmed); } catch { /* 다음 시도 */ }
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(trimmed.slice(start, end + 1)); } catch { return null; }
  }
  return null;
}

function rateLimitCooldownMs(error: string): number {
  // 일일 한도(RATE_LIMITED_DAILY)도 다른 모델·제공자가 살아 있을 수 있으므로
  // 하루 종일 잠그지 않고 15분 뒤 재확인한다(파이프라인 쿨다운과 동일 정책).
  if (error === 'RATE_LIMITED_DAILY') return 15 * 60_000;
  return 2 * 60_000;
}

function attemptFetch(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs: number,
): Promise<{ ok: true; json: unknown } | { ok: false; error: string }> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  return (async () => {
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (response.status === 429) {
        const detail = await response.text().catch(() => '');
        const daily = /per day|RPD|free-models-per-day|per-day/i.test(detail);
        return { ok: false as const, error: daily ? 'RATE_LIMITED_DAILY' : 'RATE_LIMITED' };
      }
      if (!response.ok) return { ok: false as const, error: `HTTP_${response.status}` };
      return { ok: true as const, json: await response.json() };
    } catch {
      return { ok: false as const, error: timedOut ? 'TIMEOUT' : 'NETWORK_ERROR' };
    } finally {
      clearTimeout(timer);
    }
  })();
}

function extractText(provider: 'openrouter' | 'groq' | 'gemini' | 'cloudflare', json: unknown): string {
  const rawPayload = asRecord(json);
  if (!rawPayload) return '';
  // Cloudflare Workers AI 는 OpenAI 형식을 { result: { choices: [...] } } 로 감싸 반환한다.
  const payload = (Array.isArray(rawPayload.candidates) || Array.isArray(rawPayload.choices))
    ? rawPayload
    : (asRecord(rawPayload.result) ?? rawPayload);
  if (provider === 'gemini') {
    const candidates = Array.isArray(payload.candidates) ? payload.candidates as unknown[] : [];
    const content = asRecord(asRecord(candidates[0])?.content);
    const parts = Array.isArray(content?.parts) ? content.parts as unknown[] : [];
    return parts.map((part) => String(asRecord(part)?.text ?? '')).join('');
  }
  const choices = Array.isArray(payload.choices) ? payload.choices as unknown[] : [];
  const message = asRecord(asRecord(choices[0])?.message);
  return typeof message?.content === 'string' ? message.content : '';
}

/** 제공자 체인 호출 — OpenRouter(무료 모델) → Groq → Gemini. */
export async function callWebGridAi(input: {
  system: string;
  user: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<AttemptResult> {
  const env = input.env ?? process.env;
  const fetchImpl = input.fetchImpl ?? fetch;
  const timeoutMs = input.timeoutMs ?? 12_000;
  const maxTokens = 400;
  const errors: string[] = [];
  // 일시적 장애(타임아웃·5xx·네트워크)는 짧게 쉬었다 1회 재시도한다(429 는 재시도 안 함).
  const withRetry = async (run: () => Promise<{ ok: true; json: unknown } | { ok: false; error: string }>) => {
    let res = await run();
    if (res.ok || res.error === 'RATE_LIMITED' || res.error === 'RATE_LIMITED_DAILY' || res.error === 'HTTP_401' || res.error === 'HTTP_400') return res;
    await new Promise((resolve) => setTimeout(resolve, 600));
    res = await run();
    return res;
  };

  const geminiKey = env.GEMINI_API_KEY?.trim() ?? '';
  // gemini-3.5-flash-lite 는 쿼터 소진(429). 정상 동작하는 모델을 순서대로 시도한다.
  const geminiModels: string[] = [];
  const configuredGemini = env.GEMINI_MODEL?.trim();
  if (configuredGemini) geminiModels.push(configuredGemini);
  // 2026-12-20 실측: 2.5-flash-lite·2.5-flash 는 신규 키에 404(제공 종료) → 제외. 파이프라인과 같은 목록 유지.
  // 2026-12-22: 연구 서버(활성화 검증·AI 리뷰)가 고정으로 쓰는 gemini-3.1-flash-lite 는 무료 일일 한도(500)를
  // 뺏기지 않도록 거미줄 AI 회전 목록의 맨 뒤로 보낸다(다른 모델이 모두 막혔을 때만 사용).
  for (const candidate of ['gemini-3-flash-preview', 'gemini-3.5-flash-lite', 'gemini-3.5-flash', 'gemini-3.6-flash', 'gemini-3.7-flash', 'gemini-3.8-flash', 'gemini-3.1-flash-lite-preview', 'gemini-flash-lite-latest', 'gemini-flash-latest', 'gemini-3.1-flash-lite']) {
    if (!geminiModels.includes(candidate)) geminiModels.push(candidate);
  }
  const nowMs = Date.now();
  if (geminiKey && !((aiProviderCooldown.get('gemini') ?? 0) > nowMs)) {
    for (const geminiModel of geminiModels) {
      if ((aiProviderCooldown.get(`gemini:${geminiModel}`) ?? 0) > nowMs) continue;
      const res = await withRetry(() => attemptFetch(fetchImpl,
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(geminiModel)}:generateContent`,
        { 'x-goog-api-key': geminiKey },
        {
          systemInstruction: { parts: [{ text: input.system }] },
          contents: [{ role: 'user', parts: [{ text: input.user }] }],
          generationConfig: { maxOutputTokens: maxTokens, temperature: 0.2, responseMimeType: 'application/json' },
        }, timeoutMs));
      if (res.ok) {
        const text = extractText('gemini', res.json);
        if (text.trim()) { clearAiCooldown(`gemini:${geminiModel}`); recordWebGridAiAttempt('gemini', true); return { ok: true, text, provider: `gemini:${geminiModel}` }; }
        errors.push('gemini:EMPTY');
      } else {
        errors.push(`gemini:${res.error}`);
        const transientGemini = res.error === 'HTTP_503' || res.error === 'HTTP_500' || res.error === 'HTTP_502'
          || res.error === 'HTTP_504' || res.error === 'HTTP_529' || res.error === 'TIMEOUT' || res.error === 'NETWORK_ERROR';
        setAiCooldown(`gemini:${geminiModel}`, Date.now() + (res.error.startsWith('RATE_LIMITED')
          ? rateLimitCooldownMs(res.error)
          : transientGemini ? 60_000
            : res.error === 'HTTP_404' ? 24 * 60 * 60_000 : 10 * 60_000));
      }
    }
    if (geminiModels.every((model) => (aiProviderCooldown.get(`gemini:${model}`) ?? 0) > Date.now())) {
      setAiCooldown('gemini', Date.now() + 30_000);
    }
  }

  const groqKey = env.GROQ_API_KEY?.trim() ?? '';
  // 같은 키로도 모델별 무료 한도가 다르다. 설정 모델이 막히면 다른 무료 모델을 순서대로 시도한다.
  const groqModels: string[] = [];
  const configuredGroq = env.GROQ_MODEL?.trim();
  if (configuredGroq) groqModels.push(configuredGroq);
  // 2026-12-19 실측 Groq /models 기준 실제 제공 모델만 넣는다(없는 모델은 HTTP_404).
  // 2026-12-22: 연구 서버가 고정으로 쓰는 openai/gpt-oss-20b(RPD 100)는 거미줄 AI 회전 목록의 맨 뒤로 보낸다.
  for (const candidate of ['openai/gpt-oss-120b', 'openai/gpt-oss-safeguard-20b', 'qwen/qwen3.8-27b', 'allam-2-7b', 'openai/gpt-oss-20b']) {
    if (!groqModels.includes(candidate)) groqModels.push(candidate);
  }
  if (groqKey && !((aiProviderCooldown.get('groq') ?? 0) > nowMs)) {
    for (const groqModel of groqModels) {
      if ((aiProviderCooldown.get(`groq:${groqModel}`) ?? 0) > nowMs) continue;
      const res = await withRetry(() => attemptFetch(fetchImpl, 'https://api.groq.com/openai/v1/chat/completions',
        { authorization: `Bearer ${groqKey}` },
        {
          model: groqModel, temperature: 0.2, max_tokens: maxTokens,
          // gpt-oss 계열은 response_format=json_object 를 주면 JSON 검증 오류를 낸다.
          ...(groqModel.includes('gpt-oss') ? {} : { response_format: { type: 'json_object' } }),
          messages: [{ role: 'system', content: input.system }, { role: 'user', content: input.user }],
        }, timeoutMs));
      if (res.ok) {
        const text = extractText('groq', res.json);
        if (text.trim()) { clearAiCooldown(`groq:${groqModel}`); recordWebGridAiAttempt('groq', true); return { ok: true, text, provider: `groq:${groqModel}` }; }
        errors.push('groq:EMPTY');
      } else {
        errors.push(`groq:${res.error}`);
        if (res.error === 'RATE_LIMITED' || res.error === 'RATE_LIMITED_DAILY') {
          // 분당 한도는 2분, 일일 한도(RPD)는 다음 UTC 자정까지 건너뛴다.
          setAiCooldown(`groq:${groqModel}`, Date.now() + rateLimitCooldownMs(res.error));
          continue;
        }
        // 400/404 는 그 모델만의 문제(JSON 모드·모델명)이므로 다음 모델을 시도한다.
        if (res.error === 'HTTP_400' || res.error === 'HTTP_404') continue;
        break;
      }
    }
    if (groqModels.every((model) => (aiProviderCooldown.get(`groq:${model}`) ?? 0) > Date.now())) {
      setAiCooldown('groq', Date.now() + 30_000);
    }
  }

  const openRouterKey = env.OPENROUTER_API_KEY?.trim() ?? '';
  // 무료 모델은 모델별 한도·가용성이 달라, 막힌 모델은 다음 무료 모델로 넘어간다(2026-12-20 실측 목록).
  const openRouterModels: string[] = [];
  const configuredOpenRouter = env.OPENROUTER_MODEL?.trim();
  if (configuredOpenRouter) openRouterModels.push(configuredOpenRouter);
  for (const candidate of WEB_GRID_OPENROUTER_MODELS) {
    if (!openRouterModels.includes(candidate)) openRouterModels.push(candidate);
  }
  if (openRouterKey && !((aiProviderCooldown.get('openrouter') ?? 0) > nowMs)) {
    for (const openRouterModel of openRouterModels) {
      if ((aiProviderCooldown.get(`openrouter:${openRouterModel}`) ?? 0) > nowMs) continue;
      const res = await withRetry(() => attemptFetch(fetchImpl, 'https://openrouter.ai/api/v1/chat/completions',
        { authorization: `Bearer ${openRouterKey}` },
        {
          model: openRouterModel, temperature: 0.2, max_tokens: maxTokens,
          messages: [{ role: 'system', content: input.system }, { role: 'user', content: input.user }],
        }, timeoutMs));
      if (res.ok) {
        const text = extractText('openrouter', res.json);
        if (text.trim()) { clearAiCooldown(`openrouter:${openRouterModel}`); recordWebGridAiAttempt('openrouter', true); return { ok: true, text, provider: `openrouter:${openRouterModel}` }; }
        errors.push('openrouter:EMPTY');
      } else {
        errors.push(`openrouter:${res.error}`);
        if (res.error === 'RATE_LIMITED' || res.error === 'RATE_LIMITED_DAILY') {
          setAiCooldown(`openrouter:${openRouterModel}`, nowMs + rateLimitCooldownMs(res.error));
          continue;
        }
        // 400/404 는 그 모델만의 문제(모델명·형식)이므로 다음 모델을 시도한다.
        if (res.error === 'HTTP_400' || res.error === 'HTTP_404') continue;
        break;
      }
    }
    if (openRouterModels.every((model) => (aiProviderCooldown.get(`openrouter:${model}`) ?? 0) > Date.now())) {
      setAiCooldown('openrouter', Date.now() + 30_000);
    }
  }

  const cloudflareToken = env.CLOUDFLARE_API_TOKEN?.trim() ?? '';
  const cloudflareAccount = env.CLOUDFLARE_ACCOUNT_ID?.trim() ?? '';
  const cloudflareModels: string[] = [];
  const configuredCloudflare = env.CLOUDFLARE_MODEL?.trim();
  if (configuredCloudflare) cloudflareModels.push(configuredCloudflare);
  for (const candidate of WEB_GRID_CLOUDFLARE_MODELS) {
    if (!cloudflareModels.includes(candidate)) cloudflareModels.push(candidate);
  }
  if (cloudflareToken && cloudflareAccount && !((aiProviderCooldown.get('cloudflare') ?? 0) > nowMs)) {
    for (const cloudflareModel of cloudflareModels) {
      if ((aiProviderCooldown.get(`cloudflare:${cloudflareModel}`) ?? 0) > nowMs) continue;
      const res = await withRetry(() => attemptFetch(fetchImpl,
        `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cloudflareAccount)}/ai/run/${cloudflareModel}`,
        { authorization: `Bearer ${cloudflareToken}` },
        {
          model: cloudflareModel, temperature: 0.2, max_tokens: maxTokens,
          messages: [{ role: 'system', content: input.system }, { role: 'user', content: input.user }],
        }, timeoutMs));
      if (res.ok) {
        const text = extractText('cloudflare', res.json);
        if (text.trim()) { clearAiCooldown(`cloudflare:${cloudflareModel}`); recordWebGridAiAttempt('cloudflare', true); return { ok: true, text, provider: `cloudflare:${cloudflareModel}` }; }
        errors.push('cloudflare:EMPTY');
      } else {
        errors.push(`cloudflare:${res.error}`);
        if (res.error === 'RATE_LIMITED' || res.error === 'RATE_LIMITED_DAILY') {
          setAiCooldown(`cloudflare:${cloudflareModel}`, Date.now() + rateLimitCooldownMs(res.error));
          continue;
        }
        if (res.error === 'HTTP_400' || res.error === 'HTTP_404') continue;
        break;
      }
    }
    if (cloudflareModels.every((model) => (aiProviderCooldown.get(`cloudflare:${model}`) ?? 0) > Date.now())) {
      setAiCooldown('cloudflare', Date.now() + 30_000);
    }
  }

  // 유료 최후 폴백 — 무료 제공자가 전부 실패·쿨다운일 때만. 무료가 풀리면 다음 호출부터 자동으로 무료 우선 복귀.
  {
    const paid = await callPaidAiFallback({
      agent: 'ai_manage', system: input.system, user: input.user, maxTokens, timeoutMs, fetchImpl, env,
    });
    if (paid.ok) return { ok: true, text: paid.text, provider: paid.provider };
    if (paid.error !== 'PAID_KEY_MISSING') errors.push(`deepseek:${paid.error}`);
  }

  if (errors.length > 0) console.warn('[web-grid-ai] all providers failed', errors.join(','));
  // 호출 시도조차 못 한 경우(모든 제공자 쿨다운 등)를 키 미설정과 구분해 원인을 로그로 남긴다.
  if (errors.length === 0) {
    const cooling = [...aiProviderCooldown.entries()].filter(([, until]) => until > Date.now()).map(([key]) => key);
    if (cooling.length > 0) console.warn('[web-grid-ai] all providers cooling', cooling.slice(0, 8).join(','));
  }
  recordWebGridAiAttempt('failed', false);
  const coolingNow = errors.length === 0
    ? [...aiProviderCooldown.entries()].filter(([, until]) => until > Date.now()).map(([key]) => key)
    : [];
  return {
    ok: false,
    error: errors.length > 0
      ? errors.join(',')
      : coolingNow.length > 0 ? `PROVIDERS_COOLING(${coolingNow.slice(0, 4).join(',')})` : 'AI_KEYS_NOT_CONFIGURED',
  };
}

/**
 * 출력 토큰 한도로 JSON 이 중간에 잘린 경우(예: reason 문자열 미닫힘) 필드 값만 건져낸다.
 * side/action/confidence 가 모두 유효할 때만 복구하고, 값 자체는 검증 규칙을 그대로 적용한다.
 */
function salvageDecisionFields(text: string): Record<string, unknown> | null {
  const side = /"side"\s*:\s*"(long|short|buy|sell)"/i.exec(text)?.[1];
  const action = /"action"\s*:\s*"(add|hold|close)"/i.exec(text)?.[1];
  const confidence = /"confidence"\s*:\s*"?(-?\d{1,4}(?:\.\d+)?)"?/i.exec(text)?.[1];
  if (!side || !action || confidence == null) return null;
  const reason = /"reason"\s*:\s*"([^"]*)/i.exec(text)?.[1] ?? '';
  return { side, action: action.toUpperCase(), confidence: Number(confidence), reason };
}

/** AI 응답 JSON을 엄격하게 검증한다(값 없으면 null). 잘린 JSON 은 필드 복구를 1회 시도한다. */
export function parseWebGridAiDecision(text: string): { side: WebGridAiSide; action: WebGridAiAction; confidence: number; reason: string } | null {
  const parsed = asRecord(parseJsonLoose(text)) ?? asRecord(salvageDecisionFields(text));
  if (!parsed) return null;
  const sideRaw = String(parsed.side ?? '').toLowerCase();
  const side: WebGridAiSide | null = sideRaw === 'long' || sideRaw === 'buy' ? 'long' : sideRaw === 'short' || sideRaw === 'sell' ? 'short' : null;
  if (!side) return null;
  const actionRaw = String(parsed.action ?? '').toUpperCase();
  const action: WebGridAiAction | null = actionRaw === 'ADD' || actionRaw === 'HOLD' || actionRaw === 'CLOSE' ? actionRaw : null;
  if (!action) return null;
  const confidence = Number(parsed.confidence);
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 100) return null;
  const reason = String(parsed.reason ?? '').slice(0, 200);
  return { side, action, confidence, reason };
}

export function isWebGridAiDecisionFresh(decision: { atMs: number } | null | undefined, nowMs: number): boolean {
  return Boolean(decision && nowMs - decision.atMs <= WEB_GRID_AI_DECISION_TTL_MS && decision.atMs <= nowMs + 60_000);
}

const AI_SYSTEM = [
  '너는 코인선물 자동매매 포지션 관리자다. 과장 없이 주어진 수치만 근거로 판단하고, 입력에 없는 수치를 지어내지 않는다.',
  '규칙:',
  '1) 확신이 없으면 HOLD. 추가칸(ADD)은 추세가 유지되고 현재가가 평단보다 불리한 위치(손실 중)일 때만.',
  '2) CLOSE는 추세 훼손이 수치로 뚜렷하게 확인될 때만: 롱은 현재가가 EMA60보다 노이즈 버퍼만큼 아래이거나 (EMA20보다 버퍼만큼 아래이고 MACD히스토<0), 숏은 반대. EMA 경계선을 스치는 정도면 HOLD.',
  '3) RSI 과매수/과매도 단독, 단순 수익실현·불안감·작은 손실만으로 CLOSE 금지. reason에는 실제 입력 수치를 포함하라.',
  '4) 보유 시간이 최소보유(분)보다 짧으면 노이즈이므로 HOLD. confidence는 0~100 정수.',
  '출력은 JSON 하나만: {"side":"long|short","action":"ADD|HOLD|CLOSE","confidence":0~100,"reason":"한국어 한 줄"}',
].join('\n');

/**
 * CLOSE 판정에 필요한 최소 이탈 폭(%) — 왕복비용·ATR 노이즈보다 뚜렷해야 한다.
 * 실측(2026-12-20): EMA를 0.08~0.15% 스친 것만으로 AI가 CLOSE(확신도 85~95)를 내
 * ai_close 32건 승률 9.4%·합계 -26USDT가 났다. 기본 0.2%, 왕복비용, ATR의 절반 중 큰 값(최대 1.2%).
 */
export function webGridTrendBreakBufferPct(atrPct?: number | null, feeRoundTripPct?: number | null): number {
  const atr = typeof atrPct === 'number' && Number.isFinite(atrPct) && atrPct > 0 ? atrPct : 0;
  const fee = typeof feeRoundTripPct === 'number' && Number.isFinite(feeRoundTripPct) && feeRoundTripPct > 0 ? feeRoundTripPct : 0;
  return Math.min(1.2, Math.max(0.2, fee, atr * 0.5));
}

/** 지표 기반 추세 훼손 확인 — AI의 CLOSE/방향반전 주장을 수치로 검증한다. 근거가 없으면 청산하지 않는다. */
export function isWebGridTrendBreakConfirmed(input: {
  side: WebGridAiSide;
  price: number;
  indicators: { ema20: number | null; ema60: number | null; macdHistogram: number | null };
  atrPct?: number | null;
  feeRoundTripPct?: number | null;
}): boolean {
  const { price, indicators } = input;
  if (!Number.isFinite(price) || price <= 0) return false;
  const ema20 = typeof indicators.ema20 === 'number' && Number.isFinite(indicators.ema20) ? indicators.ema20 : null;
  const ema60 = typeof indicators.ema60 === 'number' && Number.isFinite(indicators.ema60) ? indicators.ema60 : null;
  const macd = typeof indicators.macdHistogram === 'number' && Number.isFinite(indicators.macdHistogram) ? indicators.macdHistogram : null;
  // 노이즈 버퍼: EMA 아래(위)로 이만큼 벗어나야 추세 훼손으로 인정한다.
  const buffer = price * (webGridTrendBreakBufferPct(input.atrPct, input.feeRoundTripPct) / 100);
  if (input.side === 'long') {
    if (ema60 != null && price <= ema60 - buffer) return true;
    return ema20 != null && macd != null && price <= ema20 - buffer && macd < 0;
  }
  if (ema60 != null && price >= ema60 + buffer) return true;
  return ema20 != null && macd != null && price >= ema20 + buffer && macd > 0;
}

export async function decideWebGridPositionWithAi(input: {
  symbol: string;
  position: { side: WebGridAiSide; averageEntryPrice: number; price: number; pnlPercent: number; leverage: number; slots: number; maxSlots: number; ageMinutes: number };
  atrPct: number | null;
  change24hPct: number | null;
  indicators: { ema20: number | null; ema60: number | null; rsi14: number | null; macdHistogram: number | null; trend: string | null };
  /** 볼린저밴드(20, 2σ) — %B와 밴드폭. 있으면 프롬프트에 한 줄 추가한다. */
  bollinger20?: { upper: number; middle: number; lower: number; percentB: number; widthPct: number } | null;
  recentCandles?: { close: number }[];
  /** 익절/손절 기준가 — AI가 거리와 손익비를 수치로 볼 수 있게 전달한다. */
  levels?: { takeProfitPrice: number | null; stopLossPrice: number | null } | null;
  /** 왕복 비용(%) — 수수료+슬리피지. */
  feeRoundTripPct?: number | null;
  /** 학습 기반 청산 기준(없으면 기본값). */
  policy?: { minCloseConfidence: number; minHoldMinutes: number } | null;
  /** 최근 AI 조기청산 성과 요약(학습 피드백 문구). */
  learningFeedback?: string | null;
  /** 수급·포지셔닝(Bitget 공개): 호가 잔량 불균형·펀딩·미결제약정. 없으면 프롬프트에서 생략한다. */
  orderflow?: { bidAskImbalance: number | null; fundingRate: number | null; openInterest: number | null } | null;
  nowMs: number;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}): Promise<WebGridAiDecision | null> {
  const p = input.position;
  const recent = (input.recentCandles ?? []).slice(-8).map((c) => c.close.toFixed(4)).join(' → ');
  const policy = input.policy ?? { minCloseConfidence: 75, minHoldMinutes: 5 };
  const tp = input.levels?.takeProfitPrice;
  const sl = input.levels?.stopLossPrice;
  const user = [
    `종목 ${input.symbol} · 현재가 ${p.price} · 포지션 ${p.side} ×${p.leverage}배 · 평단 ${p.averageEntryPrice.toFixed(4)}`,
    `증거금 손익 ${p.pnlPercent.toFixed(2)}% · 칸 ${p.slots}/${p.maxSlots} · 보유 ${p.ageMinutes}분 · TP ${tp ?? '—'} · SL ${sl ?? '—'} · 왕복비용 약 ${input.feeRoundTripPct != null ? input.feeRoundTripPct.toFixed(3) : '—'}%`,
    `ATR% ${input.atrPct ?? '—'} · 24h 변동 ${input.change24hPct ?? '—'}% · EMA20 ${input.indicators.ema20 ?? '—'} · EMA60 ${input.indicators.ema60 ?? '—'} · RSI14 ${input.indicators.rsi14 ?? '—'} · MACD히스토 ${input.indicators.macdHistogram ?? '—'} · 추세 ${input.indicators.trend ?? '—'}`,
    input.bollinger20
      ? `볼린저(20,2): %B ${input.bollinger20.percentB.toFixed(2)}(${input.bollinger20.percentB >= 1 ? '상단 돌파' : input.bollinger20.percentB <= 0 ? '하단 이탈' : input.bollinger20.percentB >= 0.8 ? '상단 근접' : input.bollinger20.percentB <= 0.2 ? '하단 근접' : '밴드 내'}) · 밴드폭 ${input.bollinger20.widthPct.toFixed(2)}% · 상단 ${input.bollinger20.upper} · 중단 ${input.bollinger20.middle} · 하단 ${input.bollinger20.lower}`
      : '',
    `판단 기준: 최소보유 ${policy.minHoldMinutes}분 · CLOSE 최소확신도 ${policy.minCloseConfidence} · EMA 이탈 노이즈 버퍼 약 ${webGridTrendBreakBufferPct(input.atrPct, input.feeRoundTripPct).toFixed(2)}%`,
    input.learningFeedback ? `최근 AI청산 학습: ${input.learningFeedback}` : '',
    input.orderflow
      ? `수급: 호가 잔량 불균형 ${input.orderflow.bidAskImbalance != null ? `${Math.round(((input.orderflow.bidAskImbalance + 1) / 2) * 100)}% 매수 우세(불균형 ${input.orderflow.bidAskImbalance > 0 ? '+' : ''}${input.orderflow.bidAskImbalance.toFixed(2)})` : '—'} · 펀딩비 ${input.orderflow.fundingRate != null ? `${(input.orderflow.fundingRate * 100).toFixed(4)}%` : '—'} · 미결제약정 ${input.orderflow.openInterest != null ? input.orderflow.openInterest.toFixed(2) : '—'}`
      : '',
    recent ? `최근 종가 흐름 ${recent}` : '',
    '이 포지션을 지금 어떻게 관리할지 JSON으로 답하라.',
  ].filter(Boolean).join('\n');
  const result = await callWebGridAi({ system: AI_SYSTEM, user, env: input.env, fetchImpl: input.fetchImpl });
  if (!result.ok) {
    console.warn('[web-grid-ai] call failed', JSON.stringify({ symbol: input.symbol, error: result.error.slice(0, 200) }));
    return null;
  }
  const parsed = parseWebGridAiDecision(result.text);
  if (!parsed) {
    // 응답 원문 일부를 남겨 실패 원인(잘림·형식 오류·빈 응답)을 바로 확인할 수 있게 한다.
    console.warn('[web-grid-ai] parse failed', JSON.stringify({
      symbol: input.symbol, provider: result.provider, detail: result.text.slice(0, 160).replace(/\s+/g, ' '),
    }));
    return null;
  }

  // 가드레일: 근거 없는 AI 손절 방지(최소보유·확신도·지표 추세훼손 확인). 조건 미달이면 HOLD로 강등한다.
  if (parsed.action === 'CLOSE') {
    let guard: string | null = null;
    if (p.ageMinutes < policy.minHoldMinutes) guard = 'MIN_HOLD';
    else if (parsed.confidence < policy.minCloseConfidence) guard = 'CONFIDENCE_BELOW_POLICY';
    else if (!isWebGridTrendBreakConfirmed({
      side: parsed.side, price: p.price, indicators: input.indicators,
      atrPct: input.atrPct, feeRoundTripPct: input.feeRoundTripPct,
    })) guard = 'TREND_NOT_BROKEN';
    if (guard) {
      console.log('[web-grid-ai] close downgraded', JSON.stringify({
        symbol: input.symbol, guard, confidence: parsed.confidence, ageMinutes: p.ageMinutes,
        side: parsed.side, price: p.price, ema20: input.indicators.ema20, ema60: input.indicators.ema60,
      }));
      return { ...parsed, action: 'HOLD', atMs: input.nowMs, source: result.provider, downgradedFrom: 'CLOSE', guard };
    }
  }
  return { ...parsed, atMs: input.nowMs, source: result.provider };
}
