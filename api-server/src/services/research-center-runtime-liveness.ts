/**
 * research-center-runtime-liveness — 연구센터 런타임 liveness 순수 로직.
 *
 * 왜 분리했나(P2-RESEARCH-LIVENESS / P1-VERIFIABLE-TASK-HARNESS):
 *   liveness 판정이 라우트 서비스 내부 비공개 함수라서 단위 테스트로 검증할 수 없었고,
 *   그 결과 "완료 판정 불가" 상태가 오래 유지됐다. 판정 규칙을 순수 함수로 꺼내
 *   실제 계약(UNKNOWN 은 lastSuccessAt 이 없을 때만)을 테스트로 고정한다.
 *
 * 규칙(계약):
 *   - lastSuccessAt 이 없으면 UNKNOWN 이고 나머지 값은 null 이어야 한다(0으로 위장 금지).
 *   - LIVE  → stale=false, lastSuccessAt 필수
 *   - STALE → stale=true
 *   - INVALID → 기록 오류(값 검증 실패)는 sanitize 단계에서 null 로 버린다.
 */

export type RuntimeLivenessStatus = 'UNKNOWN' | 'LIVE' | 'STALE' | 'INVALID';

export interface RuntimeLiveness {
  status: RuntimeLivenessStatus;
  lastSuccessAt: number | null;
  expectedNextAt: number | null;
  ageMs: number | null;
  missedCycles: number | null;
  stale: boolean;
  cadenceMs: number;
}

export const DEFAULT_LIVENESS_CADENCE_MS = 60 * 60 * 1000;

function finiteOrNull(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return value;
}

function countOrNull(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return null;
  return value;
}

function record(value: unknown): Record<string, unknown> | null {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function safeTextOrNull(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text.length > maxLength) return null;
  if (!/^[A-Za-z0-9._:-]+$/u.test(text)) return null;
  return text;
}

/** 기록이 없을 때의 정직한 기본값 — UNKNOWN + null(0/false 로 위장하지 않는다). */
export function emptyRuntimeLivenessV1(): RuntimeLiveness {
  return {
    status: 'UNKNOWN',
    lastSuccessAt: null,
    expectedNextAt: null,
    ageMs: null,
    missedCycles: null,
    stale: false,
    cadenceMs: DEFAULT_LIVENESS_CADENCE_MS,
  };
}

/** 외부(연구 대시보드)에서 온 liveness 를 검증한다. 규칙 위반이면 null(항목 폐기). */
export function sanitizeRuntimeLivenessV1(value: unknown): RuntimeLiveness | null {
  if (value === undefined || value === null) return emptyRuntimeLivenessV1();
  const input = record(value);
  if (!input) return null;
  const status = safeTextOrNull(input.status, 24);
  const lastSuccessAt = finiteOrNull(input.lastSuccessAt);
  const expectedNextAt = finiteOrNull(input.expectedNextAt);
  const ageMs = finiteOrNull(input.ageMs);
  const missedCycles = countOrNull(input.missedCycles);
  const cadenceMs = finiteOrNull(input.cadenceMs);
  if (!status || !new Set(['UNKNOWN', 'LIVE', 'STALE', 'INVALID']).has(status)
    || lastSuccessAt === undefined || expectedNextAt === undefined || ageMs === undefined
    || missedCycles === undefined || cadenceMs == null || cadenceMs <= 0
    || typeof input.stale !== 'boolean'
    || (ageMs != null && ageMs < 0)
    || (status === 'UNKNOWN' && (lastSuccessAt != null || expectedNextAt != null || ageMs != null || missedCycles != null || input.stale))
    || (status === 'STALE' && input.stale !== false && input.stale !== true)
    || (status === 'STALE' && input.stale !== true)
    || (status === 'LIVE' && input.stale !== false)) return null;
  return {
    status: status as RuntimeLivenessStatus,
    lastSuccessAt,
    expectedNextAt,
    ageMs,
    missedCycles,
    stale: input.stale,
    cadenceMs,
  };
}

/**
 * 마지막 성공 시각과 주기로 현재 liveness 를 계산한다.
 * - 기록 없음 → UNKNOWN (사유: NO_SUCCESS_RECORDED)
 * - 경과 ≤ 주기 → LIVE
 * - 경과 > 주기 → STALE, missedCycles = floor(age / cadence) - 1 (최소 1)
 * - 미래 시각(시계 오차) → ageMs 0, LIVE 로 고정(음수 age 를 만들지 않는다)
 */
export function computeRuntimeLivenessV1(input: {
  lastSuccessAt: number | null | undefined;
  nowMs: number;
  cadenceMs?: number;
  graceRatio?: number;
}): RuntimeLiveness {
  const cadenceMs = Number.isFinite(input.cadenceMs) && (input.cadenceMs as number) > 0
    ? (input.cadenceMs as number)
    : DEFAULT_LIVENESS_CADENCE_MS;
  const graceRatio = Number.isFinite(input.graceRatio) && (input.graceRatio as number) >= 0
    ? (input.graceRatio as number)
    : 0;
  const lastSuccessAt = typeof input.lastSuccessAt === 'number' && Number.isFinite(input.lastSuccessAt)
    ? input.lastSuccessAt
    : null;
  if (lastSuccessAt === null) return emptyRuntimeLivenessV1();
  const ageMs = Math.max(0, input.nowMs - lastSuccessAt);
  const graceMs = cadenceMs * (1 + graceRatio);
  const expectedNextAt = lastSuccessAt + cadenceMs;
  if (ageMs <= graceMs) {
    return { status: 'LIVE', lastSuccessAt, expectedNextAt, ageMs, missedCycles: 0, stale: false, cadenceMs };
  }
  const missedCycles = Math.max(1, Math.floor(ageMs / cadenceMs) - 1);
  return { status: 'STALE', lastSuccessAt, expectedNextAt, ageMs, missedCycles, stale: true, cadenceMs };
}
