// 그록(무료) 지표 아이디어 제안 레인 v1
// 그록 무료 모델에게 "지표 아이디어"를 묻고, 그 응답을 그대로 기록한다.
// 응답은 아직 검증되지 않은 '제안'이다(validated:false). 실제 검증은 지표 연구소가 한다.
// 호출 한도(429)는 provider 별 게이트 파일(free-ai-quota-gate-v1.groq.json)에 기록해
// 제미나이 게이트와 섞이지 않는다. 유료 대체(fallback)는 허용하지 않는다.
import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  decideFreeAiRunV1,
  readFreeAiQuotaGateV1,
  recordFreeAiOutcomeV1,
  writeFreeAiQuotaGateV1,
} from './free-ai-quota-gate-v1.mjs';
import { isApprovedFreeModel } from './research-dual-ai-model-policy-v1.mjs';

export const GROQ_PROPOSALS_CONTRACT_V1 = 'groq-indicator-proposals/v1';
const GROQ_ENDPOINT = 'https://api.groq.com/openai/v1/chat/completions';
const DEFAULT_MODEL = 'openai/gpt-oss-20b';
const MAX_PROPOSALS = 8;
const REQUEST_TIMEOUT_MS = 45_000;

const SYSTEM_PROMPT = [
  'You are a quantitative research assistant for a Korean trading app.',
  'Propose technical indicator ideas that could help decide BUY or SELL entries.',
  'Use only well-known public indicator concepts (for example RSI, MACD, Bollinger, ATR, ADX, OBV, VWAP, Donchian, Keltner, SuperTrend, Aroon, volume filters).',
  'Do NOT claim guaranteed profits. Each idea must be a testable rule with explicit numbers.',
  'Return ONLY a JSON array (max 5 items). Each item: {"name": string, "idea": string, "entryRule": string, "side": "LONG" or "SHORT", "whyItMightWork": string}.',
].join(' ');

export function buildGroqPromptV1({ survivorLabels = [], ruleCount = 0 } = {}) {
  const known = survivorLabels.length
    ? `Ideas already tested and passing our gates: ${survivorLabels.slice(0, 10).join('; ')}.`
    : 'No idea has passed our gates yet.';
  const user = `We already test ${ruleCount} rules on our own candles with round-trip costs. ${known} Propose 5 new indicator rules that are different from those and could still work after costs. Answer with the JSON array only.`;
  return { system: SYSTEM_PROMPT, user };
}

/** 응답 본문에서 제안 목록을 꺼낸다. 형식이 어긋난 항목은 버린다(지어내지 않는다). */
export function parseGroqProposalsV1(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  let body = text.trim();
  const fence = body.match(/```(?:json)?\s*([\s\S]*?)```/u);
  if (fence) body = fence[1].trim();
  const start = body.indexOf('[');
  const end = body.lastIndexOf(']');
  if (start < 0 || end <= start) return [];
  let parsed;
  try { parsed = JSON.parse(body.slice(start, end + 1)); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  const out = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const name = typeof item.name === 'string' ? item.name.trim().slice(0, 80) : '';
    const idea = typeof item.idea === 'string' ? item.idea.trim().slice(0, 240) : '';
    const entryRule = typeof item.entryRule === 'string' ? item.entryRule.trim().slice(0, 240) : '';
    if (!name || !entryRule) continue;
    const side = String(item.side ?? '').toUpperCase() === 'SHORT' ? 'SHORT' : 'LONG';
    const why = typeof item.whyItMightWork === 'string' ? item.whyItMightWork.trim().slice(0, 200) : '';
    out.push({ name, idea, entryRule, side, whyItMightWork: why, validated: false });
    if (out.length >= MAX_PROPOSALS) break;
  }
  return out;
}

