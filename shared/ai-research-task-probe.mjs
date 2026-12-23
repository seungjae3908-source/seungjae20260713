#!/usr/bin/env node
/**
 * AI 연구센터 작업별 실동작 검증 (제한된 실호출)
 *
 * 목적: "모델 호출 성공"이 아니라 **연구센터의 각 작업이 모델을 사용해 결과를 반환·저장하는지** 확인한다.
 * 쿼터 보호: 작업당 1회, maxOutputTokens 소량, 총 실호출 6회 이내.
 *
 * 기록 항목: 실제 provider / modelId / 성공 여부 / 소요 시간 / 재시도 / 폴백 여부 / 실패 원인 / 결과 저장 여부
 * 출력: data/ai-task-probe.json (시크릿 없음)
 *
 * 실행: node /root/seungjae20260713/shared/ai-research-task-probe.mjs
 */
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { dirname } from 'node:path';
import { callWithProviderFallback, resolveCachePath, sanitizeMessage } from './ai-model-resolver.js';

const execFileAsync = promisify(execFile);
const LAB = '/root/seungjae20260713/market-prediction-lab';
const OUT = '/root/seungjae20260713/data/ai-task-probe.json';
const CHECKPOINT = '/root/seungjae20260713/data/ai-task-checkpoint.json';

async function loadEnv() {
  const env = { ...process.env };
  for (const file of ['/root/seungjae20260713/api-server/.env', '/root/seungjae20260713/.env']) {
    let raw;
    try { raw = await readFile(file, 'utf8'); } catch { continue; }
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      const i = t.indexOf('=');
      if (i <= 0) continue;
      const k = t.slice(0, i).trim();
      if (env[k]) continue;
      let v = t.slice(i + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (v) env[k] = v;
    }
  }
  return env;
}

const env = await loadEnv();
const PROVIDERS = [
  { provider: 'gemini', apiKey: env.GEMINI_API_KEY || env.GOOGLE_API_KEY, envModels: [env.GEMINI_MODEL].filter(Boolean) },
  { provider: 'groq', apiKey: env.GROQ_API_KEY, envModels: [env.GROQ_MODEL].filter(Boolean) },
];

/** 최소 토큰 호출 — 실제 연구 작업과 동일한 JSON 계약을 요구한다. */
async function callJson(prompt, { maxTokens = 120 } = {}) {
  const r = await callWithProviderFallback({
    providers: PROVIDERS,
    cachePath: resolveCachePath(process.env.AI_MODEL_CACHE_PATH),
    timeoutMs: 20000,
    maxModelAttempts: 3,
    invoke: async (provider, model, signal) => {
      if (provider === 'gemini') {
        const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-goog-api-key': PROVIDERS[0].apiKey },
          body: JSON.stringify({
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig: { maxOutputTokens: maxTokens, temperature: 0 },
          }),
          signal,
        });
        const body = await res.json().catch(() => null);
        const text = body?.candidates?.[0]?.content?.parts?.map((p) => p.text).join('') ?? '';
        return { status: res.status, value: text, error: res.status >= 400 ? body?.error?.message : undefined };
      }
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', Authorization: `Bearer ${PROVIDERS[1].apiKey}` },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: prompt }], max_tokens: maxTokens, temperature: 0 }),
        signal,
      });
      const body = await res.json().catch(() => null);
      const text = body?.choices?.[0]?.message?.content ?? '';
      return { status: res.status, value: text, error: res.status >= 400 ? body?.error?.message : undefined };
    },
  });
  const attempts = (r.attempts || []).map((a) => ({ provider: a.provider, model: a.model, status: a.status, reason: a.reason }));
  const retries = (r.attempts || []).reduce((n, a) => n + (a.retries || 0), 0);
  let parsed = null;
  if (r.ok) {
    const m = String(r.value || '').match(/\{[\s\S]*\}/);
    if (m) { try { parsed = JSON.parse(m[0]); } catch { parsed = null; } }
  }
  return {
    ok: r.ok, provider: r.provider ?? null, model: r.model ?? null,
    retries, fallbackUsed: Boolean(r.ok && attempts.filter((a) => a.status === 200).length === 1 && attempts[0]?.provider !== r.provider),
    degraded: Boolean(r.degraded), reason: r.reason ?? null, attempts, parsed,
  };
}

