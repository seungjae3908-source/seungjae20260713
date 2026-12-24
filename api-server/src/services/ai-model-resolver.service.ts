/**
 * AI 모델 해석 서비스 (api-server 측 어댑터)
 *
 * 공용 리졸버(/root/seungjae20260713/shared/ai-model-resolver.js)가 저장한
 * 캐시 파일(data/ai-working-models.json)을 읽어 "현재 정상 동작이 확인된 모델"을 돌려준다.
 *
 * 설계 원칙
 *  - 요청 경로에서는 네트워크를 호출하지 않는다(모델 목록 탐색은 shared/ai-model-healthcheck.mjs 담당).
 *  - 캐시가 없거나 만료되면 기존 환경변수/기본값으로 안전하게 폴백한다(기능 회귀 금지).
 *  - 이 모듈은 모델 선택만 담당한다. 백테스트·누수 판정·승격 판정 등 결정론적 판정은
 *    기존 코드가 그대로 수행하며 여기서는 관여하지 않는다.
 *  - API 키는 다루지 않는다(캐시에는 모델명만 있음).
 */

import { readFileSync, statSync } from 'node:fs';

export type AiProviderName = 'gemini' | 'groq';

const DEFAULT_CACHE_PATH = '/root/seungjae20260713/data/ai-working-models.json';

/** 만료(404) 실측 모델 — 어떤 경로로도 후보에 넣지 않는다. */
export const KNOWN_DEAD_MODELS: ReadonlyArray<string> = Object.freeze([
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.0-flash',
  'llama-3.3-70b-versatile',
  'llama-3.1-8b-instant',
  'qwen/qwen3-32b',
]);

/** 캐시가 비었을 때 쓰는 정적 우선순위(공용 리졸버와 동일 순서). */
export const MODEL_PRIORITIES: Readonly<Record<AiProviderName, ReadonlyArray<string>>> = Object.freeze({
  gemini: Object.freeze(['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-flash-lite-latest', 'gemini-3.1-flash-lite']),
  groq: Object.freeze(['openai/gpt-oss-20b', 'qwen/qwen3.8-27b', 'openai/gpt-oss-120b', 'openai/gpt-oss-safeguard-20b']),
});

const CACHE_TTL_MS = 60_000;
type CacheFile = {
  providers?: Record<string, { model?: string; verifiedAt?: string; status?: number }>;
};
let cachedFile: { path: string; mtimeMs: number; readAt: number; data: CacheFile } | null = null;

export function modelCachePath(): string {
  const raw = process.env.AI_MODEL_CACHE_PATH?.trim();
  return raw && raw.length > 0 ? raw : DEFAULT_CACHE_PATH;
}

/**
 * 모델 자동 선택(디스커버리) 사용 여부.
 * 기본은 꺼짐(기존 동작 보존) — 운영에서는 .env 의 AI_MODEL_DISCOVERY=1 로 켠다.
 */
export function isModelDiscoveryEnabled(): boolean {
  return process.env.AI_MODEL_DISCOVERY?.trim() === '1';
}

function readCacheFile(path: string): CacheFile {
  const now = Date.now();
  if (cachedFile && cachedFile.path === path && now - cachedFile.readAt < CACHE_TTL_MS) {
    return cachedFile.data;
  }
  let data: CacheFile = {};
  try {
    const stat = statSync(path);
    if (cachedFile && cachedFile.path === path && cachedFile.mtimeMs === stat.mtimeMs) {
      cachedFile = { ...cachedFile, readAt: now };
      return cachedFile.data;
    }
    data = JSON.parse(readFileSync(path, 'utf8')) as CacheFile;
    cachedFile = { path, mtimeMs: stat.mtimeMs, readAt: now, data };
  } catch {
    cachedFile = { path, mtimeMs: -1, readAt: now, data: {} };
  }
  return data;
}

const normalize = (raw: unknown): string => String(raw ?? '').trim().replace(/^models\//, '');

/** 캐시에 저장된 "200 확인" 모델만 조회. 없으면 null. */
export function readCachedModel(provider: AiProviderName, path = modelCachePath()): string | null {
  const entry = readCacheFile(path).providers?.[provider];
  const model = normalize(entry?.model);
  if (!model) return null;
  if (entry?.status !== undefined && entry.status !== 200) return null;
  if (KNOWN_DEAD_MODELS.includes(model)) return null;
  return model;
}

function pushUnique(list: string[], raw: unknown): void {
  const model = normalize(raw);
  if (!model || KNOWN_DEAD_MODELS.includes(model) || list.includes(model)) return;
  list.push(model);
}

/**
 * 공급자별 모델 체인.
 *   [캐시된 정상 모델] → [환경변수 모델] → [정적 우선순위]
 * 디스커버리가 꺼져 있으면 첫 항목(단일 모델)만 반환 → 기존 동작과 동일.
 */
export function resolveModelChain(provider: AiProviderName): string[] {
  const chain: string[] = [];
  const envPrimary = provider === 'gemini'
    ? (process.env.AI_CHAT_MODEL?.trim() || process.env.GEMINI_MODEL?.trim())
    : (process.env.AI_CHAT_MODEL?.trim() || process.env.GROQ_MODEL?.trim());
  const envFallback = provider === 'gemini' ? process.env.GEMINI_FALLBACK_MODEL?.trim() : process.env.GROQ_FALLBACK_MODEL?.trim();

  if (isModelDiscoveryEnabled()) pushUnique(chain, readCachedModel(provider));
  pushUnique(chain, envPrimary);
  if (isModelDiscoveryEnabled()) {
    pushUnique(chain, envFallback);
    for (const model of MODEL_PRIORITIES[provider]) pushUnique(chain, model);
  }
  return chain;
}

/** 승인된 무료 경로 모델인지 확인(리서치 코파일럿 identity 가드용). */
export function isApprovedFreeModel(provider: AiProviderName, model: string): boolean {
  const target = normalize(model);
  if (!target || KNOWN_DEAD_MODELS.includes(target)) return false;
  if (resolveModelChain(provider).includes(target)) return true;
  if (readCachedModel(provider) === target) return true;
  // 디스커버리가 꺼져 있거나 캐시 파일이 없는 환경(CI 등)에서도 정적 무료 후보 목록은
  // 승인된 무료 경로다. 이 목록 밖의 모델(유료·미확인)은 계속 거부한다.
  if (MODEL_PRIORITIES[provider].includes(target)) return true;
  return false;
}