export async function callGroqV1({ apiKey, model, prompt, fetchImpl = fetch, signal }) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const response = await fetchImpl(GROQ_ENDPOINT, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        temperature: 0.4,
        // gpt-oss 계열은 추론 토큰이 본문 몫을 먹어 900 토큰에서는 본문이 비거나 잘린다(실측).
        // 추론을 낮추고 본문 한도를 넉넉히 줘야 JSON 배열이 끝까지 나온다.
        max_tokens: 2500,
        ...(/gpt-oss/i.test(model) ? { reasoning_effort: 'low' } : {}),
        messages: [
          { role: 'system', content: prompt.system },
          { role: 'user', content: prompt.user },
        ],
      }),
      signal: controller.signal,
    });
    const raw = await response.text();
    if (response.status === 429) {
      return { ok: false, rateLimited: true, status: 429, error: 'GROQ_RATE_LIMITED' };
    }
    if (!response.ok) {
      return { ok: false, rateLimited: false, status: response.status, error: `GROQ_HTTP_${response.status}` };
    }
    let body;
    try { body = JSON.parse(raw); } catch { return { ok: false, rateLimited: false, status: response.status, error: 'GROQ_MALFORMED_RESPONSE' }; }
    const choice = body?.choices?.[0];
    const text = choice?.message?.content;
    // 잘린 응답(finish_reason=length)은 반쪽 JSON이므로 제안으로 쓰지 않는다.
    if (choice?.finish_reason === 'length') {
      return { ok: false, rateLimited: false, status: response.status, error: 'GROQ_RESPONSE_TRUNCATED' };
    }
    if (typeof text !== 'string' || !text.trim()) {
      return { ok: false, rateLimited: false, status: response.status, error: 'GROQ_EMPTY_RESPONSE' };
    }
    return { ok: true, rateLimited: false, status: response.status, text, model: body?.model ?? model };
  } catch (error) {
    return { ok: false, rateLimited: false, status: 0, error: error?.name === 'AbortError' ? 'GROQ_TIMEOUT' : 'GROQ_NETWORK_ERROR' };
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', onAbort);
  }
}

async function readJson(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); } catch { return null; }
}

async function writeJsonAtomic(file, value) {
  await mkdir(dirname(file), { recursive: true, mode: 0o750 });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o640 });
  await rename(tmp, file);
}

/**
 * 그록 연구 한 번. 한도에 걸리면 게이트에 기록하고 멈추며, 성공하면 제안을 저장한다.
 * 키가 없으면 호출하지 않고 NOT_CONFIGURED 로 솔직하게 남긴다.
 */
