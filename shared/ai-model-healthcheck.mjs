#!/usr/bin/env node
/**
 * AI 모델 상태 점검 · 캐시 갱신 CLI (시크릿 출력 없음)
 *
 * 사용법:
 *   node /root/seungjae20260713/shared/ai-model-healthcheck.mjs            # 점검 + 캐시 갱신
 *   node /root/seungjae20260713/shared/ai-model-healthcheck.mjs --json     # JSON 요약만
 *   node /root/seungjae20260713/shared/ai-model-healthcheck.mjs --discover # 목록 API 결과까지 출력
 *
 * 동작:
 *   1) 캐시 → 환경변수 모델 → 정적 우선순위 → (필요 시) 목록 API 재탐색 순으로 최소 토큰 호출을 시도
 *   2) 200 응답 모델만 data/ai-working-models.json 에 기록
 *   3) 모든 모델이 실패해도 exit 0 (운영 크론이 죽지 않도록)
 *
 * 출력에는 모델명·상태코드·캐시 경로만 포함된다. API 키는 절대 출력하지 않는다.
 */
import { readFile } from 'node:fs/promises';
import {
  callWithModelRotation, resolveCachePath, readCache, discoverModels, maskSecret, registrySnapshot,
  registerDiscovered, writeCache,
} from './ai-model-resolver.js';

const ENV_CANDIDATES = [
  '/root/seungjae20260713/api-server/.env',
  '/root/seungjae20260713/.env',
];

async function loadEnv() {
  const env = { ...process.env };
  for (const file of ENV_CANDIDATES) {
    let raw;
    try { raw = await readFile(file, 'utf8'); } catch { continue; }
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const i = t.indexOf('=');
      if (i <= 0) continue;
      const key = t.slice(0, i).trim();
      if (env[key]) continue;
      let v = t.slice(i + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (v) env[key] = v;
    }
  }
  return env;
}

const args = new Set(process.argv.slice(2));
const asJson = args.has('--json');
const showDiscovery = args.has('--discover');

const env = await loadEnv();
const cachePath = resolveCachePath(process.env.AI_MODEL_CACHE_PATH);
const before = await readCache(cachePath);

const CALLERS = {
  async gemini(model, signal) {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY || env.GOOGLE_API_KEY },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'Reply with the single word OK.' }] }],
        generationConfig: { maxOutputTokens: 8, temperature: 0 },
      }),
      signal,
    });
    const body = await res.json().catch(() => null);
    return {
      status: res.status,
      value: body,
      error: res.status >= 400 ? body?.error?.message : undefined,
      retryAfterMs: parseRetryAfter(res),
    };
  },
  async groq(model, signal) {
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${env.GROQ_API_KEY}` },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'Reply with the single word OK.' }],
        max_tokens: 8,
        temperature: 0,
      }),
      signal,
    });
    const body = await res.json().catch(() => null);
    return {
      status: res.status,
      value: body,
      error: res.status >= 400 ? (body?.error?.message ?? JSON.stringify(body)?.slice(0, 120)) : undefined,
      retryAfterMs: parseRetryAfter(res),
    };
  },
};

function parseRetryAfter(res) {
  const raw = res.headers?.get?.('retry-after');
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n * 1000 : null;
}

const providers = [
  { provider: 'gemini', apiKey: env.GEMINI_API_KEY || env.GOOGLE_API_KEY, envModels: [env.GEMINI_MODEL, env.GEMINI_FALLBACK_MODEL].filter(Boolean) },
  { provider: 'groq', apiKey: env.GROQ_API_KEY, envModels: [env.GROQ_MODEL, env.GROQ_FALLBACK_MODEL].filter(Boolean) },
].filter((p) => p.provider);

const results = {};
const discoveryInfo = {};

for (const p of providers) {
  const result = await callWithModelRotation({
    provider: p.provider,
    apiKey: p.apiKey,
    envModels: p.envModels,
    cachePath,
    timeoutMs: 25000,
    maxModelAttempts: 4,
    invoke: (model, signal) => CALLERS[p.provider](model, signal),
  });
  results[p.provider] = {
    ok: result.ok,
    model: result.model ?? null,
    status: result.ok ? 200 : (result.attempts?.at(-1)?.status ?? 0),
    reason: result.reason ?? null,
    tried: (result.attempts ?? []).map((a) => `${a.model}:${a.status}`),
  };
  // 모델 목록을 레지스트리에 등록(무료 여부·기능·컨텍스트 보존) — 목록 조회 실패 시 마지막 캐시 유지
  if (p.apiKey && !args.has('--no-discover')) {
    const d = await discoverModels(p.provider, p.apiKey);
    discoveryInfo[p.provider] = {
      ok: d.ok, status: d.status, count: d.models.length,
      models: d.models.slice(0, 12),
      freeStatus: d.detailed ? d.detailed.slice(0, 12).map((m) => `${m.id}:${m.freeStatus}`) : [],
    };
    if (d.ok) {
      const current = await readCache(cachePath);
      registerDiscovered(current, p.provider, d.detailed ?? []);
      await writeCache(cachePath, current);
    }
  }
}

const after = await readCache(cachePath);
const snapshot = await registrySnapshot(cachePath);
const summary = {
  cachePath,
  cacheBefore: Object.fromEntries(Object.entries(before.providers ?? {}).map(([k, v]) => [k, v?.model ?? null])),
  cacheAfter: Object.fromEntries(Object.entries(after.providers ?? {}).map(([k, v]) => [k, v?.model ?? null])),
  results,
  registry: {
    counts: snapshot.counts,
    selectable: { gemini: snapshot.providers.gemini.selectable, groq: snapshot.providers.groq.selectable },
  },
  ...(Object.keys(discoveryInfo).length ? { discovery: discoveryInfo } : {}),
  keysPresent: { gemini: Boolean(env.GEMINI_API_KEY || env.GOOGLE_API_KEY), groq: Boolean(env.GROQ_API_KEY) },
  keyPreview: maskSecret(env.GEMINI_API_KEY || env.GROQ_API_KEY || ''),
};

if (asJson) {
  console.log(JSON.stringify(summary, null, 2));
} else {
  console.log(`[ai-model-healthcheck] cache=${cachePath}`);
  for (const [provider, r] of Object.entries(results)) {
    console.log(`  ${provider.padEnd(7)} ok=${String(r.ok).padEnd(5)} model=${r.model ?? '-'} status=${r.status} tried=${r.tried.join(',') || '-'}`);
  }
  console.log(`  cached: ${Object.entries(summary.cacheAfter).map(([k, v]) => `${k}=${v ?? '-'}`).join(' ') || '-'}`);
  for (const [provider, c] of Object.entries(snapshot.counts)) {
    console.log(`  registry[${provider}] total=${c.total} selectable=${c.selectable} freeConfirmed=${c.freeConfirmed} excluded=${c.excluded} cooldown=${c.cooldown} unknownFree=${c.unknownFree}`);
  }
}

process.exit(0);
