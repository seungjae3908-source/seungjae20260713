/**
 * R91 연속 실행 검증용 격리 픽스처 B — 운영 코드와 분리된 샌드박스 모듈.
 */

/**
 * 베이시스 포인트 표시기.
 * 규칙: 유한수 → 소수 2자리 + 'bp', 그 외(NaN/Infinity/'12'/null) → '—'.
 */
export function formatBps(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return '—';
  }
  return `${value.toFixed(2)}bp`;
}