export async function runGroqIndicatorProposalsV1(input = {}) {
  const stateRoot = input.stateRoot ?? process.env.RESEARCH_PRODUCTION_STATE_ROOT?.trim() ?? '/var/lib/investment-research-production';
  const env = input.env ?? process.env;
  const nowMs = input.now ?? Date.now();
  const fetchImpl = input.fetchImpl ?? fetch;
  const researchCodeSha = input.researchCodeSha ?? 'unknown';
  const outPath = input.outPath ?? join(stateRoot, 'groq-research', 'latest.json');
  const apiKey = String(env.GROQ_API_KEY ?? '').trim();
  const model = String(env.GROQ_MODEL ?? '').trim() || DEFAULT_MODEL;

  const base = {
    contract: GROQ_PROPOSALS_CONTRACT_V1,
    generatedAt: new Date(nowMs).toISOString(),
    provider: 'groq',
    model,
    paidFallbackAllowed: false,
    executionAuthority: 'NONE',
    profitabilityClaimAllowed: false,
    disclaimer: '무료 AI가 제안한 아이디어입니다. 검증 전이며 실제 주문 권한이 없습니다.',
  };

  if (!apiKey) {
    const payload = { ...base, status: 'NOT_CONFIGURED', reason: 'GROQ_API_KEY_MISSING', proposals: [] };
    if (input.write !== false) await writeJsonAtomic(outPath, payload);
    return payload;
  }
  if (!isApprovedFreeModel('groq', model)) {
    const payload = { ...base, status: 'MODEL_NOT_APPROVED_FREE', reason: `MODEL_NOT_IN_FREE_ALLOWLIST:${model}`, proposals: [] };
    if (input.write !== false) await writeJsonAtomic(outPath, payload);
    return payload;
  }

  let gate = null;
  try { gate = await readFreeAiQuotaGateV1(stateRoot, 'groq'); } catch { gate = null; }
  const decision = decideFreeAiRunV1({
    gate,
    nowMs,
    researchCodeSha,
    intervalMinutes: input.intervalMinutes ?? 180,
  });
  if (!decision.run) {
    // 아직 차례가 아닐 때는 마지막 실제 호출 결과(latest.json)를 덮어쓰지 않는다.
    // 덮어쓰면 대시보드에서 방금 받은 제안이 사라진다.
    return { ...base, status: 'SKIPPED_NOT_DUE', reason: decision.reason, nextRunAt: new Date(decision.nextAiAt).toISOString(), proposals: [] };
  }

  const lab = await readJson(join(stateRoot, 'indicator-lab', 'latest.json'));
  const survivorLabels = Array.isArray(lab?.survivors)
    ? lab.survivors.map((row) => `${row.label} (${row.lane} ${row.timeframe} ${row.side})`).filter(Boolean)
    : [];
  const prompt = buildGroqPromptV1({ survivorLabels, ruleCount: Number(lab?.effort?.rulesInCatalog ?? 0) || 0 });
  const result = await callGroqV1({ apiKey, model, prompt, fetchImpl, signal: input.signal });

  // 성공 또는 실제 한도(429)만 게이트에 기록한다. 네트워크 오류·5xx 같은 일시 실패는
  // 다음 틱에서 다시 시도할 수 있도록 게이트를 잠그지 않는다(유료 대체는 여전히 없음).
  if (result.ok || result.rateLimited) {
    const nextGate = recordFreeAiOutcomeV1({
      gate,
      nowMs,
      researchCodeSha,
      provider: 'groq',
      rateLimited: result.rateLimited === true,
    });
    if (input.write !== false) {
      try { await writeFreeAiQuotaGateV1(stateRoot, nextGate, 'groq'); } catch { /* 게이트 기록 실패는 결과를 가리지 않는다 */ }
    }
  }

  const payload = result.ok
    ? {
        ...base,
        status: 'COMPLETED',
        model: result.model ?? model,
        providerCalls: 1,
        proposals: parseGroqProposalsV1(result.text),
        rawResponseChars: result.text.length,
      }
    : {
        ...base,
        status: result.rateLimited ? 'PAUSED_BY_RATE_LIMIT' : 'FAILED',
        reason: result.error ?? 'GROQ_FAILED',
        httpStatus: result.status ?? null,
        providerCalls: 1,
        proposals: [],
      };
  if (input.write !== false) {
    await writeJsonAtomic(outPath, payload);
    try {
      await appendFile(join(dirname(outPath), 'runs.jsonl'), `${JSON.stringify({
        status: payload.status, generatedAt: payload.generatedAt, proposals: payload.proposals.length,
        reason: payload.reason ?? null, model: payload.model,
      })}\n`, { mode: 0o640 });
    } catch { /* 이력 기록 실패는 무시 */ }
    // 제안 보관 이력 — 지표 연구소가 매시간 이 파일을 읽어 규칙으로 자동 편입한다.
    if (payload.status === 'COMPLETED' && payload.proposals.length > 0) {
      try {
        const lines = payload.proposals.map((proposal) => JSON.stringify({
          ...proposal, generatedAt: payload.generatedAt, model: payload.model, provider: 'groq',
        })).join('\n');
        await appendFile(join(dirname(outPath), 'proposals.jsonl'), `${lines}\n`, { mode: 0o640 });
      } catch { /* 보관 실패는 이번 결과를 가리지 않는다 */ }
    }
  }
  return payload;
}
