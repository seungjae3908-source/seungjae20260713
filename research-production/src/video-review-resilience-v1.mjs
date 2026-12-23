// VIDEO_REVIEW_RESILIENCE_V1 — video-ai-review 잡의 실패 격리/재개 규칙(순수 모듈).
// 배경: gemini 401 이 나도 15분마다 재호출되어 5일간 607회 무효 호출 + Groq 일일 카운터 소모.
// 정책:
//   1) 429/401/403 은 '일시 장애'가 아니라 공급자 상태로 영속화한다(회복 전 재호출 금지).
//   2) Retry-After 는 상한(최대 6시간) 내에서만 인정하고, 잡을 오래 붙잡지 않는다(즉시 종료 후 다음 회차).
//   3) 헤더가 없으면 지수 백오프(5분 → 15분 → 60분 → 6시간 상한).
//   4) 영상 1건마다 체크포인트를 남겨 중단 후 중단 지점부터 재개한다.
//   5) 유료 모델 전환 경로는 없다(무료 티어 모델만 허용).

export const VIDEO_REVIEW_RESILIENCE_CONTRACT_V1 = 'VIDEO_REVIEW_RESILIENCE_V1';

export const PROVIDER_FAILURE_TTL_MS_V1 = Object.freeze({
  auth: 6 * 60 * 60 * 1000,      // 401/403 — 키 문제는 6시간 동안 재호출 금지
  rateLimit: 60 * 60 * 1000,     // 429 기본값(헤더 없을 때)
  server: 15 * 60 * 1000,        // 5xx
  network: 5 * 60 * 1000,        // 네트워크
});

export const MAX_RETRY_AFTER_MS_V1 = 6 * 60 * 60 * 1000;

export const FREE_REVIEW_MODELS_V1 = new Set([
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-2.5-flash-lite',
  'gemini-flash-lite-latest',
  'gemini-2.5-flash',
  'openai/gpt-oss-20b',
  'openai/gpt-oss-120b',
]);

function isFinitePositive(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

/**
 * Retry-After 헤더 파싱: 초 단위 또는 HTTP-date. 상한을 넘으면 상한으로 자른다.
 * 해석할 수 없으면 null(호출자가 백오프 기본값 사용).
 */
export function parseRetryAfterMsV1(headerValue, nowMs = Date.now()) {
  if (headerValue == null) return null;
  const raw = String(headerValue).trim();
  if (!raw) return null;
  if (/^\d+$/u.test(raw)) {
    const seconds = Number(raw);
    if (!Number.isFinite(seconds) || seconds <= 0) return null;
    return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS_V1);
  }
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) return null;
  const delta = parsed - nowMs;
  if (delta <= 0) return null;
  return Math.min(delta, MAX_RETRY_AFTER_MS_V1);
}

/** 실패 사유 문자열 → 분류. 알 수 없으면 network 로 보수적 처리. */
export function classifyProviderFailureV1(reason) {
  const text = String(reason ?? '').toUpperCase();
  if (/HTTP[_ -]?401|HTTP[_ -]?403|UNAUTHORIZED|FORBIDDEN|API[_ -]?KEY/.test(text)) return 'auth';
  if (/HTTP[_ -]?429|RESOURCE_EXHAUSTED|RATE[_ -]?LIMIT|QUOTA/.test(text)) return 'rateLimit';
  if (/HTTP[_ -]?5\d\d|SERVER|INTERNAL/.test(text)) return 'server';
  return 'network';
}

function backoffMultiplier(consecutiveFailures) {
  const n = Number.isFinite(consecutiveFailures) && consecutiveFailures > 0 ? consecutiveFailures : 1;
  return Math.min(2 ** (n - 1), 32);
}

export function emptyProviderHealthV1() {
  return Object.freeze({ contract: VIDEO_REVIEW_RESILIENCE_CONTRACT_V1, providers: Object.freeze({}) });
}

/** 영속 상태에서 해당 공급자 상태를 읽는다(없으면 비활성 아님). */
export function providerStatusV1(health, provider, nowMs = Date.now()) {
  const entry = health?.providers?.[provider];
  if (!entry) return Object.freeze({ disabled: false, disabledUntilMs: null, reason: null, consecutiveFailures: 0 });
  const until = Number(entry.disabledUntilMs ?? 0);
  return Object.freeze({
    disabled: until > nowMs,
    disabledUntilMs: until > 0 ? until : null,
    reason: entry.lastErrorCode ?? null,
    consecutiveFailures: Number(entry.consecutiveFailures ?? 0),
  });
}

/**
 * 실패를 영속 상태로 기록한다. 이미 더 늦은 금지 시각이 있으면 줄이지 않는다.
 * retryAfterMs 는 헤더 파싱값(이미 상한 적용됨) — 없으면 분류별 TTL × 지수 백오프.
 */