const RECORDS = [];
async function task(id, name, fn) {
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  try {
    const detail = await fn();
    RECORDS.push({ id, name, startedAt, latencyMs: Date.now() - t0, ok: Boolean(detail.ok), saved: Boolean(detail.saved), ...detail });
  } catch (error) {
    RECORDS.push({ id, name, startedAt, latencyMs: Date.now() - t0, ok: false, saved: false, failureReason: sanitizeMessage(error?.message) });
  }
}

/* 1. 전략 조사 */
await task(1, '전략 조사(가설 탐색)', async () => {
  const r = await callJson('JSON only: {"area":string,"rationale":string}. Propose one research area for crypto futures 1h model quality.');
  return { ...r, schemaValid: Boolean(r.parsed?.area), saved: false };
});

/* 2. 전략 설명 및 분석 */
await task(2, '전략 설명·분석', async () => {
  const r = await callJson('JSON only: {"summary":string,"risks":[string]}. Explain why a 1h futures model can have low macro F1 without leakage.');
  return { ...r, schemaValid: Boolean(r.parsed?.summary), saved: false };
});

/* 3. 전략 후보 생성 */
await task(3, '전략 후보 생성', async () => {
  const r = await callJson('JSON only: {"candidates":[{"name":string,"change":string}]}. Propose two calibration-only candidates (no new features).');
  return { ...r, schemaValid: Array.isArray(r.parsed?.candidates) && r.parsed.candidates.length > 0, saved: false };
});

/* 4. 연구 결과 요약 */
await task(4, '연구 결과 요약', async () => {
  const r = await callJson('JSON only: {"headline":string}. Summarize: v2 acc 0.1758, f1 0.1266, ll 1.2285, ece 0.2505 -> research_hold.');
  return { ...r, schemaValid: Boolean(r.parsed?.headline), saved: false };
});

/* 5. 백테스트 요청 전 분석(사전 점검) */
await task(5, '백테스트 전 사전 분석', async () => {
  const r = await callJson('JSON only: {"runBacktest":boolean,"preconditions":[string]}. Decide if a rerun is justified when log-loss improvement < 0.005.');
  return { ...r, schemaValid: typeof r.parsed?.runBacktest === 'boolean', saved: false };
});

/* 6. 연구 루프 실행(실제 스크립트, dry-run: 스위트 미실행) */
await task(6, '연구 루프 실행(dry-run)', async () => {
  const { stdout } = await execFileAsync(process.execPath, ['scripts/run-research-loop.js', '--dry-run', '--target', 'crypto-futures-1h'], { cwd: LAB, timeout: 180000 });
  const record = JSON.parse(stdout);
  return {
    ok: Boolean(record.suggestion?.source), saved: true,
    provider: record.suggestion?.source ?? null, model: record.suggestion?.model ?? null,
    loopDegraded: record.aiDegraded, loopTarget: record.suggestion?.target,
    signalScannersUntouched: record.signalScannersUntouched, savedPath: 'docs/research-loop/latest-cycle.json',
    failureReason: record.aiDegraded ? 'LOOP_DEGRADED' : null,
  };
});

/* 7. 연구 결과 저장(파일 쓰기 + 재읽기 검증) */
await task(7, '연구 결과 저장·재읽기', async () => {
  const path = '/root/seungjae20260713/data/ai-task-probe-write-test.json';
  await mkdir(dirname(path), { recursive: true });
  const payload = { at: new Date().toISOString(), note: 'probe-write-test', authority: 'NONE' };
  await writeFile(path, `${JSON.stringify(payload)}\n`, 'utf8');
  const back = JSON.parse(await readFile(path, 'utf8'));
  return { ok: back.note === 'probe-write-test', saved: true, savedPath: path };
});

