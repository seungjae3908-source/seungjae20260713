#!/usr/bin/env node
// Live Gemini + Groq cross verification for one hypothesis.
// Reads provider credentials from the service env file, never prints them.
// Records the disagreement ledger; does not promote or trade anything.
import { mkdir, open, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import {
  appendCrossVerificationOnceV1,
  classifyCrossVerificationV1,
  deriveHypothesisIdV1,
  findCrossVerificationV1,
  readCrossVerificationLedgerV1,
} from '../src/ai-cross-verification-v1.mjs';
import { createQuotaGovernorV1 } from '../src/research-provider-quota-v1.mjs';
import { filterApprovedGeminiModels, resolveDualAiModelPolicy } from '../src/research-dual-ai-model-policy-v1.mjs';

const ENV_FILE = process.env.RESEARCH_ENV_FILE ?? '/root/seungjae20260713/api-server/.env';
const STATE = process.env.RESEARCH_STATE_ROOT ?? '/root/seungjae20260713/data/research-cross-verification';

const ENDPOINTS = {
  gemini: process.env.GEMINI_BASE_URL ?? 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
  groq: process.env.GROQ_BASE_URL ?? 'https://api.groq.com/openai/v1/chat/completions',
};

export function parseEnvFile(text) {
  const out = {};
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/u, '');
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key) out[key] = value;
  }
  return out;
}

export function buildPrompt(hypothesis) {
  return [
    'You are reviewing a quantitative trading hypothesis for a research lab.',
    'Answer with JSON only, no prose:',
    '{"decision":"ADOPT|PILOT|REJECT","claims":["short factual claims you can defend"],"basis":["why"]}',
    'Reject anything that depends on unverified returns, look-ahead data, or missing cost modelling.',
    '',
    `Hypothesis: ${hypothesis}`,
  ].join('\n');
}

function parseOpinion(raw) {
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('EMPTY_ANSWER');
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('NO_JSON');
  const parsed = JSON.parse(raw.slice(start, end + 1));
  return {
    status: 'OK',
    decision: parsed.decision,
    claims: Array.isArray(parsed.claims) ? parsed.claims.slice(0, 8).map(String) : [],
    basis: Array.isArray(parsed.basis) ? parsed.basis.slice(0, 8).map(String) : [],
  };
}


const MODEL_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function rankGeminiModels(models) {
  const filtered = models.filter(name => {
    const n = String(name || '').toLowerCase();
    if (!n.startsWith('gemini-')) return false;
    if (/embedding|imagen|veo|aqa|tts|live|audio|robotics/i.test(n)) return false;
    return true;
  });

  const score = name => {
    const n = name.toLowerCase();
    let s = 0;
    if (n.includes('flash')) s += 100;
    if (n.includes('2.5')) s += 40;
    else if (n.includes('2.0')) s += 30;
    else if (n.includes('1.5')) s += 10;
    if (!n.includes('lite')) s += 15;
    if (n.includes('exp') || n.includes('preview')) s -= 20;
    return s;
  };

  return Array.from(new Set(filtered)).sort((a, b) => score(b) - score(a) || a.localeCompare(b));
}

