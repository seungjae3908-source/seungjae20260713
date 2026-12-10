/**
 * AI_DEV_LOOP_PROVIDERS_V1 — 실제 공급자 어댑터(DeepSeek 패치 생성 · Gemini/Groq 재검토).
 *
 * 안전 원칙:
 *   - 키 값은 절대 반환/로그하지 않는다. 어댑터는 "설정됨/미설정"과 호출 결과 코드만 노출한다.
 *   - DeepSeek 호출은 사용자 충전(USER_FUNDED) 등급 + 명시 동의(DEEPSEEK_BILLING_ACK)가 있어야만 한다.
 *     자동 폴백은 없다(paidFallback=false). 승인되지 않은 모델은 호출하지 않는다.
 *   - 재검토는 무료 allowlist 모델만 쓴다(free-only). 429/한도 오류는 그대로 올려 상위에서 중단시킨다.
 *   - 프롬프트에 비밀값을 넣지 않는다. 대상 파일 원문과 작업 설명만 보낸다.
 */
import { existsSync, readFileSync } from 'node:fs';
import { applyUnifiedDiffV1, sha256TextV1 } from './unified-diff.mjs';
import { resolve } from 'node:path';
import { resolveModelTier, APPROVED_USER_FUNDED_DEEPSEEK_MODELS, DEFAULT_DEEPSEEK_MODEL, DEFAULT_GEMINI_MODEL, DEFAULT_GROQ_MODEL } from '../../../../research-production/src/research-dual-ai-model-policy-v1.mjs';

export const PROVIDERS_CONTRACT_V1 = 'ai-dev-loop-providers/v1';

export const DEEPSEEK_BASE_URL_DEFAULT = 'https://api.deepseek.com';
export const GEMINI_BASE_URL_DEFAULT = 'https://generativelanguage.googleapis.com/v1beta';
export const GROQ_BASE_URL_DEFAULT = 'https://api.groq.com/openai/v1';

const TIMEOUT_MS = 90_000;

function stripFences(text) {
  const value = String(text ?? '').trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(value);
  return fenced ? fenced[1].trim() : value;
}

/** 모델이 뱉은 JSON 을 관대하게 파싱한다(앞뒤 설명 문장 허용). */
/**
 * 문자열 리터럴 안의 실제 개행/탭을 이스케이프한다.
 * 모델이 JSON 문자열에 unified diff 를 그대로 넣으면서 개행을 escape 하지 않아
 * JSON.parse 가 실패하는 사례(DEEPSEEK_PATCH_UNPARSEABLE, chars>0)를 복구한다.
 */
function escapeControlCharsInStrings(raw) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (const ch of String(raw)) {
    if (inString) {
      if (escaped) { out += ch; escaped = false; continue; }
      if (ch === '\\') { out += ch; escaped = true; continue; }
      if (ch === '"') { inString = false; out += ch; continue; }
      if (ch === '\n') { out += '\\n'; continue; }
      if (ch === '\r') continue;
      if (ch === '\t') { out += '\\t'; continue; }
      out += ch;
      continue;
    }
    if (ch === '"') inString = true;
    out += ch;
  }
  return out;
}

export function parseModelJsonV1(text) {
  const raw = stripFences(text);
  try { return JSON.parse(raw); } catch { /* fall through */ }
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const sliced = raw.slice(start, end + 1);
    try { return JSON.parse(sliced); } catch { /* fall through */ }
    try { return JSON.parse(escapeControlCharsInStrings(sliced)); } catch { return null; }
  }
  return null;
}

/** 간단한 LCS 기반 변경 줄 수 계산(예산 판정용, 정확한 patch 계수는 불필요). */
export function countChangedLinesV1(before, after) {
  const a = String(before ?? '').split('\n');
  const b = String(after ?? '').split('\n');
  const prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i += 1) {
    let diagonal = 0;
    for (let j = 1; j <= b.length; j += 1) {
      const saved = prev[j];
      prev[j] = a[i - 1] === b[j - 1] ? diagonal + 1 : Math.max(prev[j], prev[j - 1]);
      diagonal = saved;
    }
  }
  const lcs = prev[b.length];
  return (a.length - lcs) + (b.length - lcs);
}

function ok(trueValue, extra = {}) { return { ok: trueValue, ...extra }; }