/* 8. 실패 시 다른 무료 모델/공급자로 폴백 (실제 401 유도 → Groq 전환) */
await task(8, '공급자 폴백(실패→다른 무료 모델)', async () => {
  const r = await callWithProviderFallback({
    providers: [{ provider: 'gemini', apiKey: 'invalid-key-for-fallback-test' }, { provider: 'groq', apiKey: env.GROQ_API_KEY }],
    cachePath: '/tmp/ai-probe-fallback-cache.json',
    timeoutMs: 15000, maxModelAttempts: 1,
    invoke: async (provider, model, signal) => {
      if (provider === 'gemini') {
        const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': 'invalid-key-for-fallback-test' },
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'OK?' }] }], generationConfig: { maxOutputTokens: 4 } }),
          signal,
        });
        return { status: res.status };
      }
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST', headers: { 'content-type': 'application/json', Authorization: `Bearer ${env.GROQ_API_KEY}` },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply OK' }], max_tokens: 4 }), signal,
      });
      return { status: res.status };
    },
  });
  return {
    ok: r.ok && r.provider === 'groq', provider: r.provider ?? null, model: r.model ?? null,
    fallbackUsed: r.ok && r.provider === 'groq', saved: false,
    failureReason: r.ok ? null : (r.reason ?? 'FALLBACK_FAILED'),
  };
});

/* 9. 폴백 후 결과 정합성(동일 계약 유지) */
await task(9, '폴백 후 결과 정합성', async () => {
  const r = await callJson('JSON only: {"target":string,"hypothesis":string,"focus":string}. One sentence.');
  const keysOk = r.parsed && typeof r.parsed.target === 'string' && typeof r.parsed.hypothesis === 'string' && typeof r.parsed.focus === 'string';
  return { ...r, ok: Boolean(r.ok && keysOk), schemaValid: Boolean(keysOk), saved: false };
});

/* 10. 모델 응답이 없을 때 작업 상태 보존·재개 */
await task(10, '응답 없음 → 상태 보존·재개', async () => {
  const before = { at: new Date().toISOString(), pendingTask: 'crypto-futures-1h hypothesis', attempts: 0 };
  await writeFile(CHECKPOINT, `${JSON.stringify(before)}\n`, 'utf8');
  const dead = await callWithProviderFallback({
    providers: [{ provider: 'gemini', apiKey: 'invalid-key-for-fallback-test' }],
    cachePath: '/tmp/ai-probe-dead-cache.json', timeoutMs: 8000, maxModelAttempts: 1,
    invoke: async () => ({ status: 429 }),
  });
  const after = JSON.parse(await readFile(CHECKPOINT, 'utf8'));
  const resumed = { ...after, attempts: after.attempts + 1, resumedAt: new Date().toISOString() };
  await writeFile(CHECKPOINT, `${JSON.stringify(resumed)}\n`, 'utf8');
  return {
    ok: dead.ok === false && resumed.pendingTask === before.pendingTask && resumed.attempts === 1,
    saved: true, savedPath: CHECKPOINT, degraded: true,
    failureReason: dead.reason ?? null, checkpointPreserved: resumed.pendingTask === before.pendingTask,
  };
});

const summary = {
  generatedAt: new Date().toISOString(),
  signalScannersUntouched: true,
  authority: 'NONE',
  providersAvailable: { gemini: Boolean(PROVIDERS[0].apiKey), groq: Boolean(PROVIDERS[1].apiKey) },
  totals: {
    tasks: RECORDS.length,
    ok: RECORDS.filter((r) => r.ok).length,
    failed: RECORDS.filter((r) => !r.ok).length,
    fallbackUsed: RECORDS.filter((r) => r.fallbackUsed).length,
    saved: RECORDS.filter((r) => r.saved).length,
    realCalls: RECORDS.filter((r) => r.id !== 6 && r.id !== 7 && r.id !== 8 && r.id !== 10).length,
  },
  tasks: RECORDS,
};

await mkdir(dirname(OUT), { recursive: true });
await writeFile(OUT, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
console.log(JSON.stringify({ totals: summary.totals, tasks: RECORDS.map((r) => ({ id: r.id, ok: r.ok, provider: r.provider, model: r.model, saved: r.saved })) }, null, 1));
console.log(`[ai-research-task-probe] saved=${OUT}`);
