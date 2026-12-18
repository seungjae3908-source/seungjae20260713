/**
 * 코인선물 거미줄 — AI 포지션 관리 판단(단일 호출).
 *
 * 13명 파이프라인은 진입 방향 판정에 쓰고, 보유 중 추가칸/청산 판단은
 * 이 가벼운 단일 AI 호출이 5분마다 담당한다(무료 API 쿼터 보호).
 * 제공자 체인: OpenRouter → Groq → Gemini. 모두 실패하면 null(규칙으로 대체하지 않고 보류).
 */
export type WebGridAiSide = 'long' | 'short';
export type WebGridAiAction = 'ADD' | 'HOLD' | 'CLOSE';

export type WebGridAiDecision = {
  side: WebGridAiSide;
  action: WebGridAiAction;
  confidence: number;
  reason: string;
  atMs: number;
  source: string;
};

export const WEB_GRID_AI_DECISION_TTL_MS = 10 * 60_000;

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
      if (response.status === 429) return { ok: false as const, error: 'RATE_LIMITED' };
      if (!response.ok) return { ok: false as const, error: `HTTP_${response.status}` };
      return { ok: true as const, json: await response.json() };
    } catch {
      return { ok: false as const, error: timedOut ? 'TIMEOUT' : 'NETWORK_ERROR' };
    } finally {
      clearTimeout(timer);
    }
  })();
}

function extractText(provider: 'openrouter' | 'groq' | 'gemini', json: unknown): string {
  const payload = asRecord(json);
  if (!payload) return '';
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
  const timeoutMs = input.timeoutMs ?? 9_000;
  const maxTokens = 400;
  const errors: string[] = [];

  const openRouterKey = env.OPENROUTER_API_KEY?.trim() ?? '';
  const openRouterModel = env.OPENROUTER_MODEL?.trim() || 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free';
  const groqKey = env.GROQ_API_KEY?.trim() ?? '';
  const groqModel = env.GROQ_MODEL?.trim() || 'qwen/qwen3.8-27b';
  if (groqKey) {
    const res = await attemptFetch(fetchImpl, 'https://api.groq.com/openai/v1/chat/completions',
      { authorization: `Bearer ${groqKey}` },
      {
        model: groqModel, temperature: 0.2, max_tokens: maxTokens,
        response_format: { type: 'json_object' },
        messages: [{ role: 'system', content: input.system }, { role: 'user', content: input.user }],
      }, timeoutMs);
    if (res.ok) {
      const text = extractText('groq', res.json);
      if (text.trim()) return { ok: true, text, provider: `groq:${groqModel}` };
      errors.push('groq:EMPTY');
    } else errors.push(`groq:${res.error}`);
  }

  if (openRouterKey) {
    const res = await attemptFetch(fetchImpl, 'https://openrouter.ai/api/v1/chat/completions',
      { authorization: `Bearer ${openRouterKey}` },
      {
        model: openRouterModel, temperature: 0.2, max_tokens: maxTokens,
        messages: [{ role: 'system', content: input.system }, { role: 'user', content: input.user }],
      }, timeoutMs);
    if (res.ok) {
      const text = extractText('openrouter', res.json);
      if (text.trim()) return { ok: true, text, provider: `openrouter:${openRouterModel}` };
      errors.push('openrouter:EMPTY');
    } else errors.push(`openrouter:${res.error}`);
  }

  const geminiKey = env.GEMINI_API_KEY?.trim() ?? '';
  const geminiModel = env.GEMINI_MODEL?.trim() || 'gemini-3.5-flash-lite';
  if (geminiKey) {
    const res = await attemptFetch(fetchImpl,
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(geminiModel)}:generateContent`,
      { 'x-goog-api-key': geminiKey },
      {
        systemInstruction: { parts: [{ text: input.system }] },
        contents: [{ role: 'user', parts: [{ text: input.user }] }],
        generationConfig: { maxOutputTokens: maxTokens, temperature: 0.2, responseMimeType: 'application/json' },
      }, timeoutMs);
    if (res.ok) {
      const text = extractText('gemini', res.json);
      if (text.trim()) return { ok: true, text, provider: `gemini:${geminiModel}` };
      errors.push('gemini:EMPTY');
    } else errors.push(`gemini:${res.error}`);
  }

  return { ok: false, error: errors.length > 0 ? errors.join(',') : 'AI_KEYS_NOT_CONFIGURED' };
}

/** AI 응답 JSON을 엄격하게 검증한다(값 없으면 null). */
export function parseWebGridAiDecision(text: string): { side: WebGridAiSide; action: WebGridAiAction; confidence: number; reason: string } | null {
  const parsed = asRecord(parseJsonLoose(text));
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
  '너는 코인선물 자동매매 포지션 관리자다. 과장 없이 주어진 수치만 근거로 판단한다.',
  '규칙: 확신이 없으면 HOLD. 추가칸(ADD)은 추세가 유지되고 현재가가 평단보다 불리한 위치일 때만.',
  '추세가 훼손됐거나 반대 방향 근거가 뚜렷하면 CLOSE. confidence는 0~100 정수.',
  '출력은 JSON 하나만: {"side":"long|short","action":"ADD|HOLD|CLOSE","confidence":0~100,"reason":"한국어 한 줄"}',
].join('\n');

export async function decideWebGridPositionWithAi(input: {
  symbol: string;
  position: { side: WebGridAiSide; averageEntryPrice: number; price: number; pnlPercent: number; leverage: number; slots: number; maxSlots: number; ageMinutes: number };
  atrPct: number | null;
  change24hPct: number | null;
  indicators: { ema20: number | null; ema60: number | null; rsi14: number | null; macdHistogram: number | null; trend: string | null };
  recentCandles?: { close: number }[];
  nowMs: number;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}): Promise<WebGridAiDecision | null> {
  const p = input.position;
  const recent = (input.recentCandles ?? []).slice(-8).map((c) => c.close.toFixed(4)).join(' → ');
  const user = [
    `종목 ${input.symbol} · 현재가 ${p.price} · 포지션 ${p.side} ×${p.leverage}배 · 평단 ${p.averageEntryPrice.toFixed(4)}`,
    `증거금 손익 ${p.pnlPercent.toFixed(2)}% · 칸 ${p.slots}/${p.maxSlots} · 보유 ${p.ageMinutes}분`,
    `ATR% ${input.atrPct ?? '—'} · 24h 변동 ${input.change24hPct ?? '—'}% · EMA20 ${input.indicators.ema20 ?? '—'} · EMA60 ${input.indicators.ema60 ?? '—'} · RSI14 ${input.indicators.rsi14 ?? '—'} · MACD히스토 ${input.indicators.macdHistogram ?? '—'} · 추세 ${input.indicators.trend ?? '—'}`,
    recent ? `최근 종가 흐름 ${recent}` : '',
    '이 포지션을 지금 어떻게 관리할지 JSON으로 답하라.',
  ].filter(Boolean).join('\n');
  const result = await callWebGridAi({ system: AI_SYSTEM, user, env: input.env, fetchImpl: input.fetchImpl });
  if (!result.ok) return null;
  const parsed = parseWebGridAiDecision(result.text);
  if (!parsed) return null;
  return { ...parsed, atMs: input.nowMs, source: result.provider };
}