/** DeepSeek 패치 생성기. available=false 이면 이유를 숨기지 않는다. */
export function createDeepSeekPatchProvider({ env = process.env, fetchImpl = globalThis.fetch, repoRoot = process.cwd() } = {}) {
  const apiKey = String(env?.DEEPSEEK_API_KEY ?? '').trim();
  const model = String(env?.DEEPSEEK_MODEL ?? '').trim() || DEFAULT_DEEPSEEK_MODEL;
  const tier = resolveModelTier('deepseek', model);
  const ack = String(env?.DEEPSEEK_BILLING_ACK ?? '').trim() === 'USER_FUNDED';
  const enabled = String(env?.AI_DEV_LOOP_DEEPSEEK_ENABLED ?? '').toLowerCase() === 'true';
  const baseUrl = String(env?.DEEPSEEK_BASE_URL ?? '').trim() || DEEPSEEK_BASE_URL_DEFAULT;

  let reason = 'ENABLED';
  if (!apiKey) reason = 'DEEPSEEK_KEY_ABSENT';
  else if (!APPROVED_USER_FUNDED_DEEPSEEK_MODELS.includes(model) || tier !== 'USER_FUNDED') reason = 'DEEPSEEK_MODEL_NOT_APPROVED';
  else if (!ack) reason = 'DEEPSEEK_BILLING_ACK_MISSING';
  else if (!enabled) reason = 'DEEPSEEK_NOT_ENABLED_REQUIRES_APPROVAL';

  const available = reason === 'ENABLED';

  return Object.freeze({
    provider: 'deepseek',
    model,
    tier,
    available,
    reason,
    paidFallbackAllowed: false,
    async proposePatch({ task = {}, limits = {}, files = [] } = {}) {
      if (!available) {
        const error = new Error(reason); error.code = reason; throw error;
      }
      const maxFiles = Number(limits.maxFilesPerTask ?? 3);
      // 라운드50: 큰 파일이 추론 토큰 예산을 잡아먹어 빈 응답이 나왔다 → 프롬프트에 넣는 파일 본문을 창(window)으로 제한한다.
      const MAX_PROMPT_LINES_PER_FILE = 300;
      const HEAD_LINES = 150;
      const fileBlocks = files.slice(0, maxFiles).map((file) => {
        const lines = String(file.content).split('\n');
        if (lines.length <= MAX_PROMPT_LINES_PER_FILE) {
          return [`### FILE: ${file.path}`, '```', lines.join('\n'), '```'].join('\n');
        }
        // 긴 파일은 머리+꼬리를 보여준다(라우트 목록처럼 파일 끝부분에 있는 코드도 포함되도록).
        const head = lines.slice(0, HEAD_LINES);
        const tailStart = Math.max(HEAD_LINES, lines.length - (MAX_PROMPT_LINES_PER_FILE - HEAD_LINES));
        const tail = lines.slice(tailStart);
        return [
          `### FILE: ${file.path} (${lines.length} lines; head + tail shown, middle omitted)`,
          '```',
          head.join('\n'),
          `... (middle omitted: lines ${HEAD_LINES + 1}-${tailStart} not shown; line numbers below continue from ${tailStart + 1}) ...`,
          tail.join('\n'),
          '```',
          '(make the change only inside the shown regions and keep hunk context verbatim)',
        ].join('\n');
      }).join('\n\n');

      // 라운드42: 전체 파일 JSON 반환 금지 → unified diff 계약만 허용.
      const system = [
        'You are a careful senior engineer fixing ONE small defect in a JavaScript repo.',
        'Return STRICT JSON only, no prose, no markdown fences:',
        '{"rationale":"<1-3 sentences>","diff":"<unified diff text>"}',
        'The diff must be standard unified format: lines "--- a/<path>" then "+++ b/<path>" then "@@ -oldStart,oldCount +newStart,newCount @@" hunks, exactly like `git diff`.',
        'Context lines must be copied verbatim from CURRENT FILES (single leading space); removed lines start with "-"; added lines start with "+".',
        `Rules: modify at most ${maxFiles} file(s); change at most ${Number(limits.maxChangedLinesPerTask ?? 40)} lines total;`,
        'do not add dependencies; do not run or invoke shell; use the exact repo-relative paths given;',
        'never return whole file contents; keep public behavior identical outside the fix.',
      ].join(' ');
      const user = [
        `TASK ID: ${task.id ?? ''}`,
        `TITLE: ${task.title ?? ''}`,
        `ACCEPTANCE:\n${(task.acceptance ?? []).map((line) => `- ${line}`).join('\n')}`,
        `EVIDENCE:\n${(task.evidenceRefs ?? []).map((line) => `- ${line}`).join('\n')}`,
        `CURRENT FILES:\n${fileBlocks}`,
      ].join('\n\n');

      const startedAt = Date.now();
      const response = await fetchImpl(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
          temperature: 0,
          max_tokens: 32000,
          stream: false,
          // 추론 모델(flash 계열)은 thinking 토큰이 출력 예산을 다 먹어 finish=length + 빈 content 가 된다
          // (실측: chars=0, DEEPSEEK_PATCH_TRUNCATED). 패치 생성 단계에서는 thinking 을 끈다.
          ...(/flash/iu.test(String(model)) ? { thinking: { type: 'disabled' } } : {}),
        }),
        // deepseek-flash 는 추론 토큰을 많이 쓰므로 패치 생성에는 넉넉한 타임아웃을 준다.
        signal: AbortSignal.timeout(300_000),
      });
      let body = null;
      try { body = await response.json(); } catch { body = null; }
      if (!response.ok) {
        const code = body?.error?.code ?? body?.error?.type ?? `HTTP_${response.status}`;
        const error = new Error(`DEEPSEEK_${String(code).slice(0, 40)}`);
        error.code = /429|rate/iu.test(String(code)) ? 'RATE_LIMITED' : 'DEEPSEEK_CALL_FAILED';
        error.httpStatus = response.status;
        throw error;
      }
      const text = body?.choices?.[0]?.message?.content ?? '';
      const parsed = parseModelJsonV1(text);
      const finish = String(body?.choices?.[0]?.finish_reason ?? 'UNKNOWN');
      if (!parsed || typeof parsed.diff !== 'string' || !parsed.diff.trim()) {
        const length = String(text).length;
        // 출력 예산 소진은 '파싱 실패'와 구분해 원인을 남긴다(추론 토큰이 예산을 다 쓴 경우 chars=0).
        const code = finish === 'length' ? 'DEEPSEEK_PATCH_TRUNCATED' : 'DEEPSEEK_PATCH_UNPARSEABLE';
        const error = new Error(`${code}:${finish}:chars=${length}`);
        error.code = code;
        error.finishReason = finish;
        error.responseChars = length;
        throw error;
      }
      // 적용 전 검증: 경로 이탈·기준 해시 불일치·컨텍스트 충돌·보호경로 이탈이면 여기서 중단한다.
      const applied = applyUnifiedDiffV1({
        diffText: parsed.diff,
        files,
        repoRoot,
        allowedPaths: files.map((file) => String(file.path)),
      });
      if (!applied.ok) {
        const first = String(applied.errors[0] ?? 'PATCH_APPLY_FAILED');
        const code = first.split(':')[0];
        const error = new Error(`${code}:${applied.errors.slice(0, 3).join('|')}`);
        error.code = code;
        error.errors = applied.errors;
        throw error;
      }
      return Object.freeze({
        provider: 'deepseek',
        model,
        tier,
        contract: 'ai-dev-loop-patch-diff/v1',
        rationale: String(parsed.rationale ?? '').slice(0, 800),
        files: applied.files.map((file) => ({ path: file.path, content: file.content, sha256: sha256TextV1(file.content) })),
        baseHashes: applied.baseHashes,
        changedLines: applied.changedLines,
        diffText: parsed.diff,
        usage: body?.usage ?? null,
        latencyMs: Date.now() - startedAt,
        ts: new Date().toISOString(),
      });
    },
  });
}