export function recordProviderFailureV1({ health, provider, reason, retryAfterMs = null, nowMs = Date.now() }) {
  if (!provider || typeof provider !== 'string') throw new Error('PROVIDER_REQUIRED');
  const kind = classifyProviderFailureV1(reason);
  const previous = health?.providers?.[provider] ?? {};
  const consecutiveFailures = Number(previous.consecutiveFailures ?? 0) + 1;
  const ttl = PROVIDER_FAILURE_TTL_MS_V1[kind] * backoffMultiplier(consecutiveFailures);
  const waitMs = Math.min(isFinitePositive(retryAfterMs) ? retryAfterMs : ttl, MAX_RETRY_AFTER_MS_V1);
  const disabledUntilMs = Math.max(Number(previous.disabledUntilMs ?? 0), nowMs + waitMs);

  return Object.freeze({
    contract: VIDEO_REVIEW_RESILIENCE_CONTRACT_V1,
    providers: Object.freeze({
      ...(health?.providers ?? {}),
      [provider]: Object.freeze({
        disabledUntilMs,
        lastErrorCode: String(reason ?? 'UNKNOWN').slice(0, 120),
        failureKind: kind,
        consecutiveFailures,
        updatedAtMs: nowMs,
      }),
    }),
  });
}

/** 성공 시 연속 실패 카운터를 0으로 되돌리고 금지를 해제한다. */
export function recordProviderSuccessV1({ health, provider, nowMs = Date.now() }) {
  const previous = health?.providers?.[provider];
  if (!previous) return emptyProviderHealthV1();
  return Object.freeze({
    contract: VIDEO_REVIEW_RESILIENCE_CONTRACT_V1,
    providers: Object.freeze({
      ...(health?.providers ?? {}),
      [provider]: Object.freeze({ disabledUntilMs: 0, lastErrorCode: null, failureKind: null, consecutiveFailures: 0, updatedAtMs: nowMs }),
    }),
  });
}

/**
 * 이번 회차에서 해당 공급자를 호출해도 되는지 판단한다.
 * SKIP_CYCLE: 금지 시각 전 → 잡을 붙잡지 않고 다음 회차로 넘긴다.
 */
export function decideProviderCallV1({ health, provider, nowMs = Date.now() }) {
  const status = providerStatusV1(health, provider, nowMs);
  if (status.disabled) {
    return Object.freeze({ action: 'SKIP_CYCLE', waitMs: status.disabledUntilMs - nowMs, reason: status.reason });
  }
  return Object.freeze({ action: 'CALL', waitMs: 0, reason: null });
}

/** 영상 1건 단위 체크포인트. doneIds 는 영속 집합(중복/재개 판정). */
export function emptyCheckpointV1(nowMs = Date.now()) {
  return Object.freeze({ contract: VIDEO_REVIEW_RESILIENCE_CONTRACT_V1, doneIds: Object.freeze([]), updatedAtMs: nowMs });
}

export function markVideoDoneV1({ checkpoint, videoId, nowMs = Date.now() }) {
  if (typeof videoId !== 'string' || !videoId.trim()) throw new Error('VIDEO_ID_REQUIRED');
  const id = videoId.trim();
  const done = new Set(checkpoint?.doneIds ?? []);
  done.add(id);
  return Object.freeze({
    contract: VIDEO_REVIEW_RESILIENCE_CONTRACT_V1,
    doneIds: Object.freeze([...done]),
    updatedAtMs: nowMs,
  });
}

/** 남은 영상만 순서를 유지해 돌려준다(중단 지점부터 재개). */
export function nextPendingVideosV1({ videos = [], checkpoint } = {}) {
  if (!Array.isArray(videos)) throw new Error('VIDEOS_NOT_ARRAY');
  const done = new Set(checkpoint?.doneIds ?? []);
  return Object.freeze(videos.filter((video) => video && !done.has(String(video.videoId))));
}

/** 유료 모델 전환 경로가 없는지 검사한다. */
export function assertFreeModelsOnlyV1(models = []) {
  if (!Array.isArray(models)) throw new Error('MODELS_NOT_ARRAY');
  const rejected = models.filter((model) => !FREE_REVIEW_MODELS_V1.has(String(model)));
  if (rejected.length > 0) {
    throw Object.assign(new Error(`PAID_OR_UNKNOWN_MODEL:${rejected.join(',')}`), { code: 'PAID_FALLBACK_FORBIDDEN' });
  }
  return true;
}

/** 잡 결과 요약에 남길 안전 블록(유료 폴백 없음·주문 권한 없음 고정). */
export function reviewSafetyBlockV1() {
  return Object.freeze({
    researchOnly: true,
    advisoryOnly: true,
    orderAuthority: 'NONE',
    liveTrading: false,
    paidFallback: false,
    executionAuthority: 'NONE',
  });
}