async function resolveDynamicGeminiModels({ apiKey, stateDir, forceRefresh = false, fetchFn = fetch }) {
  const cachePath = join(stateDir, 'gemini-models-cache.json');
  const now = Date.now();

  if (!forceRefresh) {
    try {
      const cached = JSON.parse(await readFile(cachePath, 'utf8'));
      if (Array.isArray(cached?.models) && cached.models.length > 0 && Number(cached?.fetchedAtMs ?? 0) + MODEL_CACHE_TTL_MS > now) {
        return cached.models;
      }
    } catch {}
  }

  if (!apiKey) return [];
  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`;
    const res = await fetchFn(url, { method: 'GET', signal: AbortSignal.timeout(20_000) });
    if (!res.ok) return [];
    const data = await res.json();
    const supported = (Array.isArray(data?.models) ? data.models : [])
      .filter(m => Array.isArray(m?.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
      .map(m => String(m?.name ?? '').replace(/^models\//, '').trim())
      .filter(Boolean);
    const ranked = rankGeminiModels(supported);
    if (ranked.length > 0) {
      await mkdir(dirname(cachePath), { recursive: true, mode: 0o700 });
      await writeFile(cachePath, JSON.stringify({ updatedAtIso: new Date(now).toISOString(), fetchedAtMs: now, models: ranked }, null, 2), 'utf8');
      return ranked;
    }
  } catch {}
  return [];
}

async function ask(provider, model, apiKey, prompt, gov, fetchFn = fetch) {
  await gov.acquire(provider, 1_200);
  const started = Date.now();
  let response;
  try {
    response = await fetchFn(ENDPOINTS[provider], {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        max_tokens: 600,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: 'Return strict JSON. Never invent performance numbers.' },
          { role: 'user', content: prompt },
        ],
      }),
      signal: AbortSignal.timeout(90_000),
    });
  } catch {
    gov.record(provider, { ok: false, status: 0, tokens: 1_200 });
    throw new Error(`${provider.toUpperCase()}_NETWORK_ERROR`);
  }
  const retryAfterMs = Number(response.headers?.get?.('retry-after') ?? 0) * 1_000 || null;
  gov.record(provider, { ok: response.ok, status: response.status, retryAfterMs, tokens: 1_200 });
  if (!response.ok) throw new Error(`${provider.toUpperCase()}_HTTP_${response.status}`);
  const body = await response.json();
  const content = body?.choices?.[0]?.message?.content;
  const el = Date.now() - started;
  return { opinion: { ...parseOpinion(content), model }, latencyMs: el };
}

async function main() {
  const env = parseEnvFile(await readFile(ENV_FILE, 'utf8'));
  const geminiKey = env.GEMINI_API_KEY?.trim();
  const groqKey = env.GROQ_API_KEY?.trim();
  const modelPolicy = resolveDualAiModelPolicy({ env: { ...process.env, ...env } });
  const geminiModel = modelPolicy.geminiModel;
  const groqModel = modelPolicy.groqModel;
  const hypothesis = process.env.RESEARCH_HYPOTHESIS
    ?? 'A 20-day breakout confirmed by above-average volume and rising ADX has positive expectancy after fees on liquid crypto spot pairs.';
  // 같은 가설은 같은 id 가 되어야 중복 검증(=쿼터 낭비)을 막을 수 있다.
  // 운영자가 명시적으로 다른 회차를 원할 때만 RESEARCH_HYPOTHESIS_ID 로 덮어쓴다.
  const explicitId = process.env.RESEARCH_HYPOTHESIS_ID?.trim();
  const hypothesisId = explicitId ? explicitId : deriveHypothesisIdV1(hypothesis);
  const ledgerPath = join(STATE, 'ledger.jsonl');

  // 프로바이더를 호출하기 전에 원장을 먼저 본다(무료 쿼터 보호).
  const { records: ledgerRecords } = await readCrossVerificationLedgerV1({ filePath: ledgerPath });
  const already = findCrossVerificationV1(ledgerRecords, hypothesisId);
  if (already && process.env.RESEARCH_ALLOW_REVERIFY !== '1') {
    console.log(JSON.stringify({
      ok: true,
      status: 'CROSS_VERIFICATION_DUPLICATE_SKIPPED',
      hypothesisId,
      reason: 'HYPOTHESIS_ALREADY_IN_LEDGER',
      priorCalledAtIso: already.calledAtIso ?? null,
      priorFinalDecision: already.finalDecision ?? null,
      providersCalled: 0,
      ledger: ledgerPath,
      safety: {
        researchOnly: true,
        advisoryOnly: true,
        executionAuthority: 'NONE',
        liveTrading: false,
        orderAllowed: false,
        paidFallback: false,
      },
    }, null, 2));
    return;
  }

  const gov = createQuotaGovernorV1({
    policy: {
      gemini: { rpm: Number(env.RESEARCH_GEMINI_RPM ?? 8), rpd: Number(env.RESEARCH_GEMINI_RPD ?? 200), tpm: 200_000 },
      groq: { rpm: Number(env.RESEARCH_GROQ_RPM ?? 25), rpd: Number(env.RESEARCH_GROQ_RPD ?? 900), tpm: 100_000 },
    },
    onEvent: () => {},
  });

  const prompt = buildPrompt(hypothesis);
  const collect = async (provider, key, model) => {
    if (!key) return { status: 'FAILED', errorCode: `${provider.toUpperCase()}_KEY_MISSING`, model };
    try {
      const { opinion } = await ask(provider, model, key, prompt, gov);
      return opinion;
    } catch (error) {
      return { status: 'FAILED', errorCode: String(error.message).slice(0, 80), model };
    }
  };

  // 무료 확인 모델 allowlist 만 후보로 사용한다(유료/미확인 모델 대체 금지).
  const staticCandidates = [...modelPolicy.geminiCandidates];

  async function collectGeminiWithAutoUpdate() {
    if (!modelPolicy.geminiModelApproved) {
      return { status: 'FAILED', errorCode: 'GEMINI_MODEL_NOT_APPROVED_FREE', model: geminiModel };
    }
    if (!geminiKey) {
      return { status: 'FAILED', errorCode: 'GEMINI_KEY_MISSING', model: geminiModel };
    }

    let candidates = [...staticCandidates];
    let refreshedFromApi = false;
    let lastErr = null;

    for (let idx = 0; idx < candidates.length; idx++) {
      const modelName = candidates[idx];
      try {
        const { opinion } = await ask('gemini', modelName, geminiKey, prompt, gov);
        return opinion;
      } catch (error) {
        const msg = String(error?.message ?? error).slice(0, 80);
        lastErr = { status: 'FAILED', errorCode: msg, model: modelName };
        const isModelOrQuotaIssue = msg.includes('404') || msg.includes('429') || msg.includes('QUOTA') || msg.includes('NETWORK') || msg.includes('NO_JSON') || msg.includes('EMPTY_ANSWER');
        if (!isModelOrQuotaIssue) {
          return lastErr;
        }
        if (!refreshedFromApi && (msg.includes('404') || idx === candidates.length - 1)) {
          refreshedFromApi = true;
          const discovered = filterApprovedGeminiModels(
            await resolveDynamicGeminiModels({ apiKey: geminiKey, stateDir: STATE, forceRefresh: true }),
          );
          if (discovered.length > 0) {
            candidates = Array.from(new Set([...discovered, ...candidates]));
          }
        }
      }
    }

    return lastErr ?? { status: 'FAILED', errorCode: 'GEMINI_ALL_MODELS_FAILED', model: geminiModel };
  }

  // 백그라운드 캐시 예열(24시간 TTL 내 재사용)
  void resolveDynamicGeminiModels({ apiKey: geminiKey, stateDir: STATE, forceRefresh: false });

  const [gemini, groq] = await Promise.all([
    collectGeminiWithAutoUpdate(),
    modelPolicy.groqModelApproved
      ? collect('groq', groqKey, groqModel)
      : Promise.resolve({ status: 'FAILED', errorCode: 'GROQ_MODEL_NOT_APPROVED_FREE', model: groqModel }),
  ]);

  const record = classifyCrossVerificationV1({ hypothesisId, gemini, groq, nowMs: Date.now() });
  await mkdir(dirname(ledgerPath), { recursive: true, mode: 0o700 });
  const writeResult = await appendCrossVerificationOnceV1({ filePath: ledgerPath, record });

  console.log(JSON.stringify({
    ok: true,
    status: writeResult.appended ? 'CROSS_VERIFICATION_RECORDED' : 'CROSS_VERIFICATION_DUPLICATE_SKIPPED',
    hypothesisId,
    appended: writeResult.appended,
    deduped: writeResult.duplicate,
    geminiStatus: gemini.status,
    geminiDecision: gemini.decision ?? null,
    geminiError: gemini.errorCode ?? null,
    groqStatus: groq.status,
    groqDecision: groq.decision ?? null,
    groqError: groq.errorCode ?? null,
    agreed: record.agreedClaims.length,
    conflicting: record.conflictingClaims.length,
    conflictReason: record.conflictReason,
    finalDecision: record.finalDecision,
    promotable: record.finalDecision === 'ADOPT',
    modelPolicy: {
      geminiModel,
      groqModel,
      geminiCandidates: [...staticCandidates],
      rejectedFallbacks: [...modelPolicy.rejectedFallbacks],
      paidFallback: false,
    },
    safety: {
      researchOnly: true,
      advisoryOnly: true,
      executionAuthority: 'NONE',
      liveTrading: false,
      orderAllowed: false,
      paidFallback: false,
    },
    ledger: ledgerPath,
  }, null, 2));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch(error => {
    console.error(JSON.stringify({ ok: false, status: 'CROSS_VERIFICATION_FAILED', code: error.message }));
    process.exit(1);
  });
}