/** Gemini 무료 모델 호출(키는 헤더로만, 쿼리스트링에 남기지 않는다). */
export async function callGeminiV1({ apiKey, model = DEFAULT_GEMINI_MODEL, prompt, fetchImpl = globalThis.fetch, baseUrl = GEMINI_BASE_URL_DEFAULT }) {
  const response = await fetchImpl(`${baseUrl}/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'x-goog-api-key': apiKey, 'content-type': 'application/json' },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { temperature: 0, maxOutputTokens: 900 } }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  let body = null;
  try { body = await response.json(); } catch { body = null; }
  if (!response.ok) {
    const error = new Error(`GEMINI_HTTP_${response.status}`); error.code = `GEMINI_HTTP_${response.status}`; error.httpStatus = response.status; throw error;
  }
  const text = body?.candidates?.[0]?.content?.parts?.map((part) => part.text).join('') ?? '';
  return { model, text };
}

/** Groq 무료 모델 호출(OpenAI 호환). */
export async function callGroqV1({ apiKey, model = DEFAULT_GROQ_MODEL, prompt, fetchImpl = globalThis.fetch, baseUrl = GROQ_BASE_URL_DEFAULT }) {
  const response = await fetchImpl(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], temperature: 0, max_tokens: 900 }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  let body = null;
  try { body = await response.json(); } catch { body = null; }
  if (!response.ok) {
    const error = new Error(`GROQ_HTTP_${response.status}`); error.code = `GROQ_HTTP_${response.status}`; error.httpStatus = response.status; throw error;
  }
  const text = body?.choices?.[0]?.message?.content ?? '';
  return { model, text };
}

const REVIEW_SYSTEM = [
  'You are a strict reviewer of a small code patch.',
  'Judge only: does the patch fix the stated defect with minimal blast radius, without touching protected files,',
  'without adding dependencies, and does it keep tests meaningful (not weakened/deleted)?',
  'Reply STRICT JSON only: {"decision":"ADOPT|PILOT|REJECT","reasons":["...","..."]}',
  'Use ADOPT only if you would merge it. Use PILOT if plausible but under-verified. Use REJECT if unsafe or wrong.',
].join(' ');

/** Gemini+Groq 교차 재검토. 한쪽이라도 실패하면 ok=false 로 남기고 통과로 표시하지 않는다. */
export function createDualReviewer({ env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const geminiKey = String(env?.GEMINI_API_KEY ?? '').trim();
  const groqKey = String(env?.GROQ_API_KEY ?? '').trim();
  const geminiModel = String(env?.GEMINI_MODEL ?? '').trim() && resolveModelTier('gemini', String(env.GEMINI_MODEL).trim()) === 'FREE' ? String(env.GEMINI_MODEL).trim() : DEFAULT_GEMINI_MODEL;
  const groqModel = String(env?.GROQ_MODEL ?? '').trim() && resolveModelTier('groq', String(env.GROQ_MODEL).trim()) === 'FREE' ? String(env.GROQ_MODEL).trim() : DEFAULT_GROQ_MODEL;

  const buildPrompt = ({ task, patch, testResult, diffPreview }) => [
    REVIEW_SYSTEM,
    '',
    `TASK: ${task?.id ?? ''} — ${task?.title ?? ''}`,
    `ACCEPTANCE: ${(task?.acceptance ?? []).join(' | ')}`,
    `PATCH RATIONALE: ${patch?.rationale ?? ''}`,
    `FILES: ${(patch?.files ?? []).map((file) => file.path).join(', ')}`,
    `CHANGED LINES: ${patch?.changedLines ?? 'unknown'}`,
    `TEST RESULT: ${testResult?.ok === true ? 'PASS' : 'FAIL'} (${testResult?.summary ?? 'n/a'})`,
    'DIFF PREVIEW:',
    String(diffPreview ?? '').slice(0, 12_000),
  ].join('\n');

  return Object.freeze({
    geminiModel,
    groqModel,
    async reReview({ task, patch, testResult, diffPreview } = {}) {
      const prompt = buildPrompt({ task, patch, testResult, diffPreview });
      const legs = await Promise.all(['gemini', 'groq'].map(async (provider) => {
        const apiKey = provider === 'gemini' ? geminiKey : groqKey;
        const model = provider === 'gemini' ? geminiModel : groqModel;
        if (!apiKey) return { provider, ok: false, model, errorCode: `${provider.toUpperCase()}_KEY_ABSENT` };
        try {
          const call = provider === 'gemini'
            ? await callGeminiV1({ apiKey, model, prompt, fetchImpl })
            : await callGroqV1({ apiKey, model, prompt, fetchImpl });
          const parsed = parseModelJsonV1(call.text);
          const decision = String(parsed?.decision ?? '').toUpperCase();
          if (!['ADOPT', 'PILOT', 'REJECT'].includes(decision)) {
            return { provider, ok: false, model, errorCode: 'REVIEW_DECISION_UNPARSEABLE', rawLength: String(call.text ?? '').length };
          }
          return { provider, ok: true, model, decision, reasons: Array.isArray(parsed?.reasons) ? parsed.reasons.slice(0, 5).map(String) : [] };
        } catch (error) {
          return { provider, ok: false, model, errorCode: String(error?.code ?? 'REVIEW_FAILED').slice(0, 48) };
        }
      }));
      const [gemini, groq] = legs;
      return { gemini, groq, aiCallCount: (gemini.ok || gemini.errorCode ? 1 : 0) + (groq.ok || groq.errorCode ? 1 : 0) };
    },
  });
}
